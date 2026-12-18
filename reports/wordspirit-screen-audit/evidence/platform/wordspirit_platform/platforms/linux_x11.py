"""Linux / X11 后端：xdotool（必需）+ AT-SPI（可选）。

边界：
- 只支持 X11；Wayland 下 ``xdotool`` 无法注入，``probe()`` 明确返回不可用，
  不做"看起来点了"的假成功；
- 有 AT-SPI 时能拿到焦点元素、密码框标记与受限子树；没有时只有应用、窗口、
  光标与窗口矩形，``degraded`` 里写清 ``atspi-unavailable``；
- 文本优先走剪贴板粘贴（Unicode 与长文本更稳），并恢复原剪贴板；
  ``TextMode.TYPE`` 走 xdotool 逐字输入，供无法粘贴的目标使用。
"""

from __future__ import annotations

import os
import re
from typing import Dict, List, Optional, Tuple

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
    E_NO_ACTIVE_WINDOW,
    E_UNSUPPORTED_ACTION,
    CaptureError,
    ExecutionError,
    UnsupportedError,
)
from ..execution import BaseActionExecutor, PerformResult
from .base import CommandRunner, SubprocessRunner, missing_binaries
from .linux_atspi import AtspiReader

_KEYS_RE = re.compile(r"^[A-Za-z0-9_+\- ]+$")


def _shell_kv(stdout: str) -> Dict[str, str]:
    values: Dict[str, str] = {}
    for line in (stdout or "").splitlines():
        if "=" in line:
            key, _, value = line.partition("=")
            values[key.strip()] = value.strip()
    return values


def _first_int(stdout: str) -> Optional[int]:
    for line in (stdout or "").splitlines():
        line = line.strip()
        if line.isdigit():
            return int(line)
    return None


