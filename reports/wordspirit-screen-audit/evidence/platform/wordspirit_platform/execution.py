"""ActionExecutor 的公共骨架：预览 -> 复核 -> 执行 -> 校验。

平台后端只需要实现三件事：
- ``_perform(action, context)``：真正产生副作用；
- ``_read_focused_value(context)``：能读到控件值时返回字符串，读不到返回 ``None``；
- ``probe()``：真实探测。

其余（风险判定、预览令牌、上下文一致性、确认绑定、状态映射）都在这里统一，
避免三个平台各写一套、各漏一处闸门。
"""

from __future__ import annotations

import time
from dataclasses import dataclass
from typing import List, Optional, Tuple

from . import messages
from .contracts import (
    Action,
    ActionKind,
    ActionPreview,
    ActionResult,
    ActionStatus,
    Approval,
    ApprovalChannel,
    CaptureOptions,
    ScreenContext,
    ScreenContextProvider,
    Target,
    TextMode,
    Verification,
    make_preview_id,
    target_matches,
)
from .errors import (
    E_ABORTED,
    E_APPROVAL_REQUIRED,
    E_APPROVAL_STALE,
    E_EXEC_FAILED,
    E_PREVIEW_EXPIRED,
    E_TARGET_CHANGED,
    ExecutionError,
    UnsupportedError,
)
from .policy import ActionPolicy


@dataclass
class PerformResult:
    """后端执行结果。``verification`` 由后端在能自证时填写。"""

    performed: bool
    verification: Verification = Verification.UNAVAILABLE
    before: str = ""
    after: str = ""
    error_code: str = ""
    detail: str = ""
    notes: Tuple[str, ...] = ()


def now_ms() -> int:
    return int(time.time() * 1000)


