"""Windows 后端：UI Automation 读上下文 + SendKeys/剪贴板执行。

状态标注（务必如实对外）：
- 本文件在 Linux 上开发，脚本只做了静态单测（占位符净化、JSON 解析、SendKeys 转义）；
- **未在 Windows 实机运行过**，``probe()`` 会返回 ``unverified`` 明细，
  ``docs/CAPABILITY-MATRIX.md`` 中相应能力标为「代码级，未实测」；
- 文本一律以 UTF-8 Base64 内联进脚本，不经命令行参数拼接，避免引号/编码问题；
- 点击优先 UIA ``InvokePattern``，拿不到就明确失败，不做坐标盲点。
"""

from __future__ import annotations

import base64
import json
import re
import sys
from typing import Any, Dict, List, Optional, Tuple

from ..contracts import (
    Action,
    ActionKind,
    CaptureOptions,
    Point,
    ProviderStatus,
    Rect,
    ScreenContext,
    TextMode,
    UiElement,
    Verification,
)
from ..errors import (
    E_EXEC_FAILED,
    E_TARGET_UNKNOWN,
    E_UNSUPPORTED_ACTION,
    ExecutionError,
    UnsupportedError,
)
from ..execution import BaseActionExecutor, PerformResult
from .base import CommandRunner, SubprocessRunner, missing_binaries

_CAPTURE_PS = r"""
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName WindowsBase
Add-Type -AssemblyName System.Windows.Forms

function Esc([string]$s) {
  if ($null -eq $s) { return '' }
  return ($s.Replace('\','\\').Replace('"','\"').Replace("`r",' ').Replace("`n",' '))
}

$script:nodes = 0
$script:limitHit = $false

function NodeJson($el, [int]$depth, [int]$maxDepth, [int]$maxNodes) {
  if ($null -eq $el) { return 'null' }
  if ($script:nodes -ge $maxNodes) { $script:limitHit = $true; return 'null' }
  $script:nodes = $script:nodes + 1
  try {
    $cur = $el.Current
    $name = [string]$cur.Name
    $role = [string]$cur.ControlType.ProgrammaticName
    $pwd = 'false'; if ($cur.IsPassword) { $pwd = 'true' }
    $enabled = 'false'; if ($cur.IsEnabled) { $enabled = 'true' }
    $value = ''
    if (-not $cur.IsPassword) {
      try {
        $vp = $el.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
        $value = [string]$vp.Current.Value
      } catch { }
    }
    $r = $cur.BoundingRectangle
    $json = '{"name":"' + (Esc $name) + '","role":"' + (Esc $role) + '","value":"' + (Esc $value) + '","enabled":' + $enabled + ',"isPassword":' + $pwd
    if ($r -ne $null) {
      $json = $json + ',"rect":{"x":' + [int]$r.X + ',"y":' + [int]$r.Y + ',"width":' + [int]$r.Width + ',"height":' + [int]$r.Height + '}'
    }
    if ($depth -lt $maxDepth) {
      $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
      $child = $walker.GetFirstChild($el)
      $children = @()
      while ($null -ne $child) {
        $childJson = NodeJson $child ($depth + 1) $maxDepth $maxNodes
        if ($childJson -ne 'null') { $children += $childJson }
        $child = $walker.GetNextSibling($child)
      }
      if ($children.Count -gt 0) { $json = $json + ',"children":[' + ($children -join ',') + ']' }
    }
    return $json + '}'
  } catch {
    return 'null'
  }
}

$focused = [System.Windows.Automation.AutomationElement]::FocusedElement
if ($null -eq $focused) { '{"ok":false,"code":"NO_ACTIVE_WINDOW"}'; exit 0 }
$fpid = $focused.Current.ProcessId
$proc = Get-Process -Id $fpid -ErrorAction SilentlyContinue
if ($null -eq $proc) { '{"ok":false,"code":"NO_ACTIVE_WINDOW"}'; exit 0 }
$hwnd = $proc.MainWindowHandle
$winRoot = $null
if ($hwnd -ne 0) { $winRoot = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd) }
if ($null -eq $winRoot) { $winRoot = $focused }

$tree = NodeJson $winRoot 0 __MAX_DEPTH__ __MAX_NODES__
$treeLimit = $script:limitHit
$script:nodes = 0
$focusedJson = NodeJson $focused 0 2 40
$underJson = 'null'
try {
  $cursor = [System.Windows.Forms.Cursor]::Position
  $point = [System.Windows.Point]::new($cursor.X, $cursor.Y)
  $under = [System.Windows.Automation.AutomationElement]::FromPoint($point)
  $script:nodes = 0
  $underJson = NodeJson $under 0 1 20
  $cursorJson = '{"x":' + [int]$cursor.X + ',"y":' + [int]$cursor.Y + '}'
} catch {
  $cursorJson = 'null'
}
'{"ok":true,"app":"' + (Esc ([string]$proc.ProcessName)) + '","windowTitle":"' + (Esc ([string]$proc.MainWindowTitle)) + '","focused":' + $focusedJson + ',"underCursor":' + $underJson + ',"cursor":' + $cursorJson + ',"tree":' + $tree + ',"truncated":' + $(if ($treeLimit) {'true'} else {'false'}) + '}'
"""