class LinuxX11Provider:
    platform = "linux"
    backend = "x11-xdotool"

    def __init__(
        self,
        runner: Optional[CommandRunner] = None,
        atspi: Optional[AtspiReader] = None,
        env: Optional[Dict[str, str]] = None,
    ) -> None:
        self.runner = runner or SubprocessRunner()
        self.atspi = atspi if atspi is not None else AtspiReader()
        self.env = env if env is not None else dict(os.environ)

    # -- 探测 -------------------------------------------------------------

    def probe(self) -> ProviderStatus:
        display = self.env.get("DISPLAY", "")
        session = self.env.get("XDG_SESSION_TYPE", "").lower()
        missing = missing_binaries(["xdotool"])
        reasons: List[str] = []
        if not display:
            reasons.append("no-display")
        if session == "wayland" and not display:
            reasons.append("wayland-unsupported")
        if missing:
            reasons.append("missing:" + ",".join(missing))
        atspi_ok, atspi_reason = self.atspi.probe()
        if not atspi_ok:
            reasons.append("atspi-unavailable")
        available = bool(display) and not missing
        details = {
            "display": display,
            "sessionType": session or "unknown",
            "xdotool": "xdotool" if not missing else "",
            "atspi": atspi_ok,
            "atspiReason": atspi_reason,
        }
        return ProviderStatus(
            platform=self.platform,
            backend=self.backend,
            available=available,
            degraded=tuple(reasons),
            details=details,
        )

    def can_read_values(self) -> bool:
        return self.atspi.probe()[0]

    # -- 采集 -------------------------------------------------------------

    def capture(self, options: Optional[CaptureOptions] = None) -> ScreenContext:
        opts = options or CaptureOptions()
        status = self.probe()
        if not status.available:
            raise UnsupportedError(
                "xdotool backend unavailable: " + ",".join(status.degraded) or "unknown",
                code="BACKEND_MISSING",
            )

        wid = self._active_window()
        if wid is None:
            raise CaptureError("no active window", code=E_NO_ACTIVE_WINDOW)

        title = self._window_name(wid)
        window_rect = self._window_rect(wid)
        cursor = self._cursor()
        app = self._app_name(wid)

        degraded: List[str] = []
        focused: Optional[UiElement] = None
        under_cursor: Optional[UiElement] = None
        visible: Tuple[str, ...] = ()
        truncated = False

        if opts.include_subtree and self.atspi.probe()[0]:
            snapshot = self.atspi.snapshot(cursor, max_nodes=opts.max_nodes, max_depth=opts.max_depth)
            if snapshot is not None:
                app = snapshot.app or app
                title = snapshot.window_title or title
                window_rect = snapshot.window_rect or window_rect
                focused = snapshot.focused
                under_cursor = snapshot.under_cursor
                visible = snapshot.visible_texts
                truncated = snapshot.truncated
                root = snapshot.root
            else:
                degraded.append("atspi-read-failed")
                root = self._window_root(wid, title, window_rect)
        else:
            degraded.append("atspi-unavailable")
            root = self._window_root(wid, title, window_rect)

        if focused is None and "atspi-unavailable" not in degraded:
            degraded.append("focus-unavailable")
        if under_cursor is None and cursor is not None:
            under_cursor = self._element_at(root, cursor)
        if opts.include_subtree and truncated:
            degraded.append("subtree-truncated")

        return ScreenContext(
            platform=self.platform,
            backend=self.backend,
            app=app,
            window_title=title,
            captured_at=_now_ms(),
            focused=focused,
            under_cursor=under_cursor,
            cursor=cursor,
            root=root,
            window_rect=window_rect,
            visible_texts=visible,
            truncated=truncated,
            degraded=tuple(degraded),
        )

    # -- 读取细节 ---------------------------------------------------------

    def _active_window(self) -> Optional[int]:
        for args in (["getactivewindow"], ["getwindowfocus"]):
            result = self.runner.run(["xdotool", *args], timeout_s=3.0)
            if result.ok:
                value = _first_int(result.stdout)
                if value:
                    return value
        return None

    def _window_name(self, wid: int) -> str:
        result = self.runner.run(["xdotool", "getwindowname", str(wid)], timeout_s=3.0)
        if not result.ok:
            return ""
        lines = [line.strip() for line in result.stdout.splitlines() if line.strip()]
        return lines[-1] if lines else ""

    def _window_rect(self, wid: int) -> Optional[Rect]:
        result = self.runner.run(["xdotool", "getwindowgeometry", "--shell", str(wid)], timeout_s=3.0)
        if not result.ok:
            return None
        values = _shell_kv(result.stdout)
        try:
            return Rect(
                int(values["X"]), int(values["Y"]), int(values["WIDTH"]), int(values["HEIGHT"])
            )
        except (KeyError, ValueError):
            return None

    def _cursor(self) -> Optional[Point]:
        result = self.runner.run(["xdotool", "getmouselocation", "--shell"], timeout_s=3.0)
        if not result.ok:
            return None
        values = _shell_kv(result.stdout)
        try:
            return Point(int(values["X"]), int(values["Y"]))
        except (KeyError, ValueError):
            return None

    def _app_name(self, wid: int) -> str:
        result = self.runner.run(["xdotool", "getwindowpid", str(wid)], timeout_s=3.0)
        pid = _first_int(result.stdout) if result.ok else None
        if pid:
            try:
                with open("/proc/%d/comm" % pid, "r", encoding="utf-8") as handle:
                    return handle.read().strip() or "pid:%d" % pid
            except OSError:
                pass
        result = self.runner.run(["xprop", "-id", str(wid), "WM_CLASS"], timeout_s=3.0)
        if result.ok:
            names = re.findall(r'"([^"]*)"', result.stdout)
            if names:
                return names[-1]
        return "unknown"

    @staticmethod
    def _window_root(wid: int, title: str, rect: Optional[Rect]) -> UiElement:
        return UiElement(
            element_id="win-%d" % wid,
            role="window",
            name=title or "window",
            rect=rect,
        )

    @staticmethod
    def _element_at(root: Optional[UiElement], point: Point) -> Optional[UiElement]:
        if root is None:
            return None
        best: Optional[UiElement] = None
        for element in root.walk():
            rect = element.rect
            if rect is None:
                continue
            if rect.x <= point.x < rect.x + rect.width and rect.y <= point.y < rect.y + rect.height:
                if best is None or (rect.area <= (best.rect.area if best.rect else 0)):
                    best = element
        return best


