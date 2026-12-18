"""HTTP API：路由表与各接口处理函数。"""

from __future__ import annotations

from typing import Any

from . import (
    PROTOCOL_SERVICE_NAME,
    __version__,
    actions,
    audit,
    lifecycle,
    model_gateway,
    policy,
    sessions,
)
from .transport import ANY_ROLE, Context, Response, Route
from .util import (
    ApiError,
    decode_cursor,
    field_enum,
    field_int,
    field_str,
    iso_from_ms,
    now_ms,
    parse_limit,
    parse_offset,
    parse_time_ms,
    query_value,
)

ADMIN_ONLY = frozenset({"admin"})


def _session(ctx: Context) -> dict[str, Any]:
    session = sessions.get_session(ctx.conn, ctx.params["session_id"])
    sessions.assert_access(session, ctx.auth)
    return session


def _ok(body: Any, status: int = 200) -> Response:
    return Response(status=status, body=body)


# ---------------------------------------------------------------- 基础


def health(ctx: Context) -> dict[str, Any]:
    return {
        "status": "ok",
        # 协议兼容标识：不得随展示名改为 wordspirit-voice-backend。
        "service": PROTOCOL_SERVICE_NAME,
        "version": __version__,
        "time": iso_from_ms(now_ms()),
    }


def meta(ctx: Context) -> dict[str, Any]:
    return {
        # 协议/审计兼容标识，与 health 和历史导出保持一致。
        "service": PROTOCOL_SERVICE_NAME,
        "version": __version__,
        "transcript_store": ctx.cfg.transcript_store,
        "providers": list(model_gateway.PROVIDERS),
        "roles": sorted(ANY_ROLE),
        "limits": {
            "max_body_bytes": ctx.cfg.max_body_bytes,
            "session_states": list(sessions.STATES),
            "event_page_size": 200,
            "transcript_chars": 8000,
            "prompt_chars": 32000,
        },
        "event_types": [
            "session.created",
            "session.state",
            "audio.chunk",
            "transcript.partial",
            "transcript.final",
            "action.proposed",
            "action.confirmed",
            "action.rejected",
            "action.cancelled",
            "action.executed",
            "model.request",
            "model.response",
            "model.error",
        ],
        "privacy": {
            "audio": "只接收 sha256 与元数据，原始音频被拒绝",
            "transcript": "默认只存 sha256 与字符数；WORDSPIRIT_TRANSCRIPT_STORE=full（旧名 SKYDIVE_TRANSCRIPT_STORE）才存正文",
            "model": "不存 prompt 原文，只存哈希与 token 用量",
            "export": f"会话导出格式 {lifecycle.EXPORT_FORMAT}，永不包含音频原文",
            "deletion": "DELETE /v1/sessions/{id} 幂等删除会话数据，保留不含内容的墓碑",
        },
        "lifecycle": {
            "export_format": lifecycle.EXPORT_FORMAT,
            "retention_days": ctx.cfg.retention_days,
            "retention_sweep_seconds": ctx.cfg.retention_sweep_seconds,
            "retention_basis": "会话最后活跃时间（updated_at）",
        },
    }


# ---------------------------------------------------------------- 会话


def create_session(ctx: Context) -> Response:
    session = sessions.create_session(ctx.conn, ctx.cfg, ctx.auth, ctx.body)
    return _ok(session, 201)


def list_sessions(ctx: Context) -> dict[str, Any]:
    state = query_value(ctx.query, "state")
    if state is not None and state not in sessions.STATES:
        raise ApiError(
            422, "INVALID_FIELD", f"state 必须是 {list(sessions.STATES)} 之一"
        )
    raw_cursor = query_value(ctx.query, "cursor")
    cursor = decode_cursor(raw_cursor) if raw_cursor else None
    return sessions.list_sessions(
        ctx.conn,
        ctx.auth,
        state=state,
        device_id=query_value(ctx.query, "device_id"),
        created_after=parse_time_ms(ctx.query, "created_after"),
        created_before=parse_time_ms(ctx.query, "created_before"),
        cursor=cursor,
        limit=parse_limit(ctx.query),
        offset=parse_offset(ctx.query),
    )


def get_session(ctx: Context) -> dict[str, Any]:
    return _session(ctx)


def export_session(ctx: Context) -> dict[str, Any]:
    return lifecycle.export_session(
        ctx.conn, ctx.cfg, ctx.auth, ctx.params["session_id"]
    )


def delete_session(ctx: Context) -> dict[str, Any]:
    reason = query_value(ctx.query, "reason") or "client_delete"
    return lifecycle.delete_session(
        ctx.conn, ctx.auth, ctx.params["session_id"], reason=reason[:200]
    )