_TYPE_PASTE_PS = r"""
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$text = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('__TEXT_B64__'))
$prev = ''
$hadPrev = $false
try { $prev = [System.Windows.Forms.Clipboard]::GetText(); $hadPrev = $true } catch { }
[System.Windows.Forms.Clipboard]::SetText($text)
Start-Sleep -Milliseconds __SETTLE_MS__
[System.Windows.Forms.SendKeys]::SendWait('^v')
Start-Sleep -Milliseconds 180
if ($hadPrev) { [System.Windows.Forms.Clipboard]::SetText($prev) }
'{"ok":true}'
"""

_TYPE_KEYS_PS = r"""
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$keys = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('__KEYS_B64__'))
[System.Windows.Forms.SendKeys]::SendWait($keys)
'{"ok":true}'
"""

_KEY_PS = r"""
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.SendKeys]::SendWait('__SENDKEYS__')
'{"ok":true}'
"""

_CLICK_PS = r"""
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName WindowsBase

$name = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('__NAME_B64__'))
$role = '__ROLE__'
$tx = __X__; $ty = __Y__; $tw = __W__; $th = __H__
$script:found = $null

function FindNode($el, [int]$depth) {
  if ($null -eq $script:found -or $null -eq $el -or $depth -lt 0) { return }
  try {
    $cur = $el.Current
    $r = $cur.BoundingRectangle
    $sameType = ([string]$cur.ControlType.ProgrammaticName -eq $role)
    $sameName = ([string]$cur.Name -eq $name)
    $sameRect = ($Math.Abs([int]$r.X - $tx) -le 4) -and ($Math.Abs([int]$r.Y - $ty) -le 4) -and ($Math.Abs([int]$r.Width - $tw) -le 4) -and ($Math.Abs([int]$r.Height - $th) -le 4)
    if ($sameType -and $sameName -and $sameRect) { $script:found = $el; return }
    $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
    $child = $walker.GetFirstChild($el)
    while ($null -ne $child) {
      FindNode $child ($depth - 1)
      if ($null -ne $script:found) { return }
      $child = $walker.GetNextSibling($child)
    }
  } catch { }
}

$focused = [System.Windows.Automation.AutomationElement]::FocusedElement
if ($null -eq $focused) { '{"ok":false,"code":"NO_ACTIVE_WINDOW"}'; exit 0 }
$proc = Get-Process -Id $focused.Current.ProcessId -ErrorAction SilentlyContinue
$winRoot = $focused
if ($proc -ne $null -and $proc.MainWindowHandle -ne 0) {
  $candidate = [System.Windows.Automation.AutomationElement]::FromHandle($proc.MainWindowHandle)
  if ($null -ne $candidate) { $winRoot = $candidate }
}
FindNode $winRoot 8
if ($null -eq $script:found) { '{"ok":false,"code":"TARGET_NOT_FOUND"}'; exit 0 }
try {
  $pattern = $script:found.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
  $pattern.Invoke()
  '{"ok":true}'
} catch {
  '{"ok":false,"code":"NO_INVOKE_PATTERN"}'
}
"""