class XdotoolExecutor(BaseActionExecutor):
    platform = "linux"
    backend = "x11-xdotool"
    supports_submit = True

    def __init__(
        self,
        provider: LinuxX11Provider,
        runner: Optional[CommandRunner] = None,
        **kwargs,
    ) -> None:
        super().__init__(provider, **kwargs)
        self.x_provider = provider
        self.runner = runner or provider.runner

    def probe(self) -> ProviderStatus:
        return self.x_provider.probe()

    def _can_read_values(self) -> bool:
        return self.x_provider.can_read_values()

    def _read_focused_value(self, context: ScreenContext) -> Optional[str]:
        element = context.focused
        if element is None or element.is_password:
            return None
        return element.value

    # -- 执行 -------------------------------------------------------------

    def _perform(self, action: Action, context: ScreenContext) -> PerformResult:
        if action.kind is ActionKind.TYPE_TEXT:
            return self._type_text(action)
        if action.kind is ActionKind.PRESS_KEY:
            return self._press_key(action.keys)
        if action.kind is ActionKind.CLICK:
            return self._click(action)
        if action.kind is ActionKind.SUBMIT:
            return self._press_key("Return", submit=True)
        raise ExecutionError("unsupported action", code=E_UNSUPPORTED_ACTION)

    def _run(self, argv: List[str], *, stdin: Optional[str] = None, timeout_s: float = 8.0):
        result = self.runner.run(argv, timeout_s=timeout_s, stdin=stdin)
        if result.timed_out:
            raise ExecutionError("command timed out: " + " ".join(argv), code=E_EXEC_FAILED)
        if not result.ok:
            detail = (result.stderr or result.stdout or "").strip().splitlines()
            raise ExecutionError(
                ("%s failed (%d): %s" % (" ".join(argv), result.code, detail[-1] if detail else "")),
                code=E_EXEC_FAILED,
            )
        return result

    def _type_text(self, action: Action) -> PerformResult:
        text = self._sanitize_text(action.text)
        notes: List[str] = []
        if action.text_mode is TextMode.PASTE:
            if missing_binaries(["xclip"]):
                notes.append("paste-fallback-type")
            else:
                return self._paste_text(text, notes)
        self._run(["xdotool", "type", "--clearmodifiers", "--delay", "12", "--", text])
        return PerformResult(performed=True, notes=tuple(notes))

    def _paste_text(self, text: str, notes: List[str]) -> PerformResult:
        previous = self.runner.run(
            ["xclip", "-o", "-selection", "clipboard"], timeout_s=3.0
        )
        had_previous = previous.ok
        self._run(["xclip", "-i", "-selection", "clipboard"], stdin=text)
        try:
            self._run(["xdotool", "key", "--clearmodifiers", "ctrl+v"])
        finally:
            if had_previous:
                restored = self.runner.run(
                    ["xclip", "-i", "-selection", "clipboard"], timeout_s=3.0, stdin=previous.stdout
                )
                if restored.ok:
                    notes.append("clipboard-restored")
                else:
                    notes.append("clipboard-restore-failed")
                    self._clear_clipboard(notes)
            else:
                # 读不到原剪贴板时不能把敏感文本留在系统剪贴板里。
                self._clear_clipboard(notes)
        return PerformResult(performed=True, notes=tuple(notes))

    def _clear_clipboard(self, notes: List[str]) -> None:
        cleared = self.runner.run(
            ["xclip", "-i", "-selection", "clipboard"], timeout_s=3.0, stdin=""
        )
        notes.append("clipboard-cleared" if cleared.ok else "clipboard-clear-failed")

    def _press_key(self, keys: str, *, submit: bool = False) -> PerformResult:
        if not _KEYS_RE.match(keys or ""):
            raise ExecutionError("illegal key combination: %r" % keys, code=E_EXEC_FAILED)
        self._run(["xdotool", "key", "--clearmodifiers", keys.strip()])
        return PerformResult(
            performed=True,
            verification=Verification.NOT_APPLICABLE if not submit else Verification.UNAVAILABLE,
            notes=("submit-key" if submit else "hotkey",),
        )

    def _click(self, action: Action) -> PerformResult:
        target = action.target
        point = action.point
        if point is not None:
            center = point
        elif target is not None and target.rect is not None:
            center = target.rect.center
        else:
            raise ExecutionError("click requires a target rect or point", code=E_EXEC_FAILED)
        # 不用 --sync：指针已在目标点时 xdotool 会一直等待"停止移动"事件而超时
        self._run(["xdotool", "mousemove", str(center.x), str(center.y)])
        self._run(["xdotool", "click", "1"])
        return PerformResult(
            performed=True,
            verification=Verification.UNAVAILABLE,
            notes=("pointer-moved", "click-at:%d,%d" % (center.x, center.y)),
        )


def _now_ms() -> int:
    import time

    return int(time.time() * 1000)
