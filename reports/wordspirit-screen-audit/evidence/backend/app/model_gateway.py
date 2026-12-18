"""模型网关：模型配置 CRUD + mock / OpenAI 兼容两种提供方，只记录哈希与用量。"""

from __future__ import annotations

import http.client
import ipaddress
import json
import os
import re
import socket
import sqlite3
import ssl
import time
from typing import Any
from urllib.parse import urlsplit

from . import audit, sessions
from .config import Config
from .db import transaction
from .redact import is_registered_secret
from .util import (
    ApiError,
    canonical_json,
    field_bool,
    field_enum,
    field_float,
    field_int,
    field_str,
    iso_from_ms,
    new_id,
    now_ms,
    sha256_hex,
)

PROVIDERS = ("mock", "openai-compatible")
_ENV_NAME_RE = re.compile(r"^[A-Z][A-Z0-9_]{1,63}$")
_UPSTREAM_TIMEOUT_S = 20

# 云元数据主机名：即便解析到公网也不允许作为模型上游。
_BLOCKED_HOSTNAMES = frozenset(
    {
        "metadata",
        "metadata.google.internal",
        "metadata.goog",
        "instance-data",
        "instance-data.ec2.internal",
        "metadata.azure.com",
        "metadata.azure.internal",
    }
)

# 这些环境变量保存的是 WordSpirit/Skydive 自身鉴权密钥，永远不能作为出站 Bearer。
_FORBIDDEN_KEY_ENVS = frozenset(
    f"{prefix}_{suffix}"
    for prefix in ("WORDSPIRIT", "SKYDIVE")
    for suffix in ("ADMIN_KEY", "AGENT_KEY", "DEVICE_KEY")
)

_CGNAT = ipaddress.ip_network("100.64.0.0/10")
_METADATA_IPS = frozenset(
    {
        ipaddress.ip_address("169.254.169.254"),
        ipaddress.ip_address("100.100.100.200"),
        ipaddress.ip_address("fd00:ec2::254"),
    }
)


def _row_to_dict(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "name": row["name"],
        "provider": row["provider"],
        "base_url": row["base_url"],
        "model": row["model"],
        "temperature": row["temperature"],
        "max_tokens": row["max_tokens"],
        "api_key_env": row["api_key_env"],
        "enabled": bool(row["enabled"]),
        "is_default": bool(row["is_default"]),
        "created_at": iso_from_ms(row["created_at"]),
        "updated_at": iso_from_ms(row["updated_at"]),
    }