_VERIFY_PS = r"""
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$f = [System.Windows.Automation.AutomationElement]::FocusedElement
if ($null -eq $f) { '{"ok":false,"code":"NO_ACTIVE_WINDOW"}'; exit 0 }
$pwd = 'false'; if ($f.Current.IsPassword) { $pwd = 'true' }
$value = ''
if ($pwd -eq 'false') {
  try {
    $vp = $f.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
    $value = [string]$vp.Current.Value
  } catch { }
}
'{"ok":true,"isPassword":' + $pwd + ',"value":"' + ($value.Replace('\','\\').Replace('"','\"').Replace("`r",' ').Replace("`n",' ')) + '"}'
"""

SENDKEYS_ESCAPE = {
    "+": "{+}",
    "^": "{^}",
    "%": "{%}",
    "~": "{~}",
    "(": "{(}",
    ")": "{)}",
    "{": "{{}",
    "}": "{}}",
    "[": "{[}",
    "]": "{]}",
}

KEY_MAP = {
    "enter": "{ENTER}",
    "return": "{ENTER}",
    "tab": "{TAB}",
    "space": " ",
    "esc": "{ESC}",
    "escape": "{ESC}",
    "backspace": "{BACKSPACE}",
    "delete": "{DELETE}",
    "del": "{DELETE}",
    "home": "{HOME}",
    "end": "{END}",
    "pageup": "{PGUP}",
    "pagedown": "{PGDN}",
    "up": "{UP}",
    "down": "{DOWN}",
    "left": "{LEFT}",
    "right": "{RIGHT}",
}

MODIFIERS = {"ctrl": "^", "control": "^", "alt": "%", "shift": "+"}


def sendkeys_escape(text: str) -> str:
    return "".join(SENDKEYS_ESCAPE.get(ch, " " if ch == "\t" else ch) for ch in text)


def combo_to_sendkeys(keys: str) -> str:
    tokens = [token.strip().lower() for token in keys.split("+") if token.strip()]
    if not tokens:
        raise ExecutionError("empty key combination", code=E_EXEC_FAILED)
    prefix = ""
    for token in tokens[:-1]:
        if token not in MODIFIERS:
            raise UnsupportedError("Windows sendkeys does not support modifier: " + token)
        prefix += MODIFIERS[token]
    last = tokens[-1]
    if last in KEY_MAP:
        return prefix + KEY_MAP[last]
    if len(last) == 1 and (last.isalnum() or last in "!@#$&*_-.=,"):
        return prefix + last
    raise UnsupportedError("Windows sendkeys does not support key: " + last)


def _decode_b64(value: str) -> str:
    return base64.b64decode(value.encode("ascii")).decode("utf-8")


def _b64(text: str) -> str:
    return base64.b64encode(text.encode("utf-8")).decode("ascii")


def _safe_script(template: str, **replacements: Any) -> str:
    script = template
    for key, value in replacements.items():
        script = script.replace("__%s__" % key, str(value))
    return script


