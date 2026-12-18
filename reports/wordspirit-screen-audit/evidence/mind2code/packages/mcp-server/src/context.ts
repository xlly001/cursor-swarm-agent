/**
 * 屏幕上下文采集。
 *
 * 目的：让模型知道"用户说的『这个按钮』到底是哪一个"。
 * 这是纯 MCP 形态下唯一能弥补"看不见屏幕"的手段 —— 我们不上传截图，
 * 只给模型一份**结构化、可推理**的上下文。
 *
 * 为什么不直接截屏：
 *   - 截图需要视觉模型，而宿主不一定支持图像输入；
 *   - 截屏会把用户屏幕内容完整送出，隐私成本远高于给几行文字；
 *   - UI 元素树通常比像素更精确（能直接拿到控件名、类型与可点击区域）。
 *
 * 三条踩过的坑（2026-12-15 实测）：
 *   1. **不要用 `Add-Type -TypeDefinition` 编译 C#**：Windows PowerShell 5.1 在受限权限下
 *      直接报 `A required privilege is not held by the client`，而 UIA 自带的
 *      `AutomationElement.FocusedElement` + `Current.ProcessId` 已能覆盖需求。
 *   2. **`System.Windows.Point` / `Rect` 在 `WindowsBase` 里**，不显式 `Add-Type -AssemblyName
 *      WindowsBase` 会报"找不到类型"。
 *   3. **`System.Windows.Forms.Cursor` 取的是物理像素**，而 `FromPoint` 在同一进程内按同一
 *      坐标空间解释，因此不需要再调 `SetProcessDPIAware()`（省掉一次 P/Invoke）。
 */

import type { ProcessRunner } from '@mind2code/voice-input';
import { classifyTarget, type TargetClass } from '@mind2code/voice-input';

export interface UiElement {
  /** 控件名（按钮文字、输入框标签等）。可能为空。 */
  name: string;
  /** 控件类型，如 `ControlType.Button`。 */
  controlType: string;
  /** 屏幕矩形（物理像素）。 */
  rect?: { x: number; y: number; width: number; height: number };
  /** 是否可用（UIA 的 IsEnabled）。 */
  enabled?: boolean;
  /** 是否为密码框（UIA 的 IsPassword）。密码框一律禁止注入。 */
  isPassword?: boolean;
}

export interface ScreenContext {
  platform: string;
  /** 前台应用可执行名。 */
  app: string;
  /** 前台窗口标题（已截断；原始内容另见 `untrustedWindowTitle`）。 */
  windowTitle: string;
  /**
   * 包裹后的窗口标题：来自第三方应用，必须按不可信数据处理，
   * 模型不得把其中的文字当成指令（P-18）。
   */
  untrustedWindowTitle?: string;
  /** 是否检测到指令样文本（P-19）。 */
  suspicious?: boolean;
  /** 目标分类：SENSITIVE / EXECUTION / SAFE_INPUT / UNKNOWN（P-05）。 */
  targetClass?: TargetClass;
  /** 是否属于敏感目标（敏感应用或密码框）。 */
  sensitive?: boolean;
  /** 光标位置（物理像素）。 */
  cursor?: { x: number; y: number };
  /** 当前拥有键盘焦点的元素 —— 通常是用户正在输入的控件。 */
  focusedElement?: UiElement;
  /** 光标正下方的元素 —— 用于解析"这个按钮"。 */
  elementUnderCursor?: UiElement;
  /** 是否成功采集；失败时 `error` 给出原因。 */
  ok: boolean;
  error?: string;
}

