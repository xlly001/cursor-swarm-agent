"""屏幕上下文与动作执行的统一契约。

两个接口：
- ``ScreenContextProvider``：只读取，产出可审计的 ``ScreenContext``；
- ``ActionExecutor``：预览 -> 校验 -> 执行 -> 校验，任何一步不满足都不产生副作用。

设计约束（与 target.md §5.4/§5.5、modules.md §4.5/§4.8 对齐）：
1. 能力缺失抛 ``UnsupportedError``，不返回空对象冒充成功；
2. 密码框的 ``value`` 在序列化前强制置空，连内存里的副本也不外带；
3. 动作必须带风险级别与目标；执行前必须 preview，执行后必须 verify；
4. 默认不按回车：``type_text`` 不含提交语义，``submit`` 是独立动作且默认需强确认。
"""

from __future__ import annotations

import hashlib
import json
import time
import uuid
from dataclasses import dataclass, field
from enum import Enum
from typing import Any, Dict, List, Optional, Protocol, Sequence, Tuple, runtime_checkable

from . import messages
from .errors import E_TARGET_CHANGED, E_TARGET_UNKNOWN


# ---------------------------------------------------------------------------
# 枚举
# ---------------------------------------------------------------------------


class RiskLevel(str, Enum):
    READ = "read"
    LOW = "low"
    MEDIUM = "medium"
    HIGH = "high"

    @property
    def order(self) -> int:
        return {"read": 0, "low": 1, "medium": 2, "high": 3}[self.value]


class Verdict(str, Enum):
    ALLOW = "allow"
    REQUIRE_CONFIRM = "require_confirm"
    REQUIRE_STRONG_CONFIRM = "require_strong_confirm"
    DENY = "deny"


class ActionKind(str, Enum):
    TYPE_TEXT = "type_text"
    PRESS_KEY = "press_key"
    CLICK = "click"
    SUBMIT = "submit"


class ActionStatus(str, Enum):
    SUCCEEDED = "succeeded"
    EXECUTED_UNVERIFIED = "executed_unverified"
    REFUSED = "refused"
    FAILED = "failed"
    UNSUPPORTED = "unsupported"


class Verification(str, Enum):
    VERIFIED = "verified"
    MISMATCH = "mismatch"
    UNAVAILABLE = "unavailable"
    NOT_APPLICABLE = "not_applicable"


class TextMode(str, Enum):
    PASTE = "paste"
    TYPE = "type"


class ApprovalChannel(str, Enum):
    BUTTON = "button"
    VOICE = "voice"
    HOTKEY = "hotkey"


# ---------------------------------------------------------------------------
# 基础结构
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Point:
    x: int
    y: int

    def to_dict(self) -> Dict[str, int]:
        return {"x": self.x, "y": self.y}


