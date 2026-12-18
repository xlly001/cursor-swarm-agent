"""运行配置：WORDSPIRIT_* 为主，SKYDIVE_* 仅作旧名回退。"""

from __future__ import annotations

import logging
import os
from dataclasses import dataclass
from pathlib import Path

from .data_dir import resolve_data_dir

log = logging.getLogger("wordspirit.config")


def _env_names(name: str) -> tuple[str, str]:
    """接受后缀或任一完整变量名，返回（新名，旧名）。"""
    for prefix in ("WORDSPIRIT_", "SKYDIVE_"):
        if name.startswith(prefix):
            name = name[len(prefix) :]
            break
    return f"WORDSPIRIT_{name}", f"SKYDIVE_{name}"


def _env_label(new_name: str, old_name: str) -> str:
    return f"{new_name}（旧名 {old_name}）"


def _env_raw(name: str) -> tuple[str | None, str, str]:
    new_name, old_name = _env_names(name)
    new_value = os.environ.get(new_name)
    old_value = os.environ.get(old_name)
    new_set = new_value is not None and new_value != ""
    old_set = old_value is not None and old_value != ""
    if new_set and old_set and new_value != old_value:
        # 只记录变量名，绝不记录可能是密钥或路径的变量值。
        log.warning(
            "配置冲突：%s 与 %s 同时存在且值不同；使用 %s（新名优先）。不打印变量值",
            new_name,
            old_name,
            new_name,
        )
    if new_set:
        return new_value, new_name, old_name
    if old_set:
        return old_value, new_name, old_name
    # 与 Node 兼容层一致：空字符串视为未设置。
    return None, new_name, old_name


def _env_int(name: str, default: int) -> int:
    raw, new_name, old_name = _env_raw(name)
    if raw is None or raw.strip() == "":
        return default
    try:
        return int(raw)
    except ValueError as exc:
        raise SystemExit(f"环境变量 {_env_label(new_name, old_name)} 必须是整数") from exc


def _env_float(name: str, default: float) -> float:
    raw, new_name, old_name = _env_raw(name)
    if raw is None or raw.strip() == "":
        return default
    try:
        return float(raw)
    except ValueError as exc:
        raise SystemExit(f"环境变量 {_env_label(new_name, old_name)} 必须是数字") from exc


@dataclass(frozen=True)
class Config:
    data_dir: Path
    db_path: Path
    host: str
    port: int
    transcript_store: str  # hash_only | full
    max_body_bytes: int
    sse_timeout_s: int
    sse_poll_interval_s: float
    mock_latency_ms: int
    admin_key: str
    agent_key: str
    device_key: str
    cors_origin: str
    log_level: str
    allowed_hosts: tuple[str, ...] = ()
    allowed_origins: tuple[str, ...] = ()
    # 数据保留：0 表示关闭自动清理；单位天，按会话最后活跃时间计算。
    retention_days: int = 30
    retention_sweep_seconds: int = 3600
    # 模型出站：允许作为 Bearer 的环境变量白名单；是否允许私网地址。
    model_key_envs: tuple[str, ...] = ("OPENAI_API_KEY",)
    allow_private_model_urls: bool = False


def _env_list(name: str) -> tuple[str, ...]:
    raw, _, _ = _env_raw(name)
    if raw is None:
        raw = ""
    return tuple(part.strip().lower() for part in raw.split(",") if part.strip())


def _env_upper_list(name: str, default: tuple[str, ...]) -> tuple[str, ...]:
    raw, new_name, old_name = _env_raw(name)
    if raw is None or raw.strip() == "":
        return default
    items = tuple(part.strip() for part in raw.split(",") if part.strip())
    label = _env_label(new_name, old_name)
    for item in items:
        if not item.replace("_", "").isalnum() or not item.isupper() or item[0].isdigit():
            raise SystemExit(f"{label} 中的 {item!r} 不是合法的大写环境变量名")
        if item.startswith(("WORDSPIRIT_", "SKYDIVE_")):
            raise SystemExit(f"{label} 不能包含 WordSpirit/Skydive 自身密钥变量 {item}")
    return items


def _env_bool(name: str, default: bool) -> bool:
    raw, new_name, old_name = _env_raw(name)
    if raw is None or raw.strip() == "":
        return default
    value = raw.strip().lower()
    if value in {"1", "true", "yes", "on"}:
        return True
    if value in {"0", "false", "no", "off"}:
        return False
    raise SystemExit(
        f"环境变量 {_env_label(new_name, old_name)} 必须是布尔值（1/0, true/false）"
    )


