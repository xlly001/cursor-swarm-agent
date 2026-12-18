"""Linux AT-SPI 读取器（可选依赖，缺失时显式降级）。

只用一组最小方法面（getRoleName / name / getState / queryComponent / queryText /
getChildAtIndex），既能在真实 pyatspi 上工作，也能在单测里用假实现验证
"密码框脱敏、子树裁剪、可见文本采集"这些逻辑。

缺失 pyatspi 或没有可用的 a11y 总线时，``probe()`` 返回不可用原因，
上层据此把能力标成 unsupported/degraded，而不是假装拿到了焦点与子树。
"""

from __future__ import annotations

import hashlib
import os
from dataclasses import dataclass
from typing import Any, List, Optional, Tuple

from ..contracts import Point, Rect, UiElement

TEXT_ROLES = ("entry", "text", "paragraph", "label", "static", "heading", "link")
PASSWORD_HINTS = ("password", "passwd")


@dataclass
class AtspiSnapshot:
    app: str
    window_title: str
    window_rect: Optional[Rect]
    focused: Optional[UiElement]
    under_cursor: Optional[UiElement]
    root: Optional[UiElement]
    visible_texts: Tuple[str, ...]
    truncated: bool


def element_id(role: str, name: str, rect: Optional[Rect]) -> str:
    payload = f"{role}|{name}|{rect.x if rect else -1}|{rect.y if rect else -1}|{rect.width if rect else 0}|{rect.height if rect else 0}"
    return "ax-" + hashlib.sha1(payload.encode("utf-8")).hexdigest()[:10]