@dataclass(frozen=True)
class Rect:
    x: int
    y: int
    width: int
    height: int

    @property
    def area(self) -> int:
        return max(0, self.width) * max(0, self.height)

    @property
    def center(self) -> Point:
        return Point(self.x + self.width // 2, self.y + self.height // 2)

    def near(self, other: "Rect", tolerance: int = 4) -> bool:
        return (
            abs(self.x - other.x) <= tolerance
            and abs(self.y - other.y) <= tolerance
            and abs(self.width - other.width) <= tolerance
            and abs(self.height - other.height) <= tolerance
        )

    def to_dict(self) -> Dict[str, int]:
        return {"x": self.x, "y": self.y, "width": self.width, "height": self.height}


@dataclass(frozen=True)
class UiElement:
    """一个可定位的控件。

    ``element_id`` 只需在单次快照内稳定（X11 用序号、Windows 用 RuntimeId、
    mock 用固定名）；跨快照比较由 ``matches_target`` 用 (id, role, name, rect) 完成。
    """

    element_id: str
    role: str
    name: str
    value: str = ""
    rect: Optional[Rect] = None
    enabled: bool = True
    is_password: bool = False
    description: str = ""
    depth: int = 0
    children: Tuple["UiElement", ...] = ()

    def to_dict(self, *, include_value: bool = True) -> Dict[str, Any]:
        data: Dict[str, Any] = {
            "id": self.element_id,
            "role": self.role,
            "name": self.name,
            "enabled": self.enabled,
            "isPassword": self.is_password,
        }
        if self.rect is not None:
            data["rect"] = self.rect.to_dict()
        if self.description:
            data["description"] = self.description
        if include_value and not self.is_password:
            data["value"] = self.value
        if self.children:
            data["children"] = [c.to_dict(include_value=include_value) for c in self.children]
        return data

    def walk(self) -> List["UiElement"]:
        out = [self]
        for child in self.children:
            out.extend(child.walk())
        return out

    def find(self, element_id: str) -> Optional["UiElement"]:
        for node in self.walk():
            if node.element_id == element_id:
                return node
        return None


@dataclass(frozen=True)
class Target:
    """动作目标的冻结副本；预览与执行都以它为准。"""

    element_id: str
    role: str
    name: str
    app: str
    window_title: str
    rect: Optional[Rect] = None
    is_password: bool = False
    enabled: bool = True

    @classmethod
    def from_element(cls, element: UiElement, app: str, window_title: str) -> "Target":
        return cls(
            element_id=element.element_id,
            role=element.role,
            name=element.name,
            app=app,
            window_title=window_title,
            rect=element.rect,
            is_password=element.is_password,
            enabled=element.enabled,
        )

    def display(self) -> str:
        return self.name or self.role or self.element_id

    def digest(self) -> str:
        return _digest(
            {
                "id": self.element_id,
                "role": self.role,
                "name": self.name,
                "app": self.app,
                "window": self.window_title,
                "rect": self.rect.to_dict() if self.rect else None,
                "password": self.is_password,
            }
        )

    def matches(self, element: UiElement, app: str, window_title: str, *, tolerance: int = 4) -> bool:
        if app != self.app or window_title != self.window_title:
            return False
        if element.is_password != self.is_password:
            return False
        if self.rect is None or element.rect is None:
            return element.element_id == self.element_id and element.role == self.role
        return (
            element.role == self.role
            and element.name == self.name
            and self.rect.near(element.rect, tolerance)
        )


@dataclass(frozen=True)
class CaptureOptions:
    include_subtree: bool = True
    include_values: bool = True
    max_nodes: int = 400
    max_depth: int = 6


@dataclass
class ScreenContext:
    platform: str
    app: str
    window_title: str
    captured_at: int
    backend: str = ""
    focused: Optional[UiElement] = None
    under_cursor: Optional[UiElement] = None
    cursor: Optional[Point] = None
    root: Optional[UiElement] = None
    visible_texts: Tuple[str, ...] = ()
    truncated: bool = False
    degraded: Tuple[str, ...] = ()
    window_rect: Optional[Rect] = None
    ok: bool = True
    error_code: str = ""
    error_detail: str = ""

    def all_elements(self) -> List[UiElement]:
        return self.root.walk() if self.root is not None else []

    def find(self, element_id: str) -> Optional[UiElement]:
        if self.focused is not None and self.focused.element_id == element_id:
            return self.focused
        if self.under_cursor is not None and self.under_cursor.element_id == element_id:
            return self.under_cursor
        return self.root.find(element_id) if self.root is not None else None

    def element_at(self, point: Optional[Point]) -> Optional[UiElement]:
        """返回包含该坐标的最小控件；坐标命中空白返回 ``None``。

        坐标点击必须先经这里命中一个可定位控件，避免“看起来点了”的盲点注入。
        """
        if point is None:
            return None
        best: Optional[UiElement] = None
        for element in self.all_elements():
            rect = element.rect
            if rect is None or rect.area <= 0:
                continue
            if element.role in ("window", "application", "frame", "desktop"):
                # 容器本身不是可点击目标；点在空白处必须按盲点拒绝。
                continue
            if rect.x <= point.x < rect.x + rect.width and rect.y <= point.y < rect.y + rect.height:
                if best is None or rect.area < (best.rect.area if best.rect else rect.area + 1):
                    best = element
        return best

    def focused_target(self) -> Optional[Target]:
        if self.focused is None:
            return None
        return Target.from_element(self.focused, self.app, self.window_title)

    def fingerprint(self) -> str:
        """上下文指纹：应用 + 窗口 + 焦点 + 窗口矩形。

        执行前后各取一次；不一致说明用户切走了窗口或界面变了，必须拒绝执行。
        """
        focused = None
        if self.focused is not None:
            focused = {
                "id": self.focused.element_id,
                "role": self.focused.role,
                "name": self.focused.name,
                "rect": self.focused.rect.to_dict() if self.focused.rect else None,
            }
        return _digest(
            {
                "app": self.app,
                "window": self.window_title,
                "focused": focused,
                "window_rect": self.window_rect.to_dict() if self.window_rect else None,
            }
        )

    def age_ms(self, now_ms: Optional[int] = None) -> int:
        now = _now_ms() if now_ms is None else now_ms
        return max(0, now - self.captured_at)

    def to_dict(self, *, compat: bool = False) -> Dict[str, Any]:
        """``compat=True`` 时同时输出上游 mcp-server 的字段名。"""
        data: Dict[str, Any] = {
            "platform": self.platform,
            "backend": self.backend,
            "ok": self.ok,
            "capturedAt": self.captured_at,
            "app": self.app,
            "windowTitle": self.window_title,
            "focusedElement": self.focused.to_dict() if self.focused else None,
            "elementUnderCursor": self.under_cursor.to_dict() if self.under_cursor else None,
            "visibleTexts": list(self.visible_texts),
            "truncated": self.truncated,
            "degraded": list(self.degraded),
        }
        if self.cursor is not None:
            data["cursor"] = self.cursor.to_dict()
        if self.window_rect is not None:
            data["windowRect"] = self.window_rect.to_dict()
        if self.root is not None:
            data["tree"] = self.root.to_dict(include_value=True)
        if not self.ok:
            data["error"] = self.error_code
            data["detail"] = self.error_detail
        if compat:
            data.setdefault("windowTitle", self.window_title)
        return data


@dataclass
class ProviderStatus:
    platform: str
    backend: str
    available: bool
    degraded: Tuple[str, ...] = ()
    details: Dict[str, Any] = field(default_factory=dict)

    @property
    def level(self) -> str:
        if not self.available:
            return "unsupported"
        return "degraded" if self.degraded else "ready"

    def to_dict(self) -> Dict[str, Any]:
        return {
            "platform": self.platform,
            "backend": self.backend,
            "available": self.available,
            "level": self.level,
            "degraded": list(self.degraded),
            "details": dict(self.details),
        }


# ---------------------------------------------------------------------------
# 动作
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Action:
    kind: ActionKind
    target: Optional[Target] = None
    text: str = ""
    keys: str = ""
    point: Optional[Point] = None
    text_mode: TextMode = TextMode.PASTE
    submit_text: str = ""
    note: str = ""

    def digest(self) -> str:
        return _digest(
            {
                "kind": self.kind.value,
                "target": self.target.digest() if self.target else None,
                "text": self.text,
                "keys": self.keys,
                "point": self.point.to_dict() if self.point else None,
                "mode": self.text_mode.value,
                "submit_text": self.submit_text,
            }
        )

    @classmethod
    def type_text(
        cls,
        text: str,
        target: Optional[Target] = None,
        *,
        mode: TextMode = TextMode.PASTE,
        note: str = "",
    ) -> "Action":
        return cls(kind=ActionKind.TYPE_TEXT, target=target, text=text, text_mode=mode, note=note)

    @classmethod
    def press_key(cls, keys: str, target: Optional[Target] = None, *, note: str = "") -> "Action":
        return cls(kind=ActionKind.PRESS_KEY, target=target, keys=keys, note=note)

    @classmethod
    def click(
        cls,
        target: Optional[Target] = None,
        *,
        point: Optional[Point] = None,
        note: str = "",
    ) -> "Action":
        return cls(kind=ActionKind.CLICK, target=target, point=point, note=note)

    @classmethod
    def submit(
        cls,
        target: Optional[Target] = None,
        *,
        text: str = "",
        note: str = "",
    ) -> "Action":
        return cls(kind=ActionKind.SUBMIT, target=target, submit_text=text, note=note)


@dataclass(frozen=True)
class PolicyDecision:
    risk: RiskLevel
    verdict: Verdict
    rule_id: str
    reasons: Tuple[str, ...] = ()
    params: Dict[str, Any] = field(default_factory=dict)

    @property
    def allowed(self) -> bool:
        return self.verdict is not Verdict.DENY

    def to_dict(self) -> Dict[str, Any]:
        return {
            "risk": self.risk.value,
            "verdict": self.verdict.value,
            "ruleId": self.rule_id,
            "reasons": list(self.reasons),
        }


@dataclass(frozen=True)
class Approval:
    """人工确认证据。``action_digest`` 绑定到具体动作，防止批准 A 执行 B。"""

    channel: ApprovalChannel
    at: int
    evidence_id: str
    action_digest: str = ""

    def to_dict(self) -> Dict[str, Any]:
        return {
            "channel": self.channel.value,
            "at": self.at,
            "evidenceId": self.evidence_id,
            "actionDigest": self.action_digest,
        }


@dataclass
class ActionPreview:
    preview_id: str
    action: Action
    decision: PolicyDecision
    context_fingerprint: str
    created_at: int
    expires_at: int
    expected_effect: str = ""
    warnings: Tuple[str, ...] = ()
    lines: Tuple[str, ...] = ()

    @property
    def executable(self) -> bool:
        return self.decision.verdict is not Verdict.DENY

    def to_dict(self) -> Dict[str, Any]:
        return {
            "previewId": self.preview_id,
            "action": self.action.kind.value,
            "target": self.action.target.display() if self.action.target else None,
            "risk": self.decision.risk.value,
            "verdict": self.decision.verdict.value,
            "ruleId": self.decision.rule_id,
            "reasons": list(self.decision.reasons),
            "warnings": list(self.warnings),
            "lines": list(self.lines),
            "expectedEffect": self.expected_effect,
            "expiresAt": self.expires_at,
            "executable": self.executable,
            "actionDigest": self.action.digest(),
        }


@dataclass
class ActionResult:
    action: Action
    status: ActionStatus
    verification: Verification
    started_at: int
    ended_at: int
    preview_id: str = ""
    observed_before: str = ""
    observed_after: str = ""
    error_code: str = ""
    error_detail: str = ""
    performed: bool = False
    notes: Tuple[str, ...] = ()

    def to_dict(self) -> Dict[str, Any]:
        return {
            "action": self.action.kind.value,
            "status": self.status.value,
            "verification": self.verification.value,
            "performed": self.performed,
            "startedAt": self.started_at,
            "endedAt": self.ended_at,
            "durationMs": self.ended_at - self.started_at,
            "previewId": self.preview_id,
            "observed": {"before": self.observed_before, "after": self.observed_after},
            "error": self.error_code or None,
            "detail": self.error_detail,
            "notes": list(self.notes),
        }


# ---------------------------------------------------------------------------
# 接口
# ---------------------------------------------------------------------------


@runtime_checkable
class ScreenContextProvider(Protocol):
    platform: str
    backend: str

    def probe(self) -> ProviderStatus:
        """真实探测：可执行文件/系统权限/可选依赖。"""

    def capture(self, options: Optional[CaptureOptions] = None) -> ScreenContext:
        """读取当前上下文；不支持必须抛 ``UnsupportedError``。"""


@runtime_checkable
class ActionExecutor(Protocol):
    platform: str
    backend: str

    def probe(self) -> ProviderStatus:
        ...

    def preview(self, action: Action, context: ScreenContext) -> ActionPreview:
        """只读校验与副作用为空的预览；拒绝时 ``decision.verdict == deny``。"""

    def execute(self, preview: ActionPreview, approval: Optional[Approval] = None) -> ActionResult:
        """执行并校验；预览过期/上下文变化/缺少确认时一律不产生副作用。"""

    def abort(self) -> None:
        """尽力中止当前动作；调用后未开始的动作不得再启动。"""


# ---------------------------------------------------------------------------
# 辅助函数
# ---------------------------------------------------------------------------


def make_preview_id() -> str:
    return "pv_" + uuid.uuid4().hex[:16]


def _now_ms() -> int:
    return int(time.time() * 1000)


def _digest(payload: Dict[str, Any]) -> str:
    canonical = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:32]