class Win32Provider:
    platform = "windows"
    backend = "uia-powershell"

    def __init__(
        self,
        runner: Optional[CommandRunner] = None,
        powershell: str = "powershell",
    ) -> None:
        self.runner = runner or SubprocessRunner()
        self.powershell = powershell

    def probe(self) -> ProviderStatus:
        reasons: List[str] = []
        if not sys.platform.startswith("win"):
            reasons.append("requires-windows")
        if missing_binaries([self.powershell]):
            reasons.append("missing:" + self.powershell)
        return ProviderStatus(
            platform=self.platform,
            backend=self.backend,
            available=not reasons,
            degraded=tuple(reasons),
            details={
                "uia": "code-only",
                "sendkeys": "code-only",
                "clipboard": "code-only",
                "verifiedOnWindows": False,
            },
        )

    def can_read_values(self) -> bool:
        return self.probe().available

    def _encoded(self, script: str) -> List[str]:
        encoded = base64.b64encode(script.encode("utf-16-le")).decode("ascii")
        return [
            self.powershell,
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-STA",
            "-EncodedCommand",
            encoded,
        ]

    def capture(self, options: Optional[CaptureOptions] = None) -> ScreenContext:
        opts = options or CaptureOptions()
        status = self.probe()
        if not status.available:
            raise UnsupportedError(
                "UIA backend unavailable: " + ",".join(status.degraded), code="BACKEND_MISSING"
            )
        script = _safe_script(
            _CAPTURE_PS, MAX_DEPTH=str(max(1, opts.max_depth)), MAX_NODES=str(max(50, opts.max_nodes))
        )
        result = self.runner.run(self._encoded(script), timeout_s=20.0)
        if not result.ok:
            raise UnsupportedError("UIA capture failed: " + (result.stderr or "")[-200:])
        payload = self._parse_json(result.last_json_line())
        return parse_capture_payload(payload, opts)

    @staticmethod
    def _parse_json(line: str) -> Dict[str, Any]:
        if not line:
            raise UnsupportedError("UIA capture produced no JSON")
        try:
            return json.loads(line)
        except json.JSONDecodeError as exc:
            raise UnsupportedError("UIA capture JSON invalid: %s" % exc) from exc

    # -- 供执行器使用 -----------------------------------------------------

    def run_action_script(self, script: str, timeout_s: float = 20.0) -> Dict[str, Any]:
        result = self.runner.run(self._encoded(script), timeout_s=timeout_s)
        if not result.ok:
            raise ExecutionError(
                "powershell action failed: " + (result.stderr or result.stdout or "")[-300:],
                code=E_EXEC_FAILED,
            )
        return self._parse_json(result.last_json_line())

    def read_focused(self) -> Tuple[bool, str, bool]:
        """返回 ``(ok, value, is_password)``。"""
        payload = self.run_action_script(_VERIFY_PS, timeout_s=12.0)
        return bool(payload.get("ok")), str(payload.get("value", "")), bool(payload.get("isPassword"))


def parse_capture_payload(payload: Dict[str, Any], options: CaptureOptions) -> ScreenContext:
    if not payload.get("ok"):
        return ScreenContext(
            platform="windows",
            backend="uia-powershell",
            app="",
            window_title="",
            captured_at=_now_ms(),
            ok=False,
            error_code=str(payload.get("code", "CAPTURE_FAILED")),
            error_detail="UIA capture returned ok:false",
        )

    counter = {"n": 0, "truncated": bool(payload.get("truncated"))}

    def convert(node: Optional[Dict[str, Any]], depth: int = 0) -> Optional[UiElement]:
        if not isinstance(node, dict):
            return None
        if counter["n"] >= options.max_nodes:
            counter["truncated"] = True
            return None
        counter["n"] += 1
        node_id = "uia-%d" % counter["n"]
        rect = None
        raw_rect = node.get("rect")
        if isinstance(raw_rect, dict):
            rect = Rect(
                int(raw_rect.get("x", 0)),
                int(raw_rect.get("y", 0)),
                int(raw_rect.get("width", 0)),
                int(raw_rect.get("height", 0)),
            )
        is_password = bool(node.get("isPassword"))
        value = "" if is_password or not options.include_values else str(node.get("value", ""))
        children: Tuple[UiElement, ...] = ()
        if options.include_subtree and depth < options.max_depth and isinstance(node.get("children"), list):
            collected = [convert(child, depth + 1) for child in node["children"]]
            children = tuple(child for child in collected if child is not None)
        return UiElement(
            element_id=node_id,
            role=str(node.get("role", "")),
            name=str(node.get("name", "")),
            value=value,
            rect=rect,
            enabled=bool(node.get("enabled", True)),
            is_password=is_password,
            depth=depth,
            children=children,
        )

    root = convert(payload.get("tree"))
    focused_raw = payload.get("focused")
    focused = None
    if isinstance(focused_raw, dict):
        # 焦点元素在树里按 role+name+rect 找同一个节点，找不到就用独立副本
        role = str(focused_raw.get("role", ""))
        name = str(focused_raw.get("name", ""))
        raw_rect = focused_raw.get("rect") or {}
        rect = Rect(
            int(raw_rect.get("x", 0)),
            int(raw_rect.get("y", 0)),
            int(raw_rect.get("width", 0)),
            int(raw_rect.get("height", 0)),
        )
        if root is not None:
            for element in root.walk():
                if element.role == role and element.name == name and element.rect and element.rect.near(rect):
                    focused = element
                    break
        if focused is None:
            counter_backup = counter["n"]
            counter["n"] = 0
            focused = convert(focused_raw)
            counter["n"] = counter_backup

    under = None
    if isinstance(payload.get("underCursor"), dict):
        counter["n"] = 0
        under = convert(payload["underCursor"])

    cursor = None
    if isinstance(payload.get("cursor"), dict):
        cursor = Point(int(payload["cursor"].get("x", 0)), int(payload["cursor"].get("y", 0)))

    degraded: List[str] = []
    if root is None:
        degraded.append("uia-tree-unavailable")
    if focused is None:
        degraded.append("focus-unavailable")
    truncated = counter["truncated"]
    if truncated:
        degraded.append("subtree-truncated")

    return ScreenContext(
        platform="windows",
        backend="uia-powershell",
        app=str(payload.get("app", "")),
        window_title=str(payload.get("windowTitle", "")),
        captured_at=_now_ms(),
        focused=focused,
        under_cursor=under,
        cursor=cursor,
        root=root,
        truncated=truncated,
        degraded=tuple(degraded),
        window_rect=root.rect if root is not None else None,
    )


