"""平台层 JSON-RPC sidecar：把 ``ScreenContextProvider`` / ``ActionExecutor`` 暴露给 Node 桥接。

协议：stdin 一行一个 JSON-RPC 2.0 请求，stdout 一行一个响应；日志只走 stderr，
保证 stdout 是纯报文。方法：

- ``bridge.status``：模式、能力等级、降级原因（真实 / mock 回退 / 显式 mock）；
- ``screen.context``：读取屏幕上下文，返回兼容字段 + 上下文指纹；
- ``action.preview``：只读预览，返回风险、结论、指纹、动作摘要与确认要求；
- ``action.execute``：执行预览，必须带确认票据对应的 ``approval``，执行前重新采集并比对指纹；
- ``action.abort``：叫停，作废全部未执行预览，后续执行一律 ``ABORTED``；
- ``platform.debug``：仅 mock 后端可用的测试观测/夹具，返回值只含摘要，不泄漏密码明文。

设计约束沿用平台层：能力缺失返回 ``ok:false``（不抛假成功）、密码框不写、提交默认强确认、
目标漂移与短文本提交零副作用。确认票据本身由 Node 侧签发与校验，本进程只接受
``Approval``（渠道 + 证据号 + 动作摘要），不信任任何未经摘要绑定的调用。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import time
import traceback
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Tuple

from . import __version__, messages
from .contracts import (
    Action,
    ActionKind,
    ActionPreview,
    Approval,
    ApprovalChannel,
    CaptureOptions,
    Point,
    PolicyDecision,
    RiskLevel,
    ScreenContext,
    Target,
    TextMode,
    Verdict,
)
from .errors import PlatformError, UnsupportedError
from .platforms.detect import platform_family, session_type
from .platforms.linux_x11 import LinuxX11Provider
from .policy import ActionPolicy, PolicyConfig
from .registry import Backend, create_backend

platform_env = messages.platform_env

# 历史线协议标识：Node 侧与既有会话仍使用该值，改名不改变协议字段或方法名。
BRIDGE_NAME = "skydive-platform-bridge"
BRIDGE_VERSION = __version__
MAX_PREVIEWS = 64
MAX_TEXT_CHARS = 20000

_ACTIONS = {kind.value for kind in ActionKind}
_TEXT_MODES = {mode.value for mode in TextMode}
_CHANNELS = {channel.value for channel in ApprovalChannel}


class BridgeError(Exception):
    """带稳定错误码的协议层异常；``data.code`` 供上层 i18n / 审计。"""

    def __init__(self, code: str, detail: str = "", *, rpc_code: int = -32602) -> None:
        super().__init__(detail or code)
        self.code = code
        self.detail = detail
        self.rpc_code = rpc_code


# ---------------------------------------------------------------------------
# 模式选择：真实 / mock 回退 / 显式 mock
# ---------------------------------------------------------------------------


@dataclass
class ModeInfo:
    mode: str
    requested: str
    level: str
    real_injection: bool
    evidence: str
    reasons: Tuple[str, ...] = ()
    reason_keys: Tuple[str, ...] = ()
    message_key: str = ""
    session_type: str = "unknown"

    @property
    def unsupported(self) -> bool:
        return self.level == "unsupported"

    @property
    def degraded(self) -> bool:
        return self.level in ("degraded", "unsupported")

    @property
    def injection_verified(self) -> bool:
        """真实注入能力是否已实测；不代表单次动作执行已校验成功。"""
        return self.evidence == "measured" and self.real_injection

    def reason_messages(self, locale: str = "") -> Tuple[str, ...]:
        return tuple(
            messages.t(key, locale, reason=reason)
            for key, reason in zip(self.reason_keys, self.reasons)
        )

    def to_dict(self, locale: str = "") -> Dict[str, Any]:
        rendered_reason = "；".join(self.reason_messages(locale)) or ",".join(self.reasons)
        return {
            "mode": self.mode,
            "requestedMode": self.requested,
            "level": self.level,
            "realInjection": self.real_injection,
            "unsupported": self.unsupported,
            "degraded": self.degraded,
            "evidence": self.evidence,
            "injectionVerified": self.evidence == "measured" and self.real_injection,
            "sessionType": self.session_type,
            "reasons": list(self.reasons),
            "reasonKeys": list(self.reason_keys),
            "messageKey": self.message_key,
            "message": messages.t(self.message_key, locale, reason=rendered_reason)
            if self.message_key
            else "",
        }


def _mock_backend(locale: str, env: Dict[str, str], policy: Optional[ActionPolicy] = None) -> Backend:
    return create_backend("mock", locale=locale, env=env, policy=policy)


def _env_flag(value: str) -> bool:
    return str(value or "").strip().lower() in ("1", "true", "yes", "on")


def _env_int(env: Dict[str, str], key: str, default: int) -> int:
    try:
        value = int(env.get(key, ""))
    except (TypeError, ValueError):
        return default
    return value if value > 0 else default


def _env_prefix(env: Dict[str, str], suffix: str, default: str = "") -> str:
    """WORDSPIRIT_* 优先，SKYDIVE_* 回退；与 Node 侧 envValue 同口径。"""
    new_name = f"WORDSPIRIT_{suffix}"
    old_name = f"SKYDIVE_{suffix}"
    if env.get(new_name) not in (None, ""):
        return env[new_name]
    if env.get(old_name) not in (None, ""):
        return env[old_name]
    return default


def policy_from_env(env: Dict[str, str]) -> ActionPolicy:
    """从环境变量构造提交白名单/预览 TTL 策略。

    默认不开启提交；即使开启，也必须在 ``WORDSPIRIT_SUBMIT_ALLOWLIST``
    （兼容 ``SKYDIVE_SUBMIT_ALLOWLIST``）中列出具体应用。
    """
    allowlist = tuple(
        item.strip()
        for item in str(_env_prefix(env, "SUBMIT_ALLOWLIST")).split(",")
        if item.strip()
    )
    config = PolicyConfig(
        allow_submit=_env_flag(_env_prefix(env, "ALLOW_SUBMIT")),
        submit_allowed_apps=allowlist,
        preview_ttl_ms=_env_int(
            env,
            "WORDSPIRIT_PREVIEW_TTL_MS" if env.get("WORDSPIRIT_PREVIEW_TTL_MS") else "SKYDIVE_PREVIEW_TTL_MS",
            15000,
        ),
        approval_ttl_ms=_env_int(
            env,
            "WORDSPIRIT_APPROVAL_TTL_MS" if env.get("WORDSPIRIT_APPROVAL_TTL_MS") else "SKYDIVE_APPROVAL_TTL_MS",
            30000,
        ),
    )
    return ActionPolicy(config)


def _fallback_info(
    requested: str,
    reasons: Tuple[str, ...],
    reason_keys: Tuple[str, ...],
    session: str,
    *,
    level: str = "unsupported",
    message_key: str = "bridge.mode.mock_fallback",
) -> ModeInfo:
    return ModeInfo(
        mode="mock-fallback",
        requested=requested,
        level=level,
        real_injection=False,
        evidence="mock",
        reasons=reasons,
        reason_keys=reason_keys,
        message_key=message_key,
        session_type=session,
    )


def select_backend(
    mode: str = "auto",
    *,
    env: Optional[Dict[str, str]] = None,
    locale: str = "",
    policy: Optional[ActionPolicy] = None,
) -> Tuple[Backend, ModeInfo]:
    """按模式与真实探测选择后端；不把 fallback 伪装成真实注入。"""
    values = dict(os.environ if env is None else env)
    active_policy = policy or policy_from_env(values)
    requested = (mode or "auto").strip().lower()
    if requested not in ("auto", "real", "mock"):
        raise BridgeError("INVALID_MODE", "mode 必须是 auto / real / mock")
    family = platform_family(values)
    session = session_type(values)

    if requested == "mock":
        info = ModeInfo(
            mode="mock",
            requested=requested,
            level="mock",
            real_injection=False,
            evidence="mock",
            reasons=("mock-explicit",),
            reason_keys=("bridge.reason.mock_explicit",),
            message_key="bridge.mode.mock",
            session_type=session,
        )
        return _mock_backend(locale, values, active_policy), info

    if family == "linux":
        # Wayland 下 xdotool 无法注入原生窗口：无论 auto 还是显式 real，都按要求走 mock，
        # 只用 requestedMode 保留调用方意图，不把 mock 结果说成真实注入。
        if session == "wayland":
            info = _fallback_info(
                requested,
                ("wayland-unsupported",),
                ("bridge.reason.wayland_unsupported",),
                session,
            )
            return _mock_backend(locale, values, active_policy), info

        probe = LinuxX11Provider(env=values).probe()
        if requested == "auto" and not probe.available:
            reasons = probe.degraded or ("backend-unavailable",)
            keys = tuple(_reason_key(reason) for reason in reasons)
            info = _fallback_info(requested, tuple(reasons), keys, session)
            return _mock_backend(locale, values, active_policy), info

        backend = create_backend("linux", locale=locale, env=values, policy=active_policy)
        level = backend.status.level
        info = ModeInfo(
            mode="real",
            requested=requested,
            level=level,
            real_injection=backend.status.available,
            evidence="measured" if backend.status.available else "code-level",
            reasons=tuple(backend.status.degraded),
            reason_keys=tuple(_reason_key(reason) for reason in backend.status.degraded),
            message_key="bridge.mode.real"
            if backend.status.available
            else "bridge.mode.real_unavailable",
            session_type=session,
        )
        return backend, info

    if family in ("windows", "macos"):
        # 代码级实现：本环境无法验证，如实标 code-level，不写"已实测"。
        backend = create_backend(family, locale=locale, env=values, policy=active_policy)
        info = ModeInfo(
            mode="native",
            requested=requested,
            level=backend.status.level,
            real_injection=backend.status.available,
            evidence="code-level",
            reasons=tuple(backend.status.degraded),
            reason_keys=tuple(_reason_key(reason) for reason in backend.status.degraded),
            message_key="bridge.mode.native_code_level",
            session_type=session,
        )
        return backend, info

    backend = create_backend(family, locale=locale, env=values, policy=active_policy)
    info = ModeInfo(
        mode="unsupported",
        requested=requested,
        level="unsupported",
        real_injection=False,
        evidence="code-level",
        reasons=("unsupported-platform",),
        reason_keys=("bridge.reason.unsupported_platform",),
        message_key="bridge.mode.unsupported",
        session_type=session,
    )
    return backend, info


def _reason_key(reason: str) -> str:
    if reason == "no-display":
        return "bridge.reason.no_display"
    if reason == "wayland-unsupported":
        return "bridge.reason.wayland_unsupported"
    if reason.startswith("missing:"):
        return "bridge.reason.missing_binary"
    if reason == "atspi-unavailable":
        return "bridge.reason.atspi_unavailable"
    if reason == "backend-unavailable":
        return "bridge.reason.backend_unavailable"
    return "bridge.reason.other"


# ---------------------------------------------------------------------------
# 运行时
# ---------------------------------------------------------------------------


@dataclass
class StoredPreview:
    preview: ActionPreview
    fingerprint: str
    epoch: int
    created_at: int
    session_id: str = ""


@dataclass
class PlatformRuntime:
    requested_mode: str = "auto"
    env: Optional[Dict[str, str]] = None
    locale: str = ""
    backend: Optional[Backend] = None
    mode_info: Optional[ModeInfo] = None
    previews: Dict[str, StoredPreview] = field(default_factory=dict)
    #: 进程内累计叫停次数，仅用于状态展示；真正的失效判定按会话 epoch。
    epoch: int = 0
    #: 无 sessionId 的运维级叫停使用独立 epoch，避免误伤具名会话。
    global_epoch: int = 0
    session_epochs: Dict[str, int] = field(default_factory=dict)
    aborted_sessions: Dict[str, int] = field(default_factory=dict)

    def __post_init__(self) -> None:
        self.locale = self.locale or platform_env("LOCALE", "")
        if self.backend is None:
            values = dict(os.environ if self.env is None else self.env)
            self.backend, self.mode_info = select_backend(
                self.requested_mode,
                env=values,
                locale=self.locale,
                policy=policy_from_env(values),
            )
        elif self.mode_info is None:
            self.mode_info = ModeInfo(
                mode="mock" if self.backend.family == "mock" else self.backend.family,
                requested=self.requested_mode,
                level=self.backend.status.level,
                real_injection=self.backend.status.available,
                evidence="mock" if self.backend.family == "mock" else "code-level",
                message_key="bridge.mode.mock",
                session_type="unknown",
            )
        assert self.mode_info is not None

    # -- 状态 -------------------------------------------------------------

    def status(self) -> Dict[str, Any]:
        assert self.mode_info is not None
        provider = self.backend.status
        payload: Dict[str, Any] = {
            "name": BRIDGE_NAME,
            "version": BRIDGE_VERSION,
            "platform": self.backend.family,
            "backend": getattr(self.backend.provider, "backend", "none"),
            "provider": provider.to_dict(),
            "previews": len(self.previews),
            "epoch": self.epoch,
            "globalEpoch": self.global_epoch,
            "sessionEpochs": dict(self.session_epochs),
            "abortedSessions": sorted(self.aborted_sessions),
            "python": sys.version.split()[0],
        }
        payload.update(self.mode_info.to_dict(self.locale))
        return payload

    # -- screen.context ---------------------------------------------------

    def context(self, params: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        params = params or {}
        session = self._session_id(params)
        options = self._capture_options(params.get("options"))
        if params.get("resetAbort", True):
            # 只清除本会话的叫停闩锁，其他会话的 pending 预览与执行不受影响。
            was_aborted = self._aborted(session)
            self._clear_abort(session)
            if session and was_aborted:
                # 新周期使用新 epoch；旧预览保存的是旧值，即使残留也无法复活。
                self.epoch += 1
                self.session_epochs[session] = self.epoch
        try:
            context = self.backend.provider.capture(options)
        except UnsupportedError as exc:
            return self._unsupported(exc.code, exc.detail)
        except PlatformError as exc:
            return self._unsupported(exc.code, exc.detail)
        except Exception as exc:  # noqa: BLE001 - 采集失败必须结构化返回
            return self._unsupported("CAPTURE_FAILED", str(exc))

        payload = {
            "ok": True,
            "fingerprint": context.fingerprint(),
            "context": context.to_dict(compat=True),
            "status": self.status(),
            "degraded": list(context.degraded),
        }
        if self.mode_info is not None and self.mode_info.mode == "mock-fallback":
            payload["mockFallback"] = True
            payload["warningKey"] = "bridge.warning.mock_fallback"
            payload["warning"] = messages.t(
                "bridge.warning.mock_fallback",
                self.locale,
                reason="；".join(self.mode_info.reason_messages(self.locale))
                or ",".join(self.mode_info.reasons),
            )
        return payload

    def _unsupported(self, code: str, detail: str = "") -> Dict[str, Any]:
        return {
            "ok": False,
            "error": code,
            "detail": detail,
            "fingerprint": "",
            "context": None,
            "status": self.status(),
            "messageKey": "error.unsupported_platform",
            "message": messages.t("error.unsupported_platform", self.locale),
        }

    # -- action.preview ---------------------------------------------------

    def preview(self, params: Optional[Dict[str, Any]]) -> Dict[str, Any]:
        params = params or {}
        session = self._session_id(params)
        action_data = params.get("action")
        if not isinstance(action_data, dict):
            raise BridgeError("INVALID_ACTION", "action 必须是对象")
        kind = action_data.get("kind")
        if kind not in _ACTIONS:
            raise BridgeError("INVALID_ACTION", "不支持的动作类型：%r" % (kind,))

        if self._aborted(session):
            # 叫停后必须重新读取上下文开启新一轮，避免叫停期间的预览在之后的
            # screen.context 清除闩锁时"复活"。
            return {
                "ok": False,
                "error": "ABORTED",
                "detail": "平台已叫停，请重新读取上下文后再提案",
                "executable": False,
                "status": self.status(),
                "confirmation": {"required": False, "level": "none", "ticketId": None},
            }

        try:
            context = self.backend.provider.capture(CaptureOptions(include_values=True))
        except UnsupportedError as exc:
            return {
                "ok": False,
                "error": exc.code,
                "detail": exc.detail,
                "executable": False,
                "status": self.status(),
                "confirmation": {"required": False, "level": "none", "ticketId": None},
            }
        except Exception as exc:  # noqa: BLE001
            return {
                "ok": False,
                "error": "CAPTURE_FAILED",
                "detail": str(exc),
                "executable": False,
                "status": self.status(),
                "confirmation": {"required": False, "level": "none", "ticketId": None},
            }

        action = self._build_action(action_data, context)
        preview = self.backend.executor.preview(action, context)

        supplied = params.get("contextFingerprint")
        if action.kind is ActionKind.CLICK and (not isinstance(supplied, str) or not supplied):
            # 点击必须显式携带上下文指纹；仅靠预览时自动采集无法证明调用方看的就是同一屏。
            preview.decision = PolicyDecision(
                risk=RiskLevel.HIGH,
                verdict=Verdict.DENY,
                rule_id="POL-021",
                reasons=("policy.click_requires_fingerprint",),
            )
            preview.warnings = tuple(preview.warnings) + ("preview.fingerprint_required",)
        elif isinstance(supplied, str) and supplied and supplied != context.fingerprint():
            preview.decision = PolicyDecision(
                risk=RiskLevel.HIGH,
                verdict=Verdict.DENY,
                rule_id="POL-020",
                reasons=("policy.target_changed",),
            )
            preview.warnings = tuple(preview.warnings) + ("preview.context_changed",)

        self._store_preview(preview, context.fingerprint(), session)
        verdict = preview.decision.verdict.value
        strong = verdict == "require_strong_confirm"
        needs_confirm = verdict in ("require_confirm", "require_strong_confirm")
        return {
            "ok": True,
            "previewId": preview.preview_id,
            "action": preview.action.kind.value,
            "actionDigest": preview.action.digest(),
            "risk": preview.decision.risk.value,
            "verdict": verdict,
            "ruleId": preview.decision.rule_id,
            "reasons": list(preview.decision.reasons),
            "warnings": list(preview.warnings),
            "lines": list(preview.lines),
            "expectedEffect": preview.expected_effect,
            "target": preview.action.target.display() if preview.action.target else None,
            "fingerprint": context.fingerprint(),
            "fingerprintRequired": action.kind is ActionKind.CLICK,
            "expiresAt": preview.expires_at,
            "executable": preview.executable,
            "confirmation": {
                "required": needs_confirm,
                "level": "strong" if strong else ("normal" if needs_confirm else "none"),
                "ticketId": None,
                "noteKey": "confirmation.ticket_after_approval",
            },
            "status": self.status(),
        }

    def _store_preview(self, preview: ActionPreview, fingerprint: str, session_id: str) -> None:
        now = _now_ms()
        for preview_id in [
            key for key, item in self.previews.items() if item.preview.expires_at < now
        ]:
            self.previews.pop(preview_id, None)
        while len(self.previews) >= MAX_PREVIEWS:
            self.previews.pop(next(iter(self.previews)))
        self.previews[preview.preview_id] = StoredPreview(
            preview=preview,
            fingerprint=fingerprint,
            epoch=self._session_epoch(session_id),
            created_at=now,
            session_id=session_id,
        )

    # -- action.execute ---------------------------------------------------

    def execute(self, params: Optional[Dict[str, Any]]) -> Dict[str, Any]:
        params = params or {}
        session = self._session_id(params)
        preview_id = params.get("previewId")
        if not isinstance(preview_id, str) or not preview_id:
            raise BridgeError("INVALID_PARAMS", "previewId 必填")
        stored = self.previews.get(preview_id)
        if stored is None:
            return self._refused(preview_id, "PREVIEW_NOT_FOUND", "预览不存在、已执行或已过期")
        if stored.session_id and session and stored.session_id != session:
            # Node 门面已做归属校验；这里是 sidecar 的第二道防线。
            raise BridgeError(
                "CROSS_SESSION_DENIED",
                "预览不属于当前会话",
                rpc_code=-32009,
            )
        effective_session = session or stored.session_id
        if stored.epoch != self._session_epoch(effective_session) or self._aborted(effective_session):
            if stored.session_id == effective_session or not session:
                self.previews.pop(preview_id, None)
            return self._refused(preview_id, "ABORTED", "预览已被本会话叫停作废")

        approval = self._parse_approval(params.get("approval"), stored.preview)
        result = self.backend.executor.execute(stored.preview, approval)
        self.previews.pop(preview_id, None)
        payload = result.to_dict()
        payload.update(
            {
                "ok": result.status.value in ("succeeded", "executed_unverified"),
                "previewId": preview_id,
                "fingerprint": stored.fingerprint,
                "mode": self.mode_info.mode if self.mode_info else "",
                # 不能叫 status：ActionResult.status 是 succeeded/refused/... 稳定枚举
                "platformStatus": self.status(),
            }
        )
        return payload

    def _parse_approval(
        self, payload: Optional[Dict[str, Any]], preview: ActionPreview
    ) -> Optional[Approval]:
        if payload is None:
            return None
        if not isinstance(payload, dict):
            raise BridgeError("INVALID_APPROVAL", "approval 必须是对象")
        channel = payload.get("channel")
        if channel not in _CHANNELS:
            raise BridgeError("INVALID_APPROVAL", "approval.channel 非法")
        evidence_id = payload.get("evidenceId")
        if not isinstance(evidence_id, str) or not evidence_id:
            raise BridgeError("INVALID_APPROVAL", "approval.evidenceId 必填")
        try:
            at = int(payload.get("at"))
        except (TypeError, ValueError):
            raise BridgeError("INVALID_APPROVAL", "approval.at 必须是毫秒时间戳")
        digest = payload.get("actionDigest")
        if not isinstance(digest, str) or not digest:
            # 缺摘要时用当前预览动作补齐会让"批准 A 执行 B"失去绑定意义，直接拒绝。
            raise BridgeError("INVALID_APPROVAL", "approval.actionDigest 必填")
        return Approval(
            channel=ApprovalChannel(channel),
            at=at,
            evidence_id=evidence_id,
            action_digest=digest,
        )

    def _refused(self, preview_id: str, code: str, detail: str = "") -> Dict[str, Any]:
        return {
            "ok": False,
            "action": "",
            "status": "refused",
            "verification": "not_applicable",
            "performed": False,
            "previewId": preview_id,
            "error": code,
            "detail": detail,
            "notes": [],
        }

    # -- action.abort -----------------------------------------------------

    def abort(self, params: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        params = params or {}
        session = self._session_id(params)
        reason = str(params.get("reason") or "action_abort")
        if not session:
            # 无 sessionId 的旧调用保持“全部叫停”的运维语义；Node 的会话入口始终带 id。
            self.epoch += 1
            self.global_epoch = self.epoch
            self.aborted_sessions[""] = self.global_epoch
            self.backend.executor.abort()
            cleared = len(self.previews)
            self.previews.clear()
            return {
                "ok": True,
                "aborted": True,
                "idempotent": False,
                "sessionId": None,
                "epoch": self.global_epoch,
                "clearedPreviews": cleared,
                "reason": reason,
            }

        already_aborted = session in self.aborted_sessions
        if not already_aborted:
            self.epoch += 1
            epoch = self.epoch
            self.session_epochs[session] = epoch
            self.aborted_sessions[session] = epoch
        epoch = self.aborted_sessions[session]
        cleared = 0
        for preview_id, stored in list(self.previews.items()):
            if stored.session_id != session:
                continue
            # 即使重复 abort 也清理本会话残留预览，保证幂等的最终状态一致；
            # clearedPreviews 只在首次叫停时计数，重复调用返回 0 且 idempotent=true。
            cleared += 1
            self.previews.pop(preview_id, None)
        if already_aborted:
            cleared = 0
        return {
            "ok": True,
            "aborted": True,
            "idempotent": already_aborted,
            "sessionId": session,
            "epoch": epoch,
            "clearedPreviews": cleared,
            "reason": reason,
        }

    # -- platform.debug（仅 mock） ----------------------------------------

    def debug(self, params: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        params = params or {}
        if getattr(self.backend, "family", "") != "mock":
            raise BridgeError("MOCK_ONLY", "platform.debug 只在 mock 后端可用")
        provider = self.backend.provider
        screen = getattr(provider, "screen", None)
        if screen is None:
            raise BridgeError("MOCK_ONLY", "当前后端没有可观测的 mock 屏幕")

        op = params.get("op") or "state"
        if op == "fixture":
            self._apply_fixture(screen, params)
        elif op != "state":
            raise BridgeError("INVALID_PARAMS", "op 必须是 state 或 fixture")
        return self._debug_state(screen)

    def _apply_fixture(self, screen, params: Dict[str, Any]) -> None:
        if isinstance(params.get("setActive"), str):
            screen.set_active(params["setActive"])
        if isinstance(params.get("setFocus"), str):
            screen.set_focus(params["setFocus"])
        value_spec = params.get("setValue")
        if isinstance(value_spec, dict):
            element_id = value_spec.get("elementId")
            window = screen.window
            element = window.find(str(element_id)) if element_id else None
            if element is None:
                raise BridgeError("TARGET_UNKNOWN", "找不到 mock 控件：%r" % (element_id,))
            if element.is_password:
                raise BridgeError("PASSWORD_TARGET", "测试夹具不允许改写密码框")
            element.value = str(value_spec.get("value") or "")
        cursor = params.get("cursor")
        if isinstance(cursor, dict):
            from .contracts import Point

            screen.cursor = Point(int(cursor.get("x", 0)), int(cursor.get("y", 0)))

    @staticmethod
    def _debug_state(screen) -> Dict[str, Any]:
        window = screen.window
        values: Dict[str, Any] = {}
        for element in window.flat():
            if element.is_password:
                values[element.element_id] = {
                    "password": True,
                    "digest": _digest(element.value),
                }
            else:
                values[element.element_id] = {"value": element.value}
        history = [
            {
                "kind": item.get("kind"),
                "target": item.get("target"),
                "chars": item.get("chars", 0),
            }
            for item in screen.history[-40:]
        ]
        return {
            "ok": True,
            "activeApp": screen.active_app,
            "windowTitle": window.title,
            "focusedId": window.focused_id,
            "values": values,
            "history": history,
            "historyCount": len(screen.history),
            "lastSubmitted": {
                "chars": len(screen.last_submitted),
                "digest": _digest(screen.last_submitted),
            },
        }

    # -- 内部 -------------------------------------------------------------

    def _session_id(self, params: Dict[str, Any]) -> str:
        raw = params.get("sessionId")
        if raw is None:
            return ""
        if not isinstance(raw, str):
            raise BridgeError("INVALID_PARAMS", "sessionId 必须是字符串")
        return raw

    def _session_epoch(self, session_id: str) -> int:
        if not session_id:
            return self.global_epoch
        return self.session_epochs.get(session_id, 0)

    def _aborted(self, session_id: str = "") -> bool:
        global_aborted = "" in self.aborted_sessions or bool(
            getattr(self.backend.executor, "_aborted", False)
        )
        if not session_id:
            return global_aborted
        return global_aborted or session_id in self.aborted_sessions

    def _clear_abort(self, session_id: str = "") -> None:
        if not session_id:
            self.aborted_sessions.pop("", None)
            clear = getattr(self.backend.executor, "clear_abort", None)
            if callable(clear):
                clear()
            return
        self.aborted_sessions.pop(session_id, None)

    @staticmethod
    def _capture_options(raw: Any) -> CaptureOptions:
        if not isinstance(raw, dict):
            return CaptureOptions()
        values: Dict[str, Any] = {}
        for key in ("include_subtree", "include_values"):
            camel = _camel(key)
            if isinstance(raw.get(camel), bool):
                values[key] = raw[camel]
        for key in ("max_nodes", "max_depth"):
            camel = _camel(key)
            value = raw.get(camel)
            if isinstance(value, int) and value > 0:
                values[key] = min(value, 5000 if key == "max_nodes" else 64)
        return CaptureOptions(**values)

    def _build_action(self, data: Dict[str, Any], context: ScreenContext) -> Action:
        kind = ActionKind(data["kind"])
        target = self._resolve_target(data.get("targetId"), context)
        text = data.get("text") or ""
        if not isinstance(text, str):
            raise BridgeError("INVALID_ACTION", "text 必须是字符串")
        if len(text) > MAX_TEXT_CHARS:
            raise BridgeError("INVALID_ACTION", "text 过长")

        if kind is ActionKind.TYPE_TEXT:
            mode = data.get("textMode") or TextMode.PASTE.value
            if mode not in _TEXT_MODES:
                raise BridgeError("INVALID_ACTION", "textMode 必须是 paste 或 type")
            return Action.type_text(text, target, mode=TextMode(mode))
        if kind is ActionKind.PRESS_KEY:
            keys = data.get("keys") or ""
            if not isinstance(keys, str) or not keys.strip():
                raise BridgeError("INVALID_ACTION", "keys 必填")
            return Action.press_key(keys, target)
        if kind is ActionKind.CLICK:
            point = self._parse_point(data.get("point"))
            if target is None and point is not None:
                element = context.element_at(point)
                if element is not None:
                    target = Target.from_element(element, context.app, context.window_title)
            return Action.click(target, point=point)
        submit_text = data.get("submitText") or ""
        if not isinstance(submit_text, str):
            raise BridgeError("INVALID_ACTION", "submitText 必须是字符串")
        return Action.submit(target, text=submit_text)

    @staticmethod
    def _parse_point(raw: Any) -> Optional[Point]:
        if raw is None:
            return None
        if not isinstance(raw, dict):
            raise BridgeError("INVALID_ACTION", "point 必须是 {x,y} 对象")
        x, y = raw.get("x"), raw.get("y")
        if isinstance(x, bool) or isinstance(y, bool) or not isinstance(x, int) or not isinstance(y, int):
            raise BridgeError("INVALID_ACTION", "point.x / point.y 必须是整数")
        return Point(x, y)

    @staticmethod
    def _resolve_target(target_id: Any, context: ScreenContext) -> Optional[Target]:
        if target_id is None or target_id == "":
            return None
        if not isinstance(target_id, str):
            raise BridgeError("INVALID_ACTION", "targetId 必须是字符串")
        element = context.find(target_id)
        if element is not None:
            return Target.from_element(element, context.app, context.window_title)
        # 找不到也保留一个冻结占位目标：策略层会以 TARGET_UNKNOWN 拒绝，零副作用。
        return Target(
            element_id=target_id,
            role="",
            name="",
            app=context.app,
            window_title=context.window_title,
            rect=None,
        )


def _camel(name: str) -> str:
    head, *rest = name.split("_")
    return head + "".join(part[:1].upper() + part[1:] for part in rest)


def _now_ms() -> int:
    return int(time.time() * 1000)


def _digest(value: str) -> str:
    return hashlib.sha256((value or "").encode("utf-8")).hexdigest()[:16]


# ---------------------------------------------------------------------------
# JSON-RPC 行协议
# ---------------------------------------------------------------------------


def dispatch(runtime: PlatformRuntime, method: str, params: Dict[str, Any]) -> Any:
    if method == "bridge.status":
        return runtime.status()
    if method == "screen.context":
        return runtime.context(params)
    if method == "action.preview":
        return runtime.preview(params)
    if method == "action.execute":
        return runtime.execute(params)
    if method == "action.abort":
        return runtime.abort(params)
    if method == "platform.debug":
        return runtime.debug(params)
    raise BridgeError("METHOD_NOT_FOUND", "不支持的方法：%s" % method, rpc_code=-32601)


def _error(message_id: Any, code: int, message: str, data: Any = None) -> Dict[str, Any]:
    error: Dict[str, Any] = {"code": code, "message": message}
    if data is not None:
        error["data"] = data
    return {"jsonrpc": "2.0", "id": message_id, "error": error}


def handle_message(runtime: PlatformRuntime, payload: Any) -> Optional[Dict[str, Any]]:
    if not isinstance(payload, dict):
        return _error(None, -32600, "请求必须是 JSON 对象")
    message_id = payload.get("id")
    if payload.get("jsonrpc") not in (None, "2.0"):
        return _error(message_id, -32600, 'jsonrpc 必须是 "2.0"')
    method = payload.get("method")
    if not isinstance(method, str) or not method:
        return _error(message_id, -32600, "method 必须是非空字符串")
    params = payload.get("params") or {}
    if not isinstance(params, dict):
        return _error(message_id, -32602, "params 必须是对象")
    is_notification = "id" not in payload
    try:
        result = dispatch(runtime, method, params)
    except BridgeError as exc:
        if is_notification:
            return None
        return _error(message_id, exc.rpc_code, exc.code, {"code": exc.code, "detail": exc.detail})
    except Exception as exc:  # noqa: BLE001 - 不让异常打穿 stdio
        traceback.print_exc(file=sys.stderr)
        if is_notification:
            return None
        return _error(message_id, -32603, "internal_error", {"detail": str(exc)})
    if is_notification:
        return None
    return {"jsonrpc": "2.0", "id": message_id, "result": result}


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        prog="wordspirit_platform.bridge",
        description="WordSpirit 言灵平台层 JSON-RPC sidecar",
    )
    parser.add_argument("--mode", default=platform_env("MODE", "auto"))
    parser.add_argument("--locale", default=platform_env("LOCALE", ""))
    args = parser.parse_args(argv)

    try:
        runtime = PlatformRuntime(requested_mode=args.mode, locale=args.locale)
    except BridgeError as exc:
        sys.stderr.write(json.dumps({"code": exc.code, "detail": exc.detail}, ensure_ascii=False) + "\n")
        return 2

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            payload = json.loads(line)
        except json.JSONDecodeError as exc:
            response = _error(None, -32700, "JSON 解析失败", {"detail": str(exc)})
        else:
            response = handle_message(runtime, payload)
        if response is None:
            continue
        sys.stdout.write(json.dumps(response, ensure_ascii=False, default=str) + "\n")
        sys.stdout.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main())