def _env_text(name: str, default: str) -> str:
    raw, _, _ = _env_raw(name)
    return default if raw is None else raw


def load_config() -> Config:
    data_dir_value, _, _ = _env_raw("DATA_DIR")
    data_dir = resolve_data_dir(data_dir_value)

    db_value, _, _ = _env_raw("DB_PATH")
    if db_value is not None:
        db_path = Path(db_value).expanduser()
    else:
        # 新库名优先；尚未创建 wordspirit.db 时继续打开旧库，保证旧会话可读。
        db_path = data_dir / "wordspirit.db"
        legacy_db_path = data_dir / "skydive.db"
        try:
            new_db_size = db_path.stat().st_size if db_path.exists() else 0
            legacy_db_size = legacy_db_path.stat().st_size if legacy_db_path.exists() else 0
        except OSError:
            new_db_size, legacy_db_size = 0, 0
        if new_db_size == 0 and legacy_db_size > 0:
            db_path = legacy_db_path
    try:
        db_path.parent.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        raise SystemExit(
            f"无法创建数据库目录 {db_path.parent}：{exc}；请检查权限，或设置 "
            "WORDSPIRIT_DB_PATH（旧名 SKYDIVE_DB_PATH）"
        ) from exc

    transcript_store = _env_text("TRANSCRIPT_STORE", "hash_only").strip().lower()
    if transcript_store not in {"hash_only", "full"}:
        raise SystemExit(
            f"{_env_label('WORDSPIRIT_TRANSCRIPT_STORE', 'SKYDIVE_TRANSCRIPT_STORE')} "
            "只能是 hash_only 或 full"
        )

    retention_days = _env_int("RETENTION_DAYS", 30)
    if retention_days < 0:
        raise SystemExit(
            f"{_env_label('WORDSPIRIT_RETENTION_DAYS', 'SKYDIVE_RETENTION_DAYS')} "
            "不能为负；0 表示关闭自动清理"
        )
    sweep_seconds = _env_int("RETENTION_SWEEP_SECONDS", 3600)
    if sweep_seconds < 5:
        raise SystemExit(
            f"{_env_label('WORDSPIRIT_RETENTION_SWEEP_SECONDS', 'SKYDIVE_RETENTION_SWEEP_SECONDS')} "
            "不能小于 5"
        )

    admin_key = _env_text("ADMIN_KEY", "dev-admin-key")
    agent_key = _env_text("AGENT_KEY", "dev-agent-key")
    device_key = _env_text("DEVICE_KEY", "dev-device-key")
    for suffix, value in (
        ("ADMIN_KEY", admin_key),
        ("AGENT_KEY", agent_key),
        ("DEVICE_KEY", device_key),
    ):
        if len(value) < 8:
            raise SystemExit(
                f"{_env_label(f'WORDSPIRIT_{suffix}', f'SKYDIVE_{suffix}')} 至少 8 个字符"
            )

    return Config(
        data_dir=data_dir,
        db_path=db_path,
        host=_env_text("HOST", "127.0.0.1"),
        port=_env_int("PORT", 8787),
        transcript_store=transcript_store,
        max_body_bytes=_env_int("MAX_BODY_BYTES", 1_048_576),
        sse_timeout_s=_env_int("SSE_TIMEOUT_S", 30),
        sse_poll_interval_s=_env_float("SSE_POLL_INTERVAL_S", 0.4),
        mock_latency_ms=_env_int("MOCK_LATENCY_MS", 0),
        admin_key=admin_key,
        agent_key=agent_key,
        device_key=device_key,
        cors_origin=_env_text("CORS_ORIGIN", ""),
        log_level=_env_text("LOG_LEVEL", "INFO").upper(),
        allowed_hosts=_env_list("ALLOWED_HOSTS"),
        allowed_origins=_env_list("ALLOWED_ORIGINS"),
        retention_days=retention_days,
        retention_sweep_seconds=sweep_seconds,
        model_key_envs=_env_upper_list("MODEL_KEY_ENVS", ("OPENAI_API_KEY",)),
        allow_private_model_urls=_env_bool("ALLOW_PRIVATE_MODEL_URLS", False),
    )