class AtspiReader:
    def __init__(self, pyatspi_module: Any = None, *, max_text_len: int = 500) -> None:
        self._module = pyatspi_module
        self._module_loaded = pyatspi_module is not None
        self.max_text_len = max_text_len
        self.last_error = ""

    # -- 探测 -------------------------------------------------------------

    def module(self) -> Any:
        if self._module is not None:
            return self._module
        if self._module_loaded:
            return None
        self._module_loaded = True
        try:
            import pyatspi  # type: ignore[import-not-found]
        except Exception as exc:  # noqa: BLE001 - 缺库/缺 GI 都按不可用处理
            self.last_error = f"pyatspi import failed: {exc}"
            return None
        self._module = pyatspi
        return pyatspi

    def probe(self) -> Tuple[bool, str]:
        if self.module() is None:
            return False, self.last_error or "pyatspi not installed"
        if not os.environ.get("DBUS_SESSION_BUS_ADDRESS") and not os.path.isdir(
            "/run/user/%d/at-spi" % os.getuid()
        ):
            return False, "no accessible bus session (DBUS_SESSION_BUS_ADDRESS unset)"
        return True, ""

    # -- 采集 -------------------------------------------------------------

    def snapshot(
        self,
        cursor: Optional[Point],
        *,
        max_nodes: int = 400,
        max_depth: int = 6,
    ) -> Optional[AtspiSnapshot]:
        mod = self.module()
        if mod is None:
            return None
        try:
            desktop = mod.Registry.getDesktop(0)
        except Exception as exc:  # noqa: BLE001
            self.last_error = f"getDesktop failed: {exc}"
            return None

        app = self._active_application(desktop, mod)
        if app is None:
            self.last_error = "no active application"
            return None
        frame = self._active_frame(app, mod)
        if frame is None:
            self.last_error = "no active frame"
            return None

        state = {"nodes": 0, "truncated": False, "focused": None, "texts": []}
        root = self._convert(frame, mod, 0, max_nodes, max_depth, state, None)
        focused = state["focused"]
        if focused is None:
            focus = self._find_focused(frame, mod, max_depth)
            if focus is not None:
                focused = self._convert(focus, mod, 0, max_nodes, max_depth, {}, None)
        if focused is not None and root is not None:
            # 焦点元素不一定在裁剪后的子树里：保证它能被 find() 命中
            existing = root.find(focused.element_id)
            if existing is None:
                root = UiElement(
                    element_id=root.element_id,
                    role=root.role,
                    name=root.name,
                    value=root.value,
                    rect=root.rect,
                    enabled=root.enabled,
                    is_password=root.is_password,
                    depth=root.depth,
                    children=root.children + (focused,),
                )

        title = self._name(frame) or self._name(app)
        extents = self._extents(frame, mod)
        under_cursor = self._at_point(desktop, cursor, mod, max_nodes, max_depth) if cursor else None

        return AtspiSnapshot(
            app=self._name(app) or "unknown",
            window_title=title,
            window_rect=extents,
            focused=focused,
            under_cursor=under_cursor,
            root=root,
            visible_texts=tuple(state["texts"][:60]),
            truncated=bool(state["truncated"]),
        )

    # -- 内部 -------------------------------------------------------------

    def _active_application(self, desktop: Any, mod: Any) -> Any:
        active = None
        first = None
        for index in range(self._child_count(desktop)):
            try:
                child = desktop.getChildAtIndex(index)
            except Exception:  # noqa: BLE001
                continue
            if child is None:
                continue
            if first is None:
                first = child
            if self._has_state(child, mod, "STATE_ACTIVE"):
                active = child
                break
        return active or first

    def _active_frame(self, app: Any, mod: Any) -> Any:
        candidates = []
        for index in range(self._child_count(app)):
            try:
                child = app.getChildAtIndex(index)
            except Exception:  # noqa: BLE001
                continue
            if child is None:
                continue
            role = self._role(child)
            if role in ("frame", "dialog", "window", "alert"):
                candidates.append(child)
                if self._has_state(child, mod, "STATE_ACTIVE"):
                    return child
        if candidates:
            return candidates[0]
        return app if self._child_count(app) else None

    def _find_focused(self, node: Any, mod: Any, depth: int) -> Any:
        if depth < 0:
            return None
        if self._has_state(node, mod, "STATE_FOCUSED"):
            return node
        for index in range(self._child_count(node)):
            try:
                child = node.getChildAtIndex(index)
            except Exception:  # noqa: BLE001
                continue
            found = self._find_focused(child, mod, depth - 1)
            if found is not None:
                return found
        return None

    def _at_point(
        self, desktop: Any, cursor: Point, mod: Any, max_nodes: int, max_depth: int
    ) -> Optional[UiElement]:
        try:
            component = desktop.queryComponent()
            target = component.getAccessibleAtPoint(cursor.x, cursor.y, mod.DESKTOP_COORDS)
        except Exception:  # noqa: BLE001
            return None
        if target is None:
            return None
        return self._convert(target, mod, 0, max_nodes, max_depth, {}, None)

    def _convert(
        self,
        node: Any,
        mod: Any,
        depth: int,
        max_nodes: int,
        max_depth: int,
        state: dict,
        _parent: Optional[UiElement],
    ) -> Optional[UiElement]:
        if node is None:
            return None
        if state.get("nodes", 0) >= max_nodes:
            state["truncated"] = True
            return None
        state["nodes"] = state.get("nodes", 0) + 1

        role = self._role(node)
        name = self._name(node)
        rect = self._extents(node, mod)
        password = self._is_password(node, role)
        value = ""
        if not password and role in TEXT_ROLES:
            value = self._text(node)[: self.max_text_len]

        children: Tuple[UiElement, ...] = ()
        if depth < max_depth and self._child_count(node) > 0:
            collected: List[UiElement] = []
            for index in range(self._child_count(node)):
                try:
                    child = node.getChildAtIndex(index)
                except Exception:  # noqa: BLE001
                    continue
                converted = self._convert(child, mod, depth + 1, max_nodes, max_depth, state, None)
                if converted is not None:
                    collected.append(converted)
            children = tuple(collected)

        focused_state = self._has_state(node, mod, "STATE_FOCUSED")
        enabled = True
        if getattr(mod, "STATE_SENSITIVE", None) is not None:
            enabled = self._has_state(node, mod, "STATE_SENSITIVE")
        element = UiElement(
            element_id=element_id(role, name, rect),
            role=role,
            name=name,
            value=value,
            rect=rect,
            enabled=enabled,
            is_password=password,
            depth=depth,
            children=children,
        )
        if focused_state and state.get("focused") is None:
            state["focused"] = element

        texts = state.get("texts")
        if texts is not None:
            if name and role in ("push button", "label", "menu item", "link", "check box", "radio button"):
                texts.append(name[: self.max_text_len])
            elif value:
                texts.append(value[: self.max_text_len])
        return element

    # -- 小工具 -----------------------------------------------------------

    @staticmethod
    def _child_count(node: Any) -> int:
        try:
            return int(node.childCount)
        except Exception:  # noqa: BLE001
            return 0

    @staticmethod
    def _role(node: Any) -> str:
        try:
            return str(node.getRoleName() or "")
        except Exception:  # noqa: BLE001
            return ""

    @staticmethod
    def _name(node: Any) -> str:
        try:
            return str(node.name or "")
        except Exception:  # noqa: BLE001
            return ""

    @staticmethod
    def _text(node: Any) -> str:
        try:
            return str(node.queryText().getText(0, -1) or "")
        except Exception:  # noqa: BLE001
            return ""

    @staticmethod
    def _extents(node: Any, mod: Any) -> Optional[Rect]:
        try:
            coords = getattr(mod, "DESKTOP_COORDS", 0)
            x, y, width, height = node.queryComponent().getExtents(coords)
            if width <= 0 or height <= 0:
                return None
            return Rect(int(x), int(y), int(width), int(height))
        except Exception:  # noqa: BLE001
            return None

    @staticmethod
    def _has_state(node: Any, mod: Any, state_name: str) -> bool:
        value = getattr(mod, state_name, None)
        if value is None:
            return False
        try:
            return bool(node.getState().contains(value))
        except Exception:  # noqa: BLE001
            return False

    @staticmethod
    def _is_password(node: Any, role: str) -> bool:
        if any(hint in role.lower() for hint in PASSWORD_HINTS):
            return True
        try:
            return bool(node.queryText().getAttributes().get("text-model", "") == "password")
        except Exception:  # noqa: BLE001
            return False