class Win32Executor(BaseActionExecutor):
    platform = "windows"
    backend = "uia-powershell"
    supports_submit = True

    def __init__(self, provider: Win32Provider, **kwargs) -> None:
        super().__init__(provider, **kwargs)
        self.win_provider = provider

    def probe(self) -> ProviderStatus:
        return self.win_provider.probe()

    def _can_read_values(self) -> bool:
        return self.win_provider.can_read_values()

    def _read_focused_value(self, context: ScreenContext) -> Optional[str]:
        if not self._can_read_values():
            return None
        ok, value, is_password = self.win_provider.read_focused()
        if not ok or is_password:
            return None
        return value

    def _perform(self, action: Action, context: ScreenContext) -> PerformResult:
        if action.kind is ActionKind.TYPE_TEXT:
            text = self._sanitize_text(action.text)
            if action.text_mode is TextMode.PASTE:
                script = _safe_script(
                    _TYPE_PASTE_PS, TEXT_B64=_b64(text), SETTLE_MS="80"
                )
                self.win_provider.run_action_script(script)
                return PerformResult(performed=True, notes=("clipboard-paste",))
            script = _safe_script(_TYPE_KEYS_PS, KEYS_B64=_b64(sendkeys_escape(text)))
            self.win_provider.run_action_script(script)
            return PerformResult(performed=True, notes=("sendkeys-typing",))

        if action.kind is ActionKind.PRESS_KEY:
            sendkeys = combo_to_sendkeys(action.keys)
            self.win_provider.run_action_script(_safe_script(_KEY_PS, SENDKEYS=sendkeys))
            return PerformResult(performed=True)

        if action.kind is ActionKind.SUBMIT:
            self.win_provider.run_action_script(_safe_script(_KEY_PS, SENDKEYS="{ENTER}"))
            return PerformResult(performed=True, notes=("submit-key",))

        if action.kind is ActionKind.CLICK:
            target = action.target
            if target is None or target.rect is None:
                raise ExecutionError("click requires target rect", code=E_EXEC_FAILED)
            if not re.match(r"^ControlType\.[A-Za-z]+$", target.role):
                raise ExecutionError("invalid control type: " + target.role, code=E_TARGET_UNKNOWN)
            script = _safe_script(
                _CLICK_PS,
                NAME_B64=_b64(target.name),
                ROLE=target.role,
                X=str(target.rect.x),
                Y=str(target.rect.y),
                W=str(target.rect.width),
                H=str(target.rect.height),
            )
            payload = self.win_provider.run_action_script(script)
            if not payload.get("ok"):
                raise ExecutionError(
                    "UIA invoke failed: " + str(payload.get("code")), code=E_EXEC_FAILED
                )
            return PerformResult(performed=True, verification=Verification.UNAVAILABLE)

        raise ExecutionError("unsupported action", code=E_UNSUPPORTED_ACTION)


def _now_ms() -> int:
    import time

    return int(time.time() * 1000)