def set_session_state(ctx: Context) -> dict[str, Any]:
    state = field_enum(ctx.body, "state", sessions.STATES)
    reason = field_str(ctx.body, "reason", max_len=200)
    return sessions.set_state(
        ctx.conn, ctx.auth, ctx.params["session_id"], state, reason
    )


def end_session(ctx: Context) -> dict[str, Any]:
    reason = field_str(ctx.body, "reason", max_len=200)
    return sessions.end_session(ctx.conn, ctx.auth, ctx.params["session_id"], reason)


def _after_seq(ctx: Context) -> int:
    raw = query_value(ctx.query, "after_seq")
    if raw is None:
        return 0
    try:
        value = int(raw)
    except ValueError as exc:
        raise ApiError(422, "INVALID_FIELD", "after_seq 必须是整数") from exc
    if value < 0:
        raise ApiError(422, "INVALID_FIELD", "after_seq 不能为负")
    return value


def list_events(ctx: Context) -> dict[str, Any]:
    session = _session(ctx)
    after_seq = _after_seq(ctx)
    limit = parse_limit(ctx.query)
    items = sessions.list_events(
        ctx.conn, session["id"], after_seq=after_seq, limit=limit
    )
    return {
        "items": items,
        "session_id": session["id"],
        "after_seq": after_seq,
        "limit": limit,
        "session_state": session["state"],
    }


def add_audio_chunk(ctx: Context) -> Response:
    chunk = sessions.add_audio_chunk(
        ctx.conn, ctx.auth, ctx.params["session_id"], ctx.body
    )
    return _ok(chunk, 201)


def add_transcript(ctx: Context) -> Response:
    transcript = sessions.add_transcript(
        ctx.conn, ctx.auth, ctx.params["session_id"], ctx.body
    )
    return _ok(transcript, 201)


def list_transcripts(ctx: Context) -> dict[str, Any]:
    session = _session(ctx)
    return sessions.list_transcripts(
        ctx.conn, session["id"], limit=parse_limit(ctx.query), offset=parse_offset(ctx.query)
    )


# ---------------------------------------------------------------- 动作与审计


def propose_action(ctx: Context) -> Response:
    action = actions.propose_action(
        ctx.conn, ctx.auth, ctx.params["session_id"], ctx.body
    )
    return _ok(action, 201)


def get_action(ctx: Context) -> dict[str, Any]:
    action = actions.get_action(ctx.conn, ctx.params["action_id"])
    actions.assert_action_access(ctx.conn, action, ctx.auth)
    return action


def list_actions(ctx: Context) -> dict[str, Any]:
    session_id = query_value(ctx.query, "session_id")
    if session_id:
        sessions.assert_access(sessions.get_session(ctx.conn, session_id), ctx.auth)
    return actions.list_actions(
        ctx.conn,
        session_id=session_id,
        status=query_value(ctx.query, "status"),
        limit=parse_limit(ctx.query),
        offset=parse_offset(ctx.query),
    )


def session_actions(ctx: Context) -> dict[str, Any]:
    session = _session(ctx)
    return actions.list_actions(
        ctx.conn,
        session_id=session["id"],
        status=query_value(ctx.query, "status"),
        limit=parse_limit(ctx.query),
        offset=parse_offset(ctx.query),
    )


def confirm_action(ctx: Context) -> dict[str, Any]:
    approve = ctx.body.get("approve")
    if not isinstance(approve, bool):
        raise ApiError(422, "INVALID_FIELD", "approve 必须是布尔值", {"field": "approve"})
    reason = field_str(ctx.body, "reason", max_len=500)
    return actions.confirm_action(
        ctx.conn, ctx.auth, ctx.params["action_id"], approve=approve, reason=reason
    )


def execute_action(ctx: Context) -> dict[str, Any]:
    return actions.execute_action(
        ctx.conn, ctx.auth, ctx.params["action_id"], ctx.body
    )


def cancel_action(ctx: Context) -> dict[str, Any]:
    reason = field_str(ctx.body, "reason", max_len=500)
    return actions.cancel_action(
        ctx.conn, ctx.auth, ctx.params["action_id"], reason=reason
    )


def list_audit(ctx: Context) -> dict[str, Any]:
    session_id = query_value(ctx.query, "session_id")
    if session_id:
        sessions.assert_access(sessions.get_session(ctx.conn, session_id), ctx.auth)
    return audit.list_entries(
        ctx.conn,
        session_id=session_id,
        action_id=query_value(ctx.query, "action_id"),
        type_=query_value(ctx.query, "type"),
        phase=query_value(ctx.query, "phase"),
        decision=query_value(ctx.query, "decision"),
        limit=parse_limit(ctx.query),
        offset=parse_offset(ctx.query),
    )