def list_models(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    rows = conn.execute(
        "SELECT * FROM model_configs ORDER BY is_default DESC, created_at ASC"
    ).fetchall()
    return [_row_to_dict(row) for row in rows]


def get_model(conn: sqlite3.Connection, model_id: str) -> dict[str, Any]:
    row = conn.execute("SELECT * FROM model_configs WHERE id = ?", (model_id,)).fetchone()
    if row is None:
        raise ApiError(404, "NOT_FOUND", "模型配置不存在", {"model_id": model_id})
    return _row_to_dict(row)


def default_model(conn: sqlite3.Connection) -> dict[str, Any]:
    row = conn.execute(
        """
        SELECT * FROM model_configs WHERE enabled = 1
         ORDER BY is_default DESC, created_at ASC LIMIT 1
        """
    ).fetchone()
    if row is None:
        raise ApiError(409, "MODEL_NOT_CONFIGURED", "没有可用的模型配置")
    return _row_to_dict(row)


def resolve_model(conn: sqlite3.Connection, model_id: str | None) -> dict[str, Any]:
    return get_model(conn, model_id) if model_id else default_model(conn)


def _parse_host(value: str) -> tuple[str, str]:
    """返回 (scheme, host)，并做基础结构校验。"""
    if not (value.startswith("http://") or value.startswith("https://")):
        raise ApiError(
            422,
            "INVALID_FIELD",
            "base_url 必须以 http:// 或 https:// 开头",
            {"field": "base_url"},
        )
    try:
        parsed = urlsplit(value)
        parsed.port  # 触发端口合法性校验
    except ValueError as exc:
        raise ApiError(
            422, "INVALID_FIELD", "base_url 结构或端口非法", {"field": "base_url"}
        ) from exc
    if parsed.scheme not in {"http", "https"}:
        raise ApiError(
            422, "INVALID_FIELD", "base_url 只支持 http/https", {"field": "base_url"}
        )
    if parsed.username is not None or parsed.password is not None:
        # 凭据只能来自环境变量，不能写进可被读回的 base_url。
        raise ApiError(
            422,
            "INVALID_FIELD",
            "base_url 不能包含用户名或密码，请改用 api_key_env",
            {"field": "base_url"},
        )
    host = (parsed.hostname or "").strip().lower().rstrip(".")
    if not host:
        raise ApiError(422, "INVALID_FIELD", "base_url 缺少主机名", {"field": "base_url"})
    if "\x00" in host or " " in host:
        raise ApiError(422, "INVALID_FIELD", "base_url 主机名非法", {"field": "base_url"})
    return parsed.scheme, host


def _is_blocked_ip(ip: ipaddress._BaseAddress, *, allow_private: bool) -> bool:
    mapped = getattr(ip, "ipv4_mapped", None)
    if mapped is not None:
        ip = mapped
    if ip.is_loopback:
        # 本地模型/测试 stub 始终允许。
        return False
    if ip in _METADATA_IPS:
        return True
    if ip.is_link_local or ip.is_multicast or ip.is_unspecified or ip.is_reserved:
        return True
    if ip.version == 4 and ip in _CGNAT:
        return True
    if ip.is_private:
        return not allow_private
    return False


def _literal_ip(host: str) -> ipaddress._BaseAddress | None:
    try:
        return ipaddress.ip_address(host)
    except ValueError:
        return None


def _validate_base_url(value: str | None, cfg: Config) -> str | None:
    """配置期校验：元数据主机名/地址、未指定地址直接拒绝。"""
    if value is None:
        return None
    _, host = _parse_host(value)
    if host in _BLOCKED_HOSTNAMES or host.startswith("metadata."):
        raise ApiError(
            422,
            "MODEL_URL_BLOCKED",
            "base_url 指向云元数据服务，已拒绝",
            {"field": "base_url"},
        )
    literal = _literal_ip(host)
    if literal is not None and _is_blocked_ip(
        literal, allow_private=cfg.allow_private_model_urls
    ):
        raise ApiError(
            422,
            "MODEL_URL_BLOCKED",
            "base_url 指向受限地址（链路本地/未指定/元数据/私网），已拒绝",
            {"field": "base_url"},
        )
    return value.rstrip("/")


def _validate_api_key_env(name: str | None, cfg: Config) -> str | None:
    if name is None:
        return None
    if not _ENV_NAME_RE.match(name):
        raise ApiError(
            422, "INVALID_FIELD", "api_key_env 必须是大写环境变量名", {"field": "api_key_env"}
        )
    if name in _FORBIDDEN_KEY_ENVS or name not in set(cfg.model_key_envs):
        raise ApiError(
            422,
            "MODEL_KEY_ENV_REJECTED",
            "api_key_env 不在允许列表内；WordSpirit/Skydive 自身密钥不能作为模型密钥",
            {"field": "api_key_env", "allowed": sorted(cfg.model_key_envs)},
        )
    return name


def create_model(
    conn: sqlite3.Connection, data: dict[str, Any], cfg: Config
) -> dict[str, Any]:
    name = field_str(data, "name", required=True, max_len=64)
    provider = field_enum(data, "provider", PROVIDERS)
    model_name = field_str(data, "model", required=True, max_len=128)
    base_url = _validate_base_url(field_str(data, "base_url", max_len=512), cfg)
    temperature = field_float(data, "temperature", default=0.2, min_value=0.0, max_value=2.0)
    max_tokens = field_int(data, "max_tokens", default=512, min_value=1, max_value=8192)
    api_key_env = _validate_api_key_env(field_str(data, "api_key_env", max_len=64), cfg)
    enabled = field_bool(data, "enabled", default=True)
    is_default = field_bool(data, "is_default", default=False)

    model_id = new_id("mdl")
    ts = now_ms()
    try:
        with transaction(conn):
            if is_default:
                conn.execute("UPDATE model_configs SET is_default = 0")
            conn.execute(
                """
                INSERT INTO model_configs (id, name, provider, base_url, model, temperature,
                                           max_tokens, api_key_env, enabled, is_default,
                                           created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    model_id,
                    name,
                    provider,
                    base_url,
                    model_name,
                    temperature,
                    max_tokens,
                    api_key_env,
                    int(enabled),
                    int(is_default),
                    ts,
                    ts,
                ),
            )
    except sqlite3.IntegrityError as exc:
        raise ApiError(409, "CONFLICT", "同名模型配置已存在", {"name": name}) from exc
    return get_model(conn, model_id)


def update_model(
    conn: sqlite3.Connection, model_id: str, data: dict[str, Any], cfg: Config
) -> dict[str, Any]:
    get_model(conn, model_id)
    fields: list[str] = []
    params: list[Any] = []

    if "name" in data:
        fields.append("name = ?")
        params.append(field_str(data, "name", max_len=64))
    if "provider" in data:
        fields.append("provider = ?")
        params.append(field_enum(data, "provider", PROVIDERS))
    if "model" in data:
        fields.append("model = ?")
        params.append(field_str(data, "model", max_len=128))
    if "base_url" in data:
        fields.append("base_url = ?")
        params.append(_validate_base_url(field_str(data, "base_url", max_len=512), cfg))
    if "temperature" in data:
        fields.append("temperature = ?")
        params.append(field_float(data, "temperature", min_value=0.0, max_value=2.0))
    if "max_tokens" in data:
        fields.append("max_tokens = ?")
        params.append(field_int(data, "max_tokens", min_value=1, max_value=8192))
    if "api_key_env" in data:
        value = _validate_api_key_env(field_str(data, "api_key_env", max_len=64), cfg)
        fields.append("api_key_env = ?")
        params.append(value)
    if "enabled" in data:
        fields.append("enabled = ?")
        params.append(int(field_bool(data, "enabled")))
    make_default = "is_default" in data and field_bool(data, "is_default")
    if "is_default" in data:
        fields.append("is_default = ?")
        params.append(int(make_default))

    if not fields:
        return get_model(conn, model_id)

    fields.append("updated_at = ?")
    params.append(now_ms())
    params.append(model_id)
    try:
        with transaction(conn):
            if make_default:
                conn.execute("UPDATE model_configs SET is_default = 0")
            conn.execute(f"UPDATE model_configs SET {', '.join(fields)} WHERE id = ?", params)
    except sqlite3.IntegrityError as exc:
        raise ApiError(409, "CONFLICT", "同名模型配置已存在") from exc
    return get_model(conn, model_id)


def delete_model(conn: sqlite3.Connection, model_id: str) -> None:
    get_model(conn, model_id)
    with transaction(conn):
        conn.execute("DELETE FROM model_configs WHERE id = ?", (model_id,))


def normalize_messages(data: dict[str, Any]) -> list[dict[str, str]] | None:
    messages = data.get("messages")
    if messages is None:
        return None
    if not isinstance(messages, list) or not messages:
        raise ApiError(422, "INVALID_FIELD", "messages 必须是非空数组", {"field": "messages"})
    if len(messages) > 50:
        raise ApiError(422, "INVALID_FIELD", "messages 最多 50 条", {"field": "messages"})
    normalized: list[dict[str, str]] = []
    total_chars = 0
    for index, item in enumerate(messages):
        if not isinstance(item, dict):
            raise ApiError(422, "INVALID_FIELD", f"messages[{index}] 必须是对象")
        role = item.get("role")
        content = item.get("content")
        if role not in {"system", "user", "assistant"}:
            raise ApiError(422, "INVALID_FIELD", f"messages[{index}].role 非法")
        if not isinstance(content, str):
            raise ApiError(422, "INVALID_FIELD", f"messages[{index}].content 必须是字符串")
        total_chars += len(content)
        normalized.append({"role": role, "content": content})
    if total_chars > 32_000:
        raise ApiError(422, "INVALID_FIELD", "messages 总长度超过 32000 字符")
    return normalized


def render_prompt(prompt: str | None, messages: list[dict[str, str]] | None) -> list[dict[str, str]]:
    if messages is not None:
        return messages
    return [{"role": "user", "content": prompt or ""}]


def _mock_reply(model_name: str, prompt_text: str) -> str:
    return (
        f"[mock:{model_name}] 音频上下文已离线处理，本次输入 {len(prompt_text)} 字符；"
        "未调用外部模型，也未保存原文。"
    )


def invoke(
    cfg: Config,
    model: dict[str, Any],
    prompt: str | None,
    messages: list[dict[str, str]] | None,
    max_tokens: int | None,
) -> dict[str, Any]:
    prompt_text = prompt if prompt is not None else canonical_json(messages)
    if model["provider"] == "mock":
        if cfg.mock_latency_ms > 0:
            time.sleep(cfg.mock_latency_ms / 1000)
        content = _mock_reply(model["model"], prompt_text)
        prompt_tokens = max(1, len(prompt_text) // 4)
        completion_tokens = max(1, len(content) // 4)
        return {
            "content": content,
            "usage": {
                "prompt_tokens": prompt_tokens,
                "completion_tokens": completion_tokens,
                "total_tokens": prompt_tokens + completion_tokens,
            },
            "provider": "mock",
            "model": model["model"],
        }
    return _invoke_openai(cfg, model, prompt, messages, max_tokens)


class _PinnedHTTPConnection(http.client.HTTPConnection):
    """把 TCP 连接固定到已校验的 IP，Host 头仍使用原始主机名。"""

    def __init__(self, host: str, port: int, pinned_ip: str) -> None:
        super().__init__(host, port, timeout=_UPSTREAM_TIMEOUT_S)
        self._pinned_ip = pinned_ip

    def connect(self) -> None:
        self.sock = socket.create_connection((self._pinned_ip, self.port), self.timeout)


class _PinnedHTTPSConnection(http.client.HTTPSConnection):
    """HTTPS 版本：连接固定 IP，TLS 仍用原始主机名做 SNI/证书校验。"""

    def __init__(self, host: str, port: int, pinned_ip: str) -> None:
        super().__init__(
            host,
            port,
            timeout=_UPSTREAM_TIMEOUT_S,
            context=ssl.create_default_context(),
        )
        self._pinned_ip = pinned_ip

    def connect(self) -> None:
        sock = socket.create_connection((self._pinned_ip, self.port), self.timeout)
        self.sock = self._context.wrap_socket(sock, server_hostname=self.host)


def _resolve_pinned_ip(host: str, port: int, cfg: Config) -> str:
    """解析一次并校验所有结果，返回要固定使用的 IP（防 DNS 重绑定）。"""
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except socket.gaierror as exc:
        raise ApiError(502, "MODEL_UPSTREAM_UNAVAILABLE", "无法解析模型上游主机名") from exc
    addresses: list[str] = []
    for _, _, _, _, sockaddr in infos:
        try:
            ip = ipaddress.ip_address(sockaddr[0])
        except ValueError:
            continue
        if _is_blocked_ip(ip, allow_private=cfg.allow_private_model_urls):
            raise ApiError(
                502,
                "MODEL_TARGET_BLOCKED",
                "模型上游解析到受限地址（元数据/链路本地/私网），已拒绝连接",
            )
        addresses.append(str(ip))
    if not addresses:
        raise ApiError(502, "MODEL_UPSTREAM_UNAVAILABLE", "模型上游主机名没有可用地址")
    return addresses[0]


def _resolve_api_key(cfg: Config, model: dict[str, Any]) -> str:
    env_name = model["api_key_env"] or "OPENAI_API_KEY"
    if env_name in _FORBIDDEN_KEY_ENVS or env_name not in set(cfg.model_key_envs):
        raise ApiError(
            422,
            "MODEL_KEY_ENV_REJECTED",
            "api_key_env 不在允许列表内；WordSpirit/Skydive 自身密钥不能作为模型密钥",
            {"allowed": sorted(cfg.model_key_envs)},
        )
    api_key = os.environ.get(env_name, "")
    if api_key and is_registered_secret(api_key):
        # 环境变量值等于服务自身的鉴权密钥：绝不外发。
        raise ApiError(
            409,
            "MODEL_KEY_REJECTED",
            "拒绝把 WordSpirit/Skydive 自身密钥发送给模型上游",
        )
    return api_key


def _invoke_openai(
    cfg: Config,
    model: dict[str, Any],
    prompt: str | None,
    messages: list[dict[str, str]] | None,
    max_tokens: int | None,
) -> dict[str, Any]:
    base_url = model["base_url"] or os.environ.get("OPENAI_BASE_URL")
    if not base_url:
        raise ApiError(
            409,
            "MODEL_NOT_CONFIGURED",
            "openai-compatible 模型缺少 base_url，且未设置 OPENAI_BASE_URL",
        )
    scheme, host = _parse_host(base_url)
    parsed = urlsplit(base_url)
    if host in _BLOCKED_HOSTNAMES or host.startswith("metadata."):
        raise ApiError(502, "MODEL_TARGET_BLOCKED", "模型上游指向云元数据服务，已拒绝连接")

    port = parsed.port or (443 if scheme == "https" else 80)
    literal = _literal_ip(host)
    if literal is not None:
        if _is_blocked_ip(literal, allow_private=cfg.allow_private_model_urls):
            raise ApiError(
                502, "MODEL_TARGET_BLOCKED", "模型上游指向受限地址，已拒绝连接"
            )
        pinned_ip = str(literal)
    else:
        pinned_ip = _resolve_pinned_ip(host, port, cfg)

    api_key = _resolve_api_key(cfg, model)
    payload = {
        "model": model["model"],
        "messages": render_prompt(prompt, messages),
        "temperature": model["temperature"],
        "max_tokens": max_tokens or model["max_tokens"],
    }
    request_path = f"{parsed.path.rstrip('/')}/chat/completions"
    if parsed.query:
        request_path = f"{request_path}?{parsed.query}"
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    headers = {
        "Content-Type": "application/json",
        "Content-Length": str(len(body)),
        "Authorization": f"Bearer {api_key}",
    }

    connection: http.client.HTTPConnection
    if scheme == "https":
        connection = _PinnedHTTPSConnection(host, port, pinned_ip)
    else:
        connection = _PinnedHTTPConnection(host, port, pinned_ip)
    try:
        connection.request("POST", request_path, body=body, headers=headers)
        response = connection.getresponse()
        status = response.status
        raw = response.read()
    except (TimeoutError, socket.timeout) as exc:
        raise ApiError(504, "MODEL_TIMEOUT", "上游模型请求超时") from exc
    except OSError as exc:
        raise ApiError(
            502,
            "MODEL_UPSTREAM_UNAVAILABLE",
            "无法连接上游模型服务",
            {"reason": type(exc).__name__},
        ) from exc
    finally:
        connection.close()

    if status >= 300:
        raise ApiError(
            502,
            "MODEL_UPSTREAM_ERROR",
            f"上游模型返回 HTTP {status}",
            {"upstream_status": status},
        )

    try:
        parsed_body = json.loads(raw)
        content = parsed_body["choices"][0]["message"]["content"]
    except (ValueError, KeyError, IndexError, TypeError) as exc:
        raise ApiError(
            502, "MODEL_BAD_RESPONSE", "上游响应不符合 OpenAI Chat Completions 格式"
        ) from exc
    if not isinstance(content, str):
        raise ApiError(502, "MODEL_BAD_RESPONSE", "上游响应 content 不是字符串")

    usage_raw = parsed_body.get("usage") or {}
    prompt_tokens = usage_raw.get("prompt_tokens")
    completion_tokens = usage_raw.get("completion_tokens")
    if not isinstance(prompt_tokens, int):
        prompt_tokens = max(1, len(canonical_json(payload["messages"])) // 4)
    if not isinstance(completion_tokens, int):
        completion_tokens = max(1, len(content) // 4)
    return {
        "content": content,
        "usage": {
            "prompt_tokens": prompt_tokens,
            "completion_tokens": completion_tokens,
            "total_tokens": prompt_tokens + completion_tokens,
        },
        "provider": "openai-compatible",
        "model": model["model"],
    }


def complete(
    conn: sqlite3.Connection,
    cfg: Config,
    session: dict[str, Any],
    model: dict[str, Any],
    *,
    prompt: str | None,
    messages: list[dict[str, str]] | None,
    max_tokens: int | None,
) -> dict[str, Any]:
    prompt_text = prompt if prompt is not None else canonical_json(messages)
    prompt_digest = sha256_hex(prompt_text)
    prompt_chars = len(prompt_text)

    started = time.monotonic()
    try:
        result = invoke(cfg, model, prompt, messages, max_tokens)
    except ApiError as err:
        latency_ms = max(1, int((time.monotonic() - started) * 1000))
        _record(
            conn,
            cfg,
            session,
            model,
            prompt_digest=prompt_digest,
            prompt_chars=prompt_chars,
            content=None,
            usage=None,
            latency_ms=latency_ms,
            status="error",
            error_code=err.code,
        )
        raise

    latency_ms = max(1, int((time.monotonic() - started) * 1000))
    return _record(
        conn,
        cfg,
        session,
        model,
        prompt_digest=prompt_digest,
        prompt_chars=prompt_chars,
        content=result["content"],
        usage=result["usage"],
        latency_ms=latency_ms,
        status="ok",
        error_code=None,
    )


def _record(
    conn: sqlite3.Connection,
    cfg: Config,
    session: dict[str, Any],
    model: dict[str, Any],
    *,
    prompt_digest: str,
    prompt_chars: int,
    content: str | None,
    usage: dict[str, int] | None,
    latency_ms: int,
    status: str,
    error_code: str | None,
) -> dict[str, Any]:
    completion_id = new_id("cmp")
    ts = now_ms()
    response_digest = sha256_hex(content) if content is not None else None
    stored_content = content if (content is not None and cfg.transcript_store == "full") else None
    usage = usage or {}

    with transaction(conn):
        conn.execute(
            """
            INSERT INTO completions (id, session_id, model_id, provider, prompt_sha256,
                                     prompt_chars, response_sha256, content, prompt_tokens,
                                     completion_tokens, latency_ms, status, error_code, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                completion_id,
                session["id"],
                model["id"],
                model["provider"],
                prompt_digest,
                prompt_chars,
                response_digest,
                stored_content,
                usage.get("prompt_tokens"),
                usage.get("completion_tokens"),
                latency_ms,
                status,
                error_code,
                ts,
            ),
        )
        audit.append(
            conn,
            type="model.completion",
            actor="model-gateway",
            session_id=session["id"],
            phase="model",
            decision="allow" if status == "ok" else "error",
            detail={
                "completion_id": completion_id,
                "model_id": model["id"],
                "provider": model["provider"],
                "model": model["model"],
                "prompt_sha256": prompt_digest,
                "prompt_chars": prompt_chars,
                "prompt_tokens": usage.get("prompt_tokens"),
                "completion_tokens": usage.get("completion_tokens"),
                "response_sha256": response_digest,
                "latency_ms": latency_ms,
                "status": status,
                "error_code": error_code,
                "content_stored": stored_content is not None,
            },
        )
        sessions.append_event(
            conn,
            session["id"],
            "model.request",
            {
                "completion_id": completion_id,
                "model_id": model["id"],
                "provider": model["provider"],
                "model": model["model"],
                "prompt_sha256": prompt_digest,
                "prompt_chars": prompt_chars,
            },
        )
        if status == "ok":
            sessions.append_event(
                conn,
                session["id"],
                "model.response",
                {
                    "completion_id": completion_id,
                    "status": status,
                    "prompt_tokens": usage.get("prompt_tokens"),
                    "completion_tokens": usage.get("completion_tokens"),
                    "latency_ms": latency_ms,
                    "response_sha256": response_digest,
                },
            )
        else:
            sessions.append_event(
                conn,
                session["id"],
                "model.error",
                {
                    "completion_id": completion_id,
                    "status": status,
                    "error_code": error_code,
                    "latency_ms": latency_ms,
                },
            )

    return {
        "id": completion_id,
        "session_id": session["id"],
        "model_id": model["id"],
        "provider": model["provider"],
        "model": model["model"],
        "content": content,
        "content_stored": stored_content is not None,
        "usage": usage,
        "latency_ms": latency_ms,
        "status": status,
        "error_code": error_code,
        "prompt_sha256": prompt_digest,
        "prompt_chars": prompt_chars,
        "created_at": iso_from_ms(ts),
    }


def test_model(cfg: Config, model: dict[str, Any]) -> dict[str, Any]:
    started = time.monotonic()
    result = invoke(cfg, model, "ping", None, 16)
    return {
        "ok": True,
        "provider": model["provider"],
        "model": model["model"],
        "latency_ms": max(1, int((time.monotonic() - started) * 1000)),
        "content_chars": len(result["content"]),
        "usage": result["usage"],
    }


def list_completions(
    conn: sqlite3.Connection, session_id: str, *, limit: int = 50, offset: int = 0
) -> dict[str, Any]:
    total = conn.execute(
        "SELECT COUNT(*) AS n FROM completions WHERE session_id = ?", (session_id,)
    ).fetchone()["n"]
    rows = conn.execute(
        """
        SELECT * FROM completions WHERE session_id = ?
         ORDER BY created_at DESC LIMIT ? OFFSET ?
        """,
        (session_id, limit, offset),
    ).fetchall()
    items = [
        {
            "id": row["id"],
            "session_id": row["session_id"],
            "model_id": row["model_id"],
            "provider": row["provider"],
            "prompt_sha256": row["prompt_sha256"],
            "prompt_chars": row["prompt_chars"],
            "response_sha256": row["response_sha256"],
            "content": row["content"],
            "content_stored": row["content"] is not None,
            "usage": {
                "prompt_tokens": row["prompt_tokens"],
                "completion_tokens": row["completion_tokens"],
            },
            "latency_ms": row["latency_ms"],
            "status": row["status"],
            "error_code": row["error_code"],
            "created_at": iso_from_ms(row["created_at"]),
        }
        for row in rows
    ]
    return {"items": items, "total": total, "limit": limit, "offset": offset}