class BaseActionExecutor:
    platform = ""
    backend = ""
    #: 后端发送回车键的方式；None 表示该后端不支持提交
    supports_submit = True

    def __init__(
        self,
        provider: ScreenContextProvider,
        policy: Optional[ActionPolicy] = None,
        *,
        locale: str = "",
    ) -> None:
        self.provider = provider
        self.policy = policy or ActionPolicy()
        self.locale = locale
        self._aborted = False
        self._sequence = 0

    # -- 子类实现 ---------------------------------------------------------

    def probe(self):  # type: ignore[override]
        raise NotImplementedError

    def _perform(self, action: Action, context: ScreenContext) -> PerformResult:
        raise NotImplementedError

    def _read_focused_value(self, context: ScreenContext) -> Optional[str]:
        return None

    def _verify_after(
        self,
        action: Action,
        before: str,
        after_context: ScreenContext,
        perform: PerformResult,
    ) -> Tuple[Verification, str, Tuple[str, ...]]:
        """默认校验：只有能读到值时才做内容比对，否则显式标 unavailable。"""
        if perform.verification is not Verification.UNAVAILABLE:
            return perform.verification, perform.after, ()
        if action.kind not in (ActionKind.TYPE_TEXT, ActionKind.SUBMIT):
            if action.kind is ActionKind.PRESS_KEY:
                return Verification.NOT_APPLICABLE, perform.after, ()
            return Verification.UNAVAILABLE, perform.after, ()
        after = self._read_focused_value(after_context)
        if after is None:
            return Verification.UNAVAILABLE, "", ("verify.no_value_access",)
        if action.kind is ActionKind.TYPE_TEXT:
            expected = (before or "") + self._sanitize_text(action.text)
            if after == expected or after.endswith(self._sanitize_text(action.text)):
                return Verification.VERIFIED, after, ()
            # 某些控件会归一化空白，放宽到"包含"
            if self._sanitize_text(action.text) in after:
                return Verification.VERIFIED, after, ("verify.normalized",)
            return Verification.MISMATCH, after, ()
        # SUBMIT：控件被清空或内容变化视为已提交
        if after.strip() == "" or after != before:
            return Verification.VERIFIED, after, ()
        return Verification.MISMATCH, after, ()

    # -- 公共流程 ---------------------------------------------------------

    def preview(self, action: Action, context: ScreenContext) -> ActionPreview:
        now = now_ms()
        action = self._normalize_action(action, context)
        decision = self.policy.evaluate(action, context, now_ms=now)

        warnings: List[str] = []
        if action.kind is ActionKind.SUBMIT:
            warnings.append("preview.warning.submit")
        if action.target is not None and action.target.is_password:
            warnings.append("preview.warning.password")
        if action.kind in (ActionKind.TYPE_TEXT, ActionKind.SUBMIT) and not self._can_read_values():
            warnings.append("preview.warning.no_post_verify")

        lines = self._render_lines(action, context, decision)
        return ActionPreview(
            preview_id=make_preview_id(),
            action=action,
            decision=decision,
            context_fingerprint=context.fingerprint(),
            created_at=now,
            expires_at=now + self.policy.config.preview_ttl_ms,
            expected_effect=messages.t(
                "preview.expected." + action.kind.value, self.locale
            ),
            warnings=tuple(warnings),
            lines=tuple(lines),
        )

    def execute(
        self, preview: ActionPreview, approval: Optional[Approval] = None
    ) -> ActionResult:
        started = now_ms()
        action = preview.action

        def refuse(code: str, detail: str = "") -> ActionResult:
            return ActionResult(
                action=action,
                status=ActionStatus.REFUSED,
                verification=Verification.NOT_APPLICABLE,
                started_at=started,
                ended_at=now_ms(),
                preview_id=preview.preview_id,
                error_code=code,
                error_detail=detail,
                performed=False,
            )

        if self._aborted:
            return refuse(E_ABORTED, "executor aborted")

        if preview.decision.verdict.value == "deny":
            reason = preview.decision.reasons[0] if preview.decision.reasons else "policy.denied"
            return refuse(reason)

        if started > preview.expires_at:
            return refuse(E_PREVIEW_EXPIRED)

        approval_error = self._check_approval(preview, approval, started)
        if approval_error:
            return refuse(approval_error)

        try:
            context = self.provider.capture(CaptureOptions(include_values=True))
        except UnsupportedError as exc:
            return ActionResult(
                action=action,
                status=ActionStatus.UNSUPPORTED,
                verification=Verification.UNAVAILABLE,
                started_at=started,
                ended_at=now_ms(),
                preview_id=preview.preview_id,
                error_code=exc.code,
                error_detail=exc.detail,
                performed=False,
            )
        except Exception as exc:  # noqa: BLE001 - 采集失败必须转成结构化结果
            return refuse(E_EXEC_FAILED, f"capture failed: {exc}")

        if context.fingerprint() != preview.context_fingerprint:
            return refuse(E_TARGET_CHANGED, "context changed since preview")

        if action.target is not None:
            ok, code = target_matches(action.target, context)
            if not ok:
                return refuse(code)

        before = ""
        if action.kind in (ActionKind.TYPE_TEXT, ActionKind.SUBMIT):
            before = self._read_focused_value(context) or ""

        try:
            perform = self._perform(action, context)
        except UnsupportedError as exc:
            return ActionResult(
                action=action,
                status=ActionStatus.UNSUPPORTED,
                verification=Verification.UNAVAILABLE,
                started_at=started,
                ended_at=now_ms(),
                preview_id=preview.preview_id,
                error_code=exc.code,
                error_detail=exc.detail,
                performed=False,
            )
        except ExecutionError as exc:
            return ActionResult(
                action=action,
                status=ActionStatus.FAILED,
                verification=Verification.UNAVAILABLE,
                started_at=started,
                ended_at=now_ms(),
                preview_id=preview.preview_id,
                error_code=exc.code,
                error_detail=exc.detail,
                performed=False,
            )
        except Exception as exc:  # noqa: BLE001
            return ActionResult(
                action=action,
                status=ActionStatus.FAILED,
                verification=Verification.UNAVAILABLE,
                started_at=started,
                ended_at=now_ms(),
                preview_id=preview.preview_id,
                error_code=E_EXEC_FAILED,
                error_detail=str(exc),
                performed=False,
            )

        if not perform.performed:
            return ActionResult(
                action=action,
                status=ActionStatus.FAILED,
                verification=Verification.UNAVAILABLE,
                started_at=started,
                ended_at=now_ms(),
                preview_id=preview.preview_id,
                error_code=perform.error_code or E_EXEC_FAILED,
                error_detail=perform.detail,
                performed=False,
                notes=perform.notes,
            )

        # 执行后复核：窗口/焦点是否还在原处
        notes = list(perform.notes)
        try:
            after_context = self.provider.capture(CaptureOptions(include_values=True))
            verification, after, verify_notes = self._verify_after(
                action, before, after_context, perform
            )
            notes.extend(verify_notes)
            if after_context.fingerprint() != preview.context_fingerprint:
                notes.append("verify.context_changed")
        except Exception:  # noqa: BLE001 - 校验失败不否认已执行
            verification, after = Verification.UNAVAILABLE, ""
            notes.append("verify.capture_failed")

        if verification is Verification.VERIFIED:
            status = ActionStatus.SUCCEEDED
        elif verification is Verification.NOT_APPLICABLE:
            status = ActionStatus.SUCCEEDED
            notes.append("verify.no_state_to_check")
        else:
            status = ActionStatus.EXECUTED_UNVERIFIED

        return ActionResult(
            action=action,
            status=status,
            verification=verification,
            started_at=started,
            ended_at=now_ms(),
            preview_id=preview.preview_id,
            observed_before=before,
            observed_after=after,
            error_code=perform.error_code if verification is Verification.MISMATCH else "",
            error_detail="",
            performed=True,
            notes=tuple(notes),
        )

    def abort(self) -> None:
        self._aborted = True

    def clear_abort(self) -> None:
        """开启新一轮：清除叫停闩锁。

        叫停会让已创建的预览永久失效（由上层按 epoch 判定）；本方法只允许新的
        采集/预览重新进入可执行状态，不会让旧预览复活。
        """
        self._aborted = False

    # -- 内部 -------------------------------------------------------------

    def _can_read_values(self) -> bool:
        return False

    def _normalize_action(self, action: Action, context: ScreenContext) -> Action:
        """补齐默认目标与提交文本；不改变动作语义。"""
        target = action.target
        if target is None and action.kind in (ActionKind.TYPE_TEXT, ActionKind.SUBMIT):
            target = context.focused_target()
        if target is None and action.kind is ActionKind.CLICK and action.point is not None:
            # 坐标点击在预览时冻结命中的控件：执行前仍按同一控件比对，避免同窗口内
            # 布局变化后点到另一个控件。
            element = context.element_at(action.point)
            if element is not None:
                target = Target.from_element(element, context.app, context.window_title)
        submit_text = action.submit_text
        if action.kind is ActionKind.SUBMIT and not submit_text:
            element = context.focused
            submit_text = element.value if element is not None and not element.is_password else ""
        if target is action.target and submit_text == action.submit_text:
            return action
        return Action(
            kind=action.kind,
            target=target,
            text=action.text,
            keys=action.keys,
            point=action.point,
            text_mode=action.text_mode,
            submit_text=submit_text,
            note=action.note,
        )

    def _check_approval(
        self, preview: ActionPreview, approval: Optional[Approval], now: int
    ) -> str:
        verdict = preview.decision.verdict
        if verdict.value == "allow":
            return ""
        if verdict.value not in ("require_confirm", "require_strong_confirm"):
            return ""
        if approval is None:
            return E_APPROVAL_REQUIRED
        if approval.action_digest != preview.action.digest():
            return E_APPROVAL_STALE
        if now - approval.at > self.policy.config.approval_ttl_ms:
            return E_APPROVAL_STALE
        if verdict.value == "require_strong_confirm" and approval.channel not in (
            ApprovalChannel.BUTTON,
            ApprovalChannel.VOICE,
        ):
            return E_APPROVAL_STALE
        return ""

    def _render_lines(self, action: Action, context: ScreenContext, decision) -> List[str]:
        target_name = (
            action.target.display()
            if action.target is not None
            else messages.t("preview.target.current_focus", self.locale)
        )
        if action.kind is ActionKind.TYPE_TEXT:
            first = messages.t(
                "preview.type_text", self.locale, target=target_name, chars=len(action.text)
            )
        elif action.kind is ActionKind.PRESS_KEY:
            first = messages.t("preview.press_key", self.locale, keys=action.keys)
        elif action.kind is ActionKind.CLICK:
            if action.target is None and action.point is not None:
                first = messages.t(
                    "preview.click_point", self.locale, x=action.point.x, y=action.point.y
                )
            else:
                first = messages.t("preview.click", self.locale, target=target_name)
        else:
            first = messages.t("preview.submit", self.locale, target=target_name)

        lines = [first]
        if action.target is not None:
            lines.append(
                messages.t(
                    "preview.target",
                    self.locale,
                    app=context.app,
                    window=context.window_title,
                    element=target_name,
                )
            )
        lines.append(
            messages.t(
                "preview.risk_line",
                self.locale,
                risk=messages.t("risk." + decision.risk.value, self.locale),
                verdict=messages.t("verdict." + decision.verdict.value, self.locale),
            )
        )
        for reason in decision.reasons:
            lines.append(messages.t(reason, self.locale, **decision.params))
        return lines

    @staticmethod
    def _sanitize_text(text: str) -> str:
        # 平台层统一把制表符压成空格：Tab 会移动焦点，容易造成误操作
        return text.replace("\t", " ")


def execute_action(
    executor,
    action: Action,
    context: ScreenContext,
    approval: Optional[Approval] = None,
) -> ActionResult:
    """便捷入口：预览后立即执行（仍受预览过期与确认校验约束）。"""
    preview = executor.preview(action, context)
    return executor.execute(preview, approval)
