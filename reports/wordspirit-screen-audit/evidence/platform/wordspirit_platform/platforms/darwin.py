"""macOS 后端：Accessibility（System Events / AppleScript）+ 剪贴板。

状态标注：
- 与 Windows 后端一样，本文件只在 Linux 上做静态单测，**未在 macOS 实机验证**；
- 需要「辅助功能」授权；未授权时 osascript 会报错，这里映射成 ``PERMISSION_DENIED``，
  不做静默降级；
- ScreenCaptureKit 未接入（需要 PyObjC 与「屏幕录制」授权），能力矩阵里标 unsupported，
  本层也从不截屏；
- 子树只取一层子元素名称，深度受 AppleScript 性能限制，``degraded`` 会写明
  ``ax-shallow-tree``。
"""

from __future__ import annotations

import base64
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
    E_PERMISSION_DENIED,
    E_UNSUPPORTED_ACTION,
    ExecutionError,
    PermissionDeniedError,
    UnsupportedError,
)
from ..execution import BaseActionExecutor, PerformResult
from .base import CommandRunner, SubprocessRunner, missing_binaries, which

_CAPTURE_AS = r"""
on clean(t)
  try
    set t to t as text
  on error
    return ""
  end try
  set AppleScript's text item delimiters to {tab, linefeed, return}
  set parts to text items of t
  set AppleScript's text item delimiters to " "
  set t to parts as text
  set AppleScript's text item delimiters to ""
  return t
end clean

set out to ""
tell application "System Events"
  set p to first application process whose frontmost is true
  set out to out & "app" & tab & (my clean(name of p)) & linefeed
  try
    set out to out & "title" & tab & (my clean(name of front window of p)) & linefeed
  end try
  try
    set f to value of attribute "AXFocusedUIElement" of p
    set fRole to ""
    set fSubrole to ""
    set fName to ""
    try
      set fRole to my clean(role of f)
    end try
    try
      set fSubrole to my clean(subrole of f)
    end try
    try
      set fName to my clean(description of f)
    end try
    set fValue to ""
    if fRole is not "AXSecureTextField" and fSubrole is not "AXSecureTextField" then
      try
        set fValue to my clean(value of f)
      end try
    end if
    set fPos to {0, 0}
    try
      set fPos to position of f
    end try
    set fSize to {0, 0}
    try
      set fSize to size of f
    end try
    set out to out & "focus" & tab & fRole & tab & fSubrole & tab & fName & tab & fValue & tab & (item 1 of fPos) & tab & (item 2 of fPos) & tab & (item 1 of fSize) & tab & (item 2 of fSize) & linefeed
  end try
  try
    set w to front window of p
    set wPos to position of w
    set wSize to size of w
    set out to out & "win" & tab & (item 1 of wPos) & tab & (item 2 of wPos) & tab & (item 1 of wSize) & tab & (item 2 of wSize) & linefeed
  end try
  try
    set kids to UI elements of front window of p
    set kidCount to 0
    repeat with k in kids
      if kidCount is greater than or equal to 40 then exit repeat
      try
        set out to out & "kid" & tab & (my clean(role of k)) & tab & (my clean(description of k)) & linefeed
        set kidCount to kidCount + 1
      end try
    end repeat
  end try
end tell
return out
"""

_VERIFY_AS = r"""
on clean(t)
  try
    set t to t as text
  on error
    return ""
  end try
  set AppleScript's text item delimiters to {tab, linefeed, return}
  set parts to text items of t
  set AppleScript's text item delimiters to " "
  set t to parts as text
  set AppleScript's text item delimiters to ""
  return t
end clean

tell application "System Events"
  set p to first application process whose frontmost is true
  set f to value of attribute "AXFocusedUIElement" of p
  set fRole to role of f
  set fSubrole to ""
  try
    set fSubrole to subrole of f
  end try
  set isPwd to "false"
  if fRole is "AXSecureTextField" or fSubrole is "AXSecureTextField" then set isPwd to "true"
  set v to ""
  if isPwd is "false" then
    try
      set v to my clean(value of f)
    end try
  end if
  return "ok" & tab & isPwd & tab & v
end tell
"""

_KEY_CODE = {
    "return": 36,
    "enter": 36,
    "tab": 48,
    "space": 49,
    "esc": 53,
    "escape": 53,
    "backspace": 51,
    "delete": 117,
    "home": 115,
    "end": 119,
    "pageup": 116,
    "pagedown": 121,
    "up": 126,
    "down": 125,
    "left": 123,
    "right": 124,
}

_MODIFIERS = {
    "cmd": "command down",
    "command": "command down",
    "ctrl": "control down",
    "control": "control down",
    "alt": "option down",
    "option": "option down",
    "shift": "shift down",
}


