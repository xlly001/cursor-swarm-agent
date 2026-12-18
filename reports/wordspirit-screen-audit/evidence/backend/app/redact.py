"""输出脱敏：密钥、绝对路径与超长文本统一打码。

只用于“对外输出/落盘审计”的边界，不改变业务内部使用的原始值。
"""

from __future__ import annotations

import re
from typing import Any

MAX_TEXT = 4096
MAX_ITEMS = 50

_SECRET = "[REDACTED:secret]"
_PATH = "[REDACTED:path]"

# 运行期登记的真实密钥值（admin/agent/device key 等）。
# 模式匹配只能识别常见密钥格式；这里按“精确值”兜底，保证配置里的
# 密钥无论出现在导出、错误响应还是日志里都会被替换。
_SECRET_VALUES: set[str] = set()
_MIN_SECRET_LEN = 4


def register_secrets(*values: str | None) -> None:
    for value in values:
        if isinstance(value, str) and len(value) >= _MIN_SECRET_LEN:
            _SECRET_VALUES.add(value)


def clear_registered_secrets() -> None:
    """仅测试使用：避免不同用例之间的密钥登记相互影响。"""
    _SECRET_VALUES.clear()


def is_registered_secret(value: str) -> bool:
    return value in _SECRET_VALUES

_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (
        re.compile(r"(?i)(authorization\s*[:=]\s*bearer\s+)[A-Za-z0-9._~+/=-]{8,}"),
        r"\1" + _SECRET,
    ),
    (re.compile(r"(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{8,}"), _SECRET),
    (re.compile(r"(?<![A-Za-z0-9])ghp_[A-Za-z0-9]{20,}"), _SECRET),
    (re.compile(r"(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{20,}"), _SECRET),
    (re.compile(r"(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}"), _SECRET),
    (
        re.compile(r"eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}"),
        _SECRET,
    ),
    (
        re.compile(
            r"-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----",
            re.S,
        ),
        _SECRET,
    ),
    (re.compile(r"(https?://)[^/\s:@]+:[^/\s@]+@", re.I), r"\1[REDACTED]@"),
    (
        re.compile(
            r"(?<![\w.-])/(?:home|Users|root|etc|var|tmp|opt|srv|mnt|media|private|data|Library)"
            r"(?:/[^\s\"'`,;:)]*)?"
        ),
        _PATH,
    ),
    (re.compile(r"\b[A-Za-z]:\\[^\s\"'`,;]+"), _PATH),
    (re.compile(r"\\\\[^\s\"'`,;]+"), _PATH),
    (re.compile(r"(?<!\w)~/(?:[^\s\"'`,;:)]*)"), _PATH),
)


def redact_text(value: str, *, max_len: int = MAX_TEXT) -> str:
    text = str(value)
    original_len = len(text)
    if original_len > max_len * 2:
        text = text[: max_len * 2]
    # 先按登记的真实密钥值精确替换：模式匹配可能认不出自定义密钥。
    for secret in sorted(_SECRET_VALUES, key=len, reverse=True):
        if secret in text:
            text = text.replace(secret, _SECRET)
    for pattern, replacement in _PATTERNS:
        text = pattern.sub(replacement, text)
    if len(text) > max_len:
        text = text[:max_len] + f"…({original_len})"
    return text


def redact_obj(value: Any, *, depth: int = 0) -> Any:
    if depth > 8:
        return "[REDACTED:depth]"
    if isinstance(value, str):
        return redact_text(value)
    if isinstance(value, (int, float, bool)) or value is None:
        return value
    if isinstance(value, list):
        return [redact_obj(item, depth=depth + 1) for item in value[:MAX_ITEMS]]
    if isinstance(value, tuple):
        return [redact_obj(item, depth=depth + 1) for item in value[:MAX_ITEMS]]
    if isinstance(value, dict):
        return {
            str(key): redact_obj(item, depth=depth + 1)
            for key, item in list(value.items())[:MAX_ITEMS]
        }
    return redact_text(str(value))