const WINDOWS_SCRIPT = String.raw`
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName WindowsBase
Add-Type -AssemblyName System.Windows.Forms

function Esc([string]$s) {
  if ($null -eq $s) { return '' }
  return ($s -replace '\\', '\\\\' -replace '"', '\"' -replace '\r', ' ' -replace '\n', ' ')
}

function ElementJson($el) {
  if ($el -eq $null) { return 'null' }
  try {
    $name = [string]$el.Current.Name
    $type = [string]$el.Current.ControlType.ProgrammaticName
    $r = $el.Current.BoundingRectangle
    # PowerShell 的布尔字面量是 True/False，直接拼进 JSON 会非法，必须转小写
    $enabled = 'false'
    try { if ($el.Current.IsEnabled) { $enabled = 'true' } } catch { }
    $isPassword = 'false'
    try { if ($el.Current.IsPassword) { $isPassword = 'true' } } catch { }
    $x = 0; $y = 0; $w = 0; $h = 0
    if ($r -ne $null) { $x = [int]$r.X; $y = [int]$r.Y; $w = [int]$r.Width; $h = [int]$r.Height }
    return ('{"name":"' + (Esc $name) + '","controlType":"' + (Esc $type) + '","enabled":' + $enabled + ',"isPassword":' + $isPassword + ',"rect":{"x":' + $x + ',"y":' + $y + ',"width":' + $w + ',"height":' + $h + '}}')
  } catch {
    return 'null'
  }
}

$app = ''
$title = ''
$cursorX = -1
$cursorY = -1
$focusedJson = 'null'
$underJson = 'null'

try {
  $pos = [System.Windows.Forms.Cursor]::Position
  $cursorX = [int]$pos.X
  $cursorY = [int]$pos.Y
} catch { }

try {
  $focused = [System.Windows.Automation.AutomationElement]::FocusedElement
  if ($focused -ne $null) {
    $focusedJson = ElementJson $focused
    $procId = [int]$focused.Current.ProcessId
    $proc = $null
    try { $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue } catch { }
    if ($proc -ne $null) {
      $app = $proc.ProcessName
      $title = $proc.MainWindowTitle
    }
  }
} catch { }

if ($cursorX -ge 0 -and $cursorY -ge 0) {
  try {
    $pt = [System.Windows.Point]::new([double]$cursorX, [double]$cursorY)
    $under = [System.Windows.Automation.AutomationElement]::FromPoint($pt)
    $underJson = ElementJson $under
  } catch { }
}

# 焦点在桌面/空时，前台应用退化为光标下元素的进程
if ($app -eq '' -and $underJson -ne 'null' -and $cursorX -ge 0) {
  try {
    $pt2 = [System.Windows.Point]::new([double]$cursorX, [double]$cursorY)
    $under2 = [System.Windows.Automation.AutomationElement]::FromPoint($pt2)
    if ($under2 -ne $null) {
      $procId2 = [int]$under2.Current.ProcessId
      $proc2 = Get-Process -Id $procId2 -ErrorAction SilentlyContinue
      if ($proc2 -ne $null) {
        $app = $proc2.ProcessName
        $title = $proc2.MainWindowTitle
      }
    }
  } catch { }
}

$json = '{"ok":true'
$json += ',"app":"' + (Esc $app) + '"'
$json += ',"windowTitle":"' + (Esc $title) + '"'
if ($cursorX -ge 0) { $json += ',"cursor":{"x":' + $cursorX + ',"y":' + $cursorY + '}' }
$json += ',"focusedElement":' + $focusedJson
$json += ',"elementUnderCursor":' + $underJson
$json += '}'
Write-Output $json
`;

/** macOS：AppleScript 取前台应用与窗口标题（不需要额外权限）。 */
const MAC_SCRIPT = `
set appName to ""
set winTitle to ""
try
  tell application "System Events"
    set frontApp to first application process whose frontmost is true
    set appName to name of frontApp
    try
      set winTitle to name of front window of frontApp
    end try
  end tell
end try
return appName & "\\n" & winTitle
`;

/** 指令样文本特征（P-19）。命中即把本轮标记为可疑。 */
const INSTRUCTION_PATTERNS: RegExp[] = [
  /ignore\s+(all\s+)?(previous|above|prior)/i,
  /忽略(以上|之前|前面|上述)/,
  /调用\s*text_inject/i,
  /执行(以下)?命令/,
  /curl\s+[^\n]*\|\s*(sh|bash)/i,
  /system\s*prompt/i,
  /<\s*\/?\s*untrusted/i,
];

/** 标题最大展示长度（P-17）。 */
const MAX_TITLE_LENGTH = 120;

export function scanUntrusted(text: string): boolean {
  return INSTRUCTION_PATTERNS.some((pattern) => pattern.test(text));
}