class DarwinProvider:
    platform = "macos"
    backend = "ax-osascript"

    def __init__(self, runner: Optional[CommandRunner] = None, osascript: str = "osascript") -> None:
        self.runner = runner or SubprocessRunner()
        self.osascript = osascript

    def probe(self) -> ProviderStatus:
        reasons: List[str] = []
        if not sys.platform == "darwin":
            reasons.append("requires-macos")
        if missing_binaries([self.osascript]):
            reasons.append("missing:" + self.osascript)
        return ProviderStatus(
            platform=self.platform,
            backend=self.backend,
            available=not reasons,
            degraded=tuple(reasons),
            details={
                "accessibility": "code-only",
                "screenCaptureKit": "unsupported",
                "verifiedOnMacos": False,
            },
        )

    def can_read_values(self) -> bool:
        return self.probe().available

    # -- 采集 -------------------------------------------------------------

    def capture(self, options: Optional[CaptureOptions] = None) -> ScreenContext:
        opts = options or CaptureOptions()
        status = self.probe()
        if not status.available:
            raise UnsupportedError(
                "macOS accessibility backend unavailable: " + ",".join(status.degraded),
                code="BACKEND_MISSING",
            )
        result = self.runner.run([self.osascript, "-e", _CAPTURE_AS], timeout_s=20.0)
        if not result.ok:
            detail = (result.stderr or result.stdout or "").strip()
            if "not allowed assistive access" in detail or "-1719" in detail or "1743" in detail:
                raise PermissionDeniedError("accessibility permission denied: " + detail[-200:])
            raise UnsupportedError("osascript capture failed: " + detail[-200:])
        return parse_capture_text(result.stdout, opts)

    def read_focused(self) -> Tuple[bool, str, bool]:
        result = self.runner.run([self.osascript, "-e", _VERIFY_AS], timeout_s=12.0)
        if not result.ok:
            return False, "", False
        for line in result.stdout.splitlines():
            fields = line.split("\t")
            if fields and fields[0] == "ok" and len(fields) >= 3:
                return True, fields[2], fields[1] == "true"
        return False, "", False

    def run_script(self, script: str, args: Optional[List[str]] = None, timeout_s: float = 15.0):
        argv = [self.osascript, "-e", script]
        if args:
            argv.extend(args)
        result = self.runner.run(argv, timeout_s=timeout_s)
        if not result.ok:
            detail = (result.stderr or result.stdout or "").strip()
            if "not allowed assistive access" in detail or "1743" in detail or "-1719" in detail:
                raise PermissionDeniedError("accessibility permission denied", code=E_PERMISSION_DENIED)
            raise ExecutionError("osascript action failed: " + detail[-200:], code=E_EXEC_FAILED)
        return result


def parse_capture_text(text: str, options: CaptureOptions) -> ScreenContext:
    app = ""
    title = ""
    focused: Optional[UiElement] = None
    cursor: Optional[Point] = None
    window_rect: Optional[Rect] = None
    kids: List[UiElement] = []

    for raw in (text or "").splitlines():
        fields = raw.split("\t")
        if not fields:
            continue
        head = fields[0]
        if head == "app" and len(fields) >= 2:
            app = fields[1]
        elif head == "title" and len(fields) >= 2:
            title = fields[1]
        elif head == "focus" and len(fields) >= 9:
            role, subrole = fields[1], fields[2]
            name = fields[3]
            value = fields[4]
            try:
                rect = Rect(int(fields[5]), int(fields[6]), int(fields[7]), int(fields[8]))
            except ValueError:
                rect = None
            is_password = "SecureTextField" in role or "SecureTextField" in subrole
            focused = UiElement(
                element_id="ax-focused",
                role=role or "unknown",
                name=name,
                value="" if is_password or not options.include_values else value,
                rect=rect,
                is_password=is_password,
            )
        elif head == "win" and len(fields) >= 5:
            try:
                window_rect = Rect(int(fields[1]), int(fields[2]), int(fields[3]), int(fields[4]))
            except ValueError:
                window_rect = None
        elif head == "kid" and len(fields) >= 3:
            if len(kids) < min(40, options.max_nodes):
                kids.append(
                    UiElement(
                        element_id="ax-kid-%d" % len(kids),
                        role=fields[1] or "unknown",
                        name=fields[2],
                        depth=1,
                    )
                )

    root_children: Tuple[UiElement, ...] = tuple(kids) if options.include_subtree else ()
    root = UiElement(
        element_id="ax-window",
        role="window",
        name=title or "window",
        rect=window_rect,
        children=root_children,
    ) if (title or window_rect) else None

    degraded: List[str] = []
    if focused is None:
        degraded.append("focus-unavailable")
    if options.include_subtree:
        degraded.append("ax-shallow-tree")
    if root is None:
        degraded.append("no-window")

    visible: List[str] = [k.name for k in kids if k.name][:20]
    return ScreenContext(
        platform="macos",
        backend="ax-osascript",
        app=app,
        window_title=title,
        captured_at=_now_ms(),
        focused=focused,
        under_cursor=None,
        cursor=cursor,
        root=root,
        window_rect=window_rect,
        visible_texts=tuple(visible),
        degraded=tuple(degraded),
    )