def get_audit(ctx: Context) -> dict[str, Any]:
    entry = audit.get(ctx.conn, ctx.params["audit_id"])
    if entry["session_id"]:
        sessions.assert_access(
            sessions.get_session(ctx.conn, entry["session_id"]), ctx.auth
        )
    return entry


def verify_audit(ctx: Context) -> dict[str, Any]:
    return audit.verify(ctx.conn)


def session_audit(ctx: Context) -> dict[str, Any]:
    session = _session(ctx)
    return audit.list_entries(
        ctx.conn,
        session_id=session["id"],
        limit=parse_limit(ctx.query),
        offset=parse_offset(ctx.query),
    )


# ---------------------------------------------------------------- 权限策略


def list_policies(ctx: Context) -> dict[str, Any]:
    items = policy.list_policies(ctx.conn)
    return {"items": items, "total": len(items)}


def create_policy(ctx: Context) -> Response:
    return _ok(policy.create_policy(ctx.conn, ctx.body), 201)


def update_policy(ctx: Context) -> dict[str, Any]:
    return policy.update_policy(ctx.conn, ctx.params["policy_id"], ctx.body)


def delete_policy(ctx: Context) -> Response:
    policy.delete_policy(ctx.conn, ctx.params["policy_id"])
    return Response(status=204)


def evaluate_policy(ctx: Context) -> dict[str, Any]:
    action_type = field_str(ctx.body, "action_type", required=True, max_len=64)
    risk = field_enum(ctx.body, "risk", policy.RISKS, default="low")
    role = field_enum(ctx.body, "role", policy.ROLES, default=ctx.auth.role)
    if role != ctx.auth.role and ctx.auth.role != "admin":
        raise ApiError(403, "FORBIDDEN", "只有 admin 可以按其他角色预览策略")
    result = policy.evaluate(ctx.conn, action_type=action_type, risk=risk, role=role)
    if result["effect"] == "deny":
        result["decision"] = "deny"
    elif result["require_confirm"]:
        result["decision"] = "require_confirm"
    else:
        result["decision"] = "allow"
    return result


# ---------------------------------------------------------------- 模型网关


def list_models(ctx: Context) -> dict[str, Any]:
    items = model_gateway.list_models(ctx.conn)
    return {"items": items, "total": len(items)}


def get_model_config(ctx: Context) -> dict[str, Any]:
    return model_gateway.get_model(ctx.conn, ctx.params["model_id"])


def create_model(ctx: Context) -> Response:
    return _ok(model_gateway.create_model(ctx.conn, ctx.body, ctx.cfg), 201)


def update_model(ctx: Context) -> dict[str, Any]:
    return model_gateway.update_model(ctx.conn, ctx.params["model_id"], ctx.body, ctx.cfg)


def delete_model(ctx: Context) -> Response:
    model_gateway.delete_model(ctx.conn, ctx.params["model_id"])
    return Response(status=204)


def test_model(ctx: Context) -> dict[str, Any]:
    model = model_gateway.get_model(ctx.conn, ctx.params["model_id"])
    return model_gateway.test_model(ctx.cfg, model)


def create_completion(ctx: Context) -> Response:
    session = _session(ctx)
    sessions.require_writable(session)

    prompt = None
    if "prompt" in ctx.body and ctx.body.get("prompt") is not None:
        prompt = field_str(ctx.body, "prompt", max_len=32_000)
    messages = model_gateway.normalize_messages(ctx.body)
    if prompt is None and messages is None:
        raise ApiError(422, "INVALID_FIELD", "prompt 与 messages 至少提供一个")

    model_id = field_str(ctx.body, "model_id", max_len=64)
    max_tokens = ctx.body.get("max_tokens")
    if max_tokens is not None:
        max_tokens = field_int(ctx.body, "max_tokens", min_value=1, max_value=8192)
    model = model_gateway.resolve_model(ctx.conn, model_id)

    result = model_gateway.complete(
        ctx.conn,
        ctx.cfg,
        session,
        model,
        prompt=prompt,
        messages=messages,
        max_tokens=max_tokens,
    )
    return _ok(result, 201)


def list_completions(ctx: Context) -> dict[str, Any]:
    session = _session(ctx)
    return model_gateway.list_completions(
        ctx.conn, session["id"], limit=parse_limit(ctx.query), offset=parse_offset(ctx.query)
    )