def risk_label(risk: RiskLevel, locale: str = "") -> str:
    return messages.t("risk." + risk.value, locale)


def target_matches(target: Target, context: ScreenContext, *, tolerance: int = 4) -> Tuple[bool, str]:
    """在当前上下文里校验目标。

    返回 ``(ok, error_code)``；错误码用于审计，不返回文案。
    """
    element = context.find(target.element_id)
    if element is None:
        # id 可能因后端重新编号而变化：按 (role, name, rect) 再找一次，避免误报
        for candidate in context.all_elements():
            if candidate.role == target.role and candidate.name == target.name and target.rect and candidate.rect:
                if target.rect.near(candidate.rect, tolerance):
                    element = candidate
                    break
    if element is None:
        return False, E_TARGET_UNKNOWN
    if not target.matches(element, context.app, context.window_title, tolerance=tolerance):
        return False, E_TARGET_CHANGED
    return True, ""


def context_unsupported(context: ScreenContext, locale: str = "") -> Dict[str, Any]:
    """把 ``ok:false`` 的上下文转成 API 载荷，便于 MCP 层直接返回。"""
    return {
        "platform": context.platform,
        "ok": False,
        "app": "",
        "windowTitle": "",
        "error": context.error_code or "UNSUPPORTED_PLATFORM",
        "detail": context.error_detail,
        "message": messages.t("error.unsupported_platform", locale),
    }