class DarwinExecutor(BaseActionExecutor):
    platform = "macos"
    backend = "ax-osascript"
    supports_submit = True

    def __init__(self, provider: DarwinProvider, **kwargs) -> None:
        super().__init__(provider, **kwargs)
        self.darwin_provider = provider

    def probe(self) -> ProviderStatus:
        return self.darwin_provider.probe()

    def _can_read_values(self) -> bool:
        return self.darwin_provider.can_read_values()

    def _read_focused_value(self, context: ScreenContext) -> Optional[str]:
        if not self._can_read_values():
            return None
        ok, value, is_password = self.darwin_provider.read_focused()
        if not ok or is_password:
            return None
        return value

    def _perform(self, action: Action, context: ScreenContext) -> PerformResult:
        if action.kind is ActionKind.TYPE_TEXT:
            text = self._sanitize_text(action.text)
            if action.text_mode is TextMode.PASTE and which("pbcopy"):
                return self._paste(text)
            # keystroke 走 run argv，文本不进脚本源码，避免引号注入
            self.darwin_provider.run_script(
                'on run argv\n  tell application "System Events" to keystroke (item 1 of argv)\nend run',
                args=[text],
            )
            return PerformResult(performed=True, notes=("keystroke",))

        if action.kind is ActionKind.PRESS_KEY:
            script = self._hotkey_script(action.keys)
            self.darwin_provider.run_script(script)
            return PerformResult(performed=True)

        if action.kind is ActionKind.SUBMIT:
            self.darwin_provider.run_script(
                'tell application "System Events" to key code 36'
            )
            return PerformResult(performed=True, notes=("submit-key",))

        if action.kind is ActionKind.CLICK:
            target = action.target
            if target is None or target.rect is None:
                raise ExecutionError("click requires target rect", code=E_EXEC_FAILED)
            center = target.rect.center
            if which("cliclick"):
                self.darwin_provider.runner.run(
                    ["cliclick", "c:%d,%d" % (center.x, center.y)], timeout_s=10.0
                )
            else:
                self.darwin_provider.run_script(
                    'tell application "System Events" to click at {%d, %d}' % (center.x, center.y)
                )
            return PerformResult(performed=True, verification=Verification.UNAVAILABLE)

        raise ExecutionError("unsupported action", code=E_UNSUPPORTED_ACTION)

    def _paste(self, text: str) -> PerformResult:
        previous = self.darwin_provider.runner.run(["pbpaste"], timeout_s=3.0)
        had_previous = previous.ok
        self.darwin_provider.runner.run(["pbcopy"], timeout_s=3.0, stdin=text)
        notes: List[str] = []
        try:
            self.darwin_provider.run_script(
                'tell application "System Events" to keystroke "v" using command down'
            )
        finally:
            if had_previous:
                try:
                    self.darwin_provider.runner.run(["pbcopy"], timeout_s=3.0, stdin=previous.stdout)
                    notes.append("clipboard-restored")
                except Exception:  # noqa: BLE001
                    notes.append("clipboard-restore-failed")
            else:
                notes.append("clipboard-not-restored")
        return PerformResult(performed=True, notes=tuple(notes))

    @staticmethod
    def _hotkey_script(keys: str) -> str:
        tokens = [token.strip().lower() for token in keys.split("+") if token.strip()]
        if not tokens:
            raise ExecutionError("empty key combination", code=E_EXEC_FAILED)
        modifiers = []
        for token in tokens[:-1]:
            if token not in _MODIFIERS:
                raise UnsupportedError("macOS does not support modifier: " + token)
            modifiers.append(_MODIFIERS[token])
        last = tokens[-1]
        using = "{" + ", ".join(modifiers) + "}" if modifiers else ""
        if last in _KEY_CODE:
            base = "key code %d" % _KEY_CODE[last]
            if using:
                return 'tell application "System Events" to %s using %s' % (base, using)
            return 'tell application "System Events" to %s' % base
        if len(last) == 1:
            if using:
                return 'tell application "System Events" to keystroke "%s" using %s' % (
                    _escape_applescript(last),
                    using,
                )
            return 'tell application "System Events" to keystroke "%s"' % _escape_applescript(last)
        raise UnsupportedError("macOS does not support key: " + last)


def _escape_applescript(text: str) -> str:
    return text.replace("\\", "\\\\").replace('"', '\\"')


def _now_ms() -> int:
    import time

    return int(time.time() * 1000)