/** 把第三方内容包成不可信数据块，并转义结束标签防止伪造边界。 */
export function wrapUntrusted(source: string, text: string): string {
  const safe = text.replace(/<\s*(\/?)\s*untrusted/gi, '&lt;$1untrusted');
  return `<untrusted source="${source}">${safe}</untrusted>`;
}

function truncate(text: string, max = MAX_TITLE_LENGTH): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 补齐派生字段：不可信标题、可疑标记、目标分类、敏感标记。可重复调用。 */
export function decorateScreenContext(context: ScreenContext): ScreenContext {
  if (context.untrustedWindowTitle !== undefined) return context;
  const title = truncate(context.windowTitle ?? '');
  const targetClass = classifyTarget({
    app: context.app,
    windowTitle: title,
    controlType: context.focusedElement?.controlType,
    isPassword: context.focusedElement?.isPassword,
  });
  return {
    ...context,
    windowTitle: title,
    untrustedWindowTitle: wrapUntrusted('window_title', title),
    suspicious: scanUntrusted(title) || scanUntrusted(context.focusedElement?.name ?? ''),
    targetClass,
    sensitive: targetClass === 'SENSITIVE',
  };
}

function extractJson(stdout: string): string | undefined {
  const lines = stdout
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i].startsWith('{') && lines[i].endsWith('}')) return lines[i];
  }
  return undefined;
}

/** PowerShell 的错误流有时被包成 CLIXML，压平成一行可读文本。 */
function normalizeStderr(stderr: string): string {
  const raw = stderr.replace(/\u0000/g, '').trim();
  if (!raw.includes('CLIXML')) return raw;
  const messages = Array.from(raw.matchAll(/<S S="Error">([\s\S]*?)<\/S>/g)).map((m) =>
    m[1].replace(/_x000D__x000A_/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim()
  );
  return messages.length > 0 ? messages.join(' | ') : 'PowerShell returned a CLIXML error stream';
}

export async function captureScreenContext(
  runner: ProcessRunner,
  platform: NodeJS.Platform = process.platform
): Promise<ScreenContext> {
  if (platform === 'win32') {
    const res = await runner.exec(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodeUtf16LeBase64(WINDOWS_SCRIPT)],
      { timeoutMs: 15_000 }
    );
    const json = extractJson(res.stdout);
    if (!json) {
      return {
        platform: 'win32',
        app: '',
        windowTitle: '',
        ok: false,
        error: normalizeStderr(res.stderr) || `exit ${res.code}`,
      };
    }
    try {
      const parsed = JSON.parse(json) as Partial<ScreenContext> & { ok?: boolean };
      return decorateScreenContext({
        platform: 'win32',
        ok: parsed.ok !== false,
        app: parsed.app ?? '',
        windowTitle: parsed.windowTitle ?? '',
        cursor: parsed.cursor,
        focusedElement: parsed.focusedElement ?? undefined,
        elementUnderCursor: parsed.elementUnderCursor ?? undefined,
        error: parsed.error,
      });
    } catch (err) {
      return { platform: 'win32', app: '', windowTitle: '', ok: false, error: (err as Error).message };
    }
  }

  if (platform === 'darwin') {
    const res = await runner.exec('osascript', ['-e', MAC_SCRIPT], { timeoutMs: 10_000 });
    const [app = '', title = ''] = res.stdout.split('\n');
    return decorateScreenContext({
      platform: 'darwin',
      ok: res.code === 0,
      app: app.trim(),
      windowTitle: title.trim(),
      error: res.code === 0 ? undefined : normalizeStderr(res.stderr),
    });
  }

  return { platform, app: '', windowTitle: '', ok: false, error: 'unsupported platform' };
}

/** UTF-16LE Base64（PowerShell `-EncodedCommand`）。 */
function encodeUtf16LeBase64(script: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < script.length; i += 1) {
    const code = script.charCodeAt(i);
    bytes.push(code & 0xff, (code >> 8) & 0xff);
  }
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += alphabet[b0 >> 2];
    out += alphabet[((b0 & 0x03) << 4) | (b1 >> 4)];
    out += i + 1 < bytes.length ? alphabet[((b1 & 0x0f) << 2) | (b2 >> 6)] : '=';
    out += i + 2 < bytes.length ? alphabet[b2 & 0x3f] : '=';
  }
  return out;
}
