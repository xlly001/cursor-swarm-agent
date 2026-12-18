/**
 * 安全边界工具：输出脱敏、Host/Origin 校验。
 *
 * 脱敏只用于“对外输出 / 落盘审计”，不改变业务内部使用的原始值。
 */

const MAX_TEXT = 4096;
const MAX_ITEMS = 50;
const SECRET = '[REDACTED:secret]';
const PATH = '[REDACTED:path]';

const PATTERNS = [
  [/(authorization\s*[:=]\s*bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, `$1${SECRET}`],
  [/(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{8,}/g, SECRET],
  [/(?<![A-Za-z0-9])ghp_[A-Za-z0-9]{20,}/g, SECRET],
  [/(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{20,}/g, SECRET],
  [/(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}/g, SECRET],
  [/eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, SECRET],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, SECRET],
  [/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, (match, scheme) => `${scheme}[REDACTED]@`],
  [
    /(?<![\w.-])\/(?:home|Users|root|etc|var|tmp|opt|srv|mnt|media|private|data|Library)(?:\/[^\s"'`,;:)]*)?/g,
    PATH
  ],
  [/\b[A-Za-z]:\\[^\s"'`,;]+/g, PATH],
  [/\\\\[^\s"'`,;]+/g, PATH],
  [/(?<!\w)~\/[^\s"'`,;:)]*/g, PATH]
];

export function redactText(value, { maxLength = MAX_TEXT } = {}) {
  let text = String(value ?? '');
  const originalLength = text.length;
  if (originalLength > maxLength * 2) text = text.slice(0, maxLength * 2);
  for (const [pattern, replacement] of PATTERNS) {
    text = text.replace(pattern, replacement);
  }
  if (text.length > maxLength) text = `${text.slice(0, maxLength)}…(${originalLength})`;
  return text;
}

export function redactValue(value, depth = 0) {
  if (depth > 8) return '[REDACTED:depth]';
  if (typeof value === 'string') return redactText(value);
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.slice(0, MAX_ITEMS).map((item) => redactValue(item, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value).slice(0, MAX_ITEMS)) {
      out[key] = redactValue(item, depth + 1);
    }
    return out;
  }
  return redactText(String(value));
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);

function hostnameOf(value) {
  try {
    return new URL(value).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return '';
  }
}

export function hostAllowed(hostHeader, { allowHosts = [] } = {}) {
  if (!hostHeader) return false;
  let hostname = '';
  try {
    hostname = new URL(`http://${hostHeader}`).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return false;
  }
  if (LOOPBACK.has(hostname)) return true;
  return allowHosts.map((item) => String(item).toLowerCase()).includes(hostname);
}

export function originAllowed(origin, { allowOrigins = [] } = {}) {
  if (!origin) return true;
  if (origin === 'null') return false;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (LOOPBACK.has(parsed.hostname.toLowerCase().replace(/^\[|\]$/g, ''))) return true;
  const normalized = `${parsed.protocol}//${parsed.host}`.toLowerCase().replace(/\/$/, '');
  return allowOrigins.map((item) => String(item).toLowerCase().replace(/\/$/, '')).includes(normalized);
}

export function parseList(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  return String(value)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

export function isJsonRequest(req) {
  const raw = String(req.headers['content-type'] ?? '');
  return raw.split(';')[0].trim().toLowerCase() === 'application/json';
}

export { hostnameOf };