ROUTES: tuple[Route, ...] = (
    Route("GET", r"^/healthz$", health, roles=None),
    Route("GET", r"^/v1/meta$", meta),
    Route("POST", r"^/v1/sessions$", create_session),
    Route("GET", r"^/v1/sessions$", list_sessions),
    Route(
        "GET",
        r"^/v1/sessions/(?P<session_id>[^/]+)$",
        get_session,
    ),
    Route(
        "GET",
        r"^/v1/sessions/(?P<session_id>[^/]+)/export$",
        export_session,
    ),
    Route(
        "DELETE",
        r"^/v1/sessions/(?P<session_id>[^/]+)$",
        delete_session,
    ),
    Route(
        "POST",
        r"^/v1/sessions/(?P<session_id>[^/]+)/state$",
        set_session_state,
    ),
    Route(
        "POST",
        r"^/v1/sessions/(?P<session_id>[^/]+)/end$",
        end_session,
    ),
    Route(
        "GET",
        r"^/v1/sessions/(?P<session_id>[^/]+)/events$",
        list_events,
    ),
    Route(
        "GET",
        r"^/v1/sessions/(?P<session_id>[^/]+)/events/stream$",
        list_events,
        sse=True,
    ),
    Route(
        "POST",
        r"^/v1/sessions/(?P<session_id>[^/]+)/audio-chunks$",
        add_audio_chunk,
    ),
    Route(
        "POST",
        r"^/v1/sessions/(?P<session_id>[^/]+)/transcripts$",
        add_transcript,
    ),
    Route(
        "GET",
        r"^/v1/sessions/(?P<session_id>[^/]+)/transcripts$",
        list_transcripts,
    ),
    Route(
        "POST",
        r"^/v1/sessions/(?P<session_id>[^/]+)/actions$",
        propose_action,
        roles=frozenset({"admin", "agent"}),
    ),
    Route(
        "GET",
        r"^/v1/sessions/(?P<session_id>[^/]+)/actions$",
        session_actions,
    ),
    Route(
        "POST",
        r"^/v1/actions/(?P<action_id>[^/]+)/confirm$",
        confirm_action,
        roles=frozenset({"admin", "agent"}),
    ),
    Route(
        "POST",
        r"^/v1/actions/(?P<action_id>[^/]+)/execute$",
        execute_action,
        roles=frozenset({"admin", "agent"}),
    ),
    Route(
        "POST",
        r"^/v1/actions/(?P<action_id>[^/]+)/cancel$",
        cancel_action,
        roles=frozenset({"admin", "agent"}),
    ),
    Route("GET", r"^/v1/actions/(?P<action_id>[^/]+)$", get_action),
    Route("GET", r"^/v1/actions$", list_actions, roles=frozenset({"admin", "agent"})),
    Route(
        "GET",
        r"^/v1/audit/verify$",
        verify_audit,
        roles=frozenset({"admin", "agent"}),
    ),
    Route(
        "GET",
        r"^/v1/audit/(?P<audit_id>[^/]+)$",
        get_audit,
        roles=frozenset({"admin", "agent"}),
    ),
    Route("GET", r"^/v1/audit$", list_audit, roles=frozenset({"admin", "agent"})),
    Route(
        "GET",
        r"^/v1/sessions/(?P<session_id>[^/]+)/audit$",
        session_audit,
    ),
    Route("GET", r"^/v1/policies$", list_policies, roles=frozenset({"admin", "agent"})),
    Route(
        "POST",
        r"^/v1/policies/evaluate$",
        evaluate_policy,
        roles=frozenset({"admin", "agent"}),
    ),
    Route("POST", r"^/v1/policies$", create_policy, roles=ADMIN_ONLY),
    Route("PATCH", r"^/v1/policies/(?P<policy_id>[^/]+)$", update_policy, roles=ADMIN_ONLY),
    Route("DELETE", r"^/v1/policies/(?P<policy_id>[^/]+)$", delete_policy, roles=ADMIN_ONLY),
    Route("GET", r"^/v1/models$", list_models, roles=frozenset({"admin", "agent"})),
    Route("POST", r"^/v1/models$", create_model, roles=ADMIN_ONLY),
    Route(
        "GET",
        r"^/v1/models/(?P<model_id>[^/]+)$",
        get_model_config,
        roles=frozenset({"admin", "agent"}),
    ),
    Route(
        "POST",
        r"^/v1/models/(?P<model_id>[^/]+)/test$",
        test_model,
        roles=frozenset({"admin", "agent"}),
    ),
    Route("PATCH", r"^/v1/models/(?P<model_id>[^/]+)$", update_model, roles=ADMIN_ONLY),
    Route("DELETE", r"^/v1/models/(?P<model_id>[^/]+)$", delete_model, roles=ADMIN_ONLY),
    Route(
        "POST",
        r"^/v1/sessions/(?P<session_id>[^/]+)/completions$",
        create_completion,
        roles=frozenset({"admin", "agent"}),
    ),
    Route(
        "GET",
        r"^/v1/sessions/(?P<session_id>[^/]+)/completions$",
        list_completions,
    ),
)
