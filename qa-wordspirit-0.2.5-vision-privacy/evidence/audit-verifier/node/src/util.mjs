/**
 * 通用工具：ID、稳定序列化、哈希、可取消等待。
 */

import { createHash, randomBytes } from 'node:crypto';

const REDACTED_SECRET = '[REDACTED:secret]';
const REDACTED_PATH = '[REDACTED:path]';
const MAX_REDACT_DEPTH = 12;
const MAX_EMBEDDED_JSON_LENGTH = 262144;
const MAX_REDACT_KEYS = 200;
const MAX_REDACT_ITEMS = 200;

const SENSITIVE_KEY = /(?:^|_)(?:tokens?|secrets?|passwords?|passwds?|authorization|cookies?|api_?keys?|access_?keys?|private_?keys?|credentials?)(?:$|_)/;
const SENSITIVE_ID_KEY = /(?:^|_)(?:confirm_?ids?|ticket_?ids?|evidence_?ids?|action_?digests?|fingerprints?)$/;

function normalizedKey(key) {
  return String(key)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .toLowerCase();
}

const SECRET_PATTERNS = [
  [/(authorization\s*[:=]\s*bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, `$1${REDACTED_SECRET}`],
  [/((?:token|secret|password|passwd|api[_-]?key)\s*["']?\s*[:=]\s*["']?)[^"'\s,}]+/gi, `$1${REDACTED_SECRET}`],
  [/(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{8,}/g, REDACTED_SECRET],
  [/(?<![A-Za-z0-9])ghp_[A-Za-z0-9]{20,}/g, REDACTED_SECRET],
  [/(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{20,}/g, REDACTED_SECRET],
  [/(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}/g, REDACTED_SECRET],
  [/eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, REDACTED_SECRET],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, REDACTED_SECRET],
  [/(?<![A-Za-z0-9])tkt_[A-Za-z0-9_-]{8,}/g, REDACTED_SECRET],
  [/(?<![A-Za-z0-9])cfm_[A-Za-z0-9_-]{8,}/g, REDACTED_SECRET],
  [/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, (match, scheme) => `${scheme}[REDACTED]@`],
  [
    /(?<![\w.-])\/(?:home|Users|root|etc|var|tmp|opt|srv|mnt|media|private|data|Library)(?:\/[^\s"'`,;:)]*)?/g,
    REDACTED_PATH
  ],
  [/\b[A-Za-z]:\\[^\s"'`,;]+/g, REDACTED_PATH],
  [/\\\\[^\s"'`,;]+/g, REDACTED_PATH],
  [/(?<!\w)~\/[^\s"'`,;:)]*/g, REDACTED_PATH]
];

function limitRedactedText(out, originalLength, maxLength) {
  if (!maxLength || out.length <= maxLength) return out;
  return `${out.slice(0, maxLength)}…(${originalLength})`;
}

function redactPlainText(text, maxLength = null) {
  let out = String(text ?? '');
  const originalLength = out.length;
  // 与旧 security.redactText 一致：超长原文先截断，避免对超大字符串跑全部正则。
  if (maxLength && originalLength > maxLength * 2) out = out.slice(0, maxLength * 2);
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
  return limitRedactedText(out, originalLength, maxLength);
}

function parseJsonContainer(text) {
  const trimmed = text.trim();
  if (trimmed.length < 2 || trimmed.length > MAX_EMBEDDED_JSON_LENGTH) return null;
  const first = trimmed[0];
  const last = trimmed.at(-1);
  if (!((first === '{' && last === '}') || (first === '[' && last === ']') || (first === '"' && last === '"'))) return null;
  try {
    const parsed = JSON.parse(trimmed);
    // JSON 字符串字面量也要继续解：它可能是再次转义的对象/数组。
    return parsed !== null && (typeof parsed === 'object' || typeof parsed === 'string') ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 递归脱敏：除对象键与字符串中的凭证外，还解析字符串里的 JSON（含多层转义）。
 * 解析成功的 JSON 重新序列化，因此 content[0].text 与结构化字段不会绕过同一规则。
 */
export function redactDeep(value, depth = 0, seen = new WeakSet(), options = {}) {
  const maxDepth = options.maxDepth ?? MAX_REDACT_DEPTH;
  const maxItems = options.maxItems ?? MAX_REDACT_ITEMS;
  const maxKeys = options.maxKeys ?? MAX_REDACT_KEYS;
  const maxTextLength = options.maxTextLength ?? null;
  if (depth > maxDepth) return '[REDACTED:depth]';
  if (typeof value === 'string') {
    const embedded = parseJsonContainer(value);
    if (embedded !== null) return JSON.stringify(redactDeep(embedded, depth + 1, seen, options));
    return redactPlainText(value, maxTextLength);
  }
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value !== 'object') return redactPlainText(String(value), maxTextLength);
  if (seen.has(value)) return '[REDACTED:circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.slice(0, maxItems).map((item) => redactDeep(item, depth + 1, seen, options));
    }
    const out = {};
    for (const [key, item] of Object.entries(value).slice(0, maxKeys)) {
      const normalized = normalizedKey(key);
      out[key] = SENSITIVE_KEY.test(normalized) || SENSITIVE_ID_KEY.test(normalized)
        ? REDACTED_SECRET
        : redactDeep(item, depth + 1, seen, options);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function isActionRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && typeof value.actionId === 'string' && typeof value.status === 'string';
}

/** 仅恢复动作记录上的 confirmId；任意嵌套元数据中的同名字段不恢复。 */
function restoreActionConfirmIds(source, target, depth = 0, seen = new WeakSet()) {
  if (depth > MAX_REDACT_DEPTH || !source || typeof source !== 'object' || !target || typeof target !== 'object') return;
  if (seen.has(source)) return;
  seen.add(source);
  if (isActionRecord(source) && typeof source.confirmId === 'string') target.confirmId = source.confirmId;
  try {
    if (Array.isArray(source) && Array.isArray(target)) {
      for (let i = 0; i < target.length; i += 1) restoreActionConfirmIds(source[i], target[i], depth + 1, seen);
      return;
    }
    for (const key of Object.keys(target)) restoreActionConfirmIds(source[key], target[key], depth + 1, seen);
  } finally {
    seen.delete(source);
  }
}

/**
 * MCP 工具信封与审计/普通展示不同：少量字段是后续协议调用必须原样回传的绑定值。
 * 仅在明确的结果形状与顶层恢复，不能按字段名全局放行。
 * M1 的无 token HTTP 外层仍会把 confirmId 统一替换为 cfm_redacted；有 token 时保留原值。
 */
export function redactToolPayload(payload) {
  const redacted = redactDeep(payload);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !redacted || typeof redacted !== 'object') {
    return redacted;
  }
  if (typeof payload.previewId === 'string' && typeof payload.ticketId === 'string') {
    redacted.ticketId = payload.ticketId;
  }
  if (typeof payload.confirmed === 'boolean' && typeof payload.confirmId === 'string') {
    redacted.confirmId = payload.confirmId;
  }
  const isContextResult = payload.context !== null && typeof payload.context === 'object';
  if ((isContextResult || typeof payload.previewId === 'string') && typeof payload.fingerprint === 'string') {
    redacted.fingerprint = payload.fingerprint;
  }
  restoreActionConfirmIds(payload, redacted);
  return redacted;
}

export const now = () => Date.now();

export function newId(prefix = 'id', bytes = 9) {
  return `${prefix}_${randomBytes(bytes).toString('base64url')}`;
}

/** 递归排序 key 的 JSON，保证哈希与快照稳定。 */
export function stableJson(value) {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item) ?? 'null').join(',')}]`;
  const keys = Object.keys(value).sort().filter((key) => value[key] !== undefined);
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(',')}}`;
}

export function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 单播延迟对象，供队列/确认复用。 */
export class Deferred {
  constructor() {
    this.settled = false;
    this.promise = new Promise((resolve, reject) => {
      this.resolve = (value) => {
        if (this.settled) return;
        this.settled = true;
        resolve(value);
      };
      this.reject = (err) => {
        if (this.settled) return;
        this.settled = true;
        reject(err);
      };
    });
  }
}

/** 读取可选的 JSON 请求体，带体积上限。 */
export async function readJsonBody(req, limitBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limitBytes) {
      const err = new Error('request body too large');
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  if (size === 0) return undefined;
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(text);
  } catch {
    const err = new Error('invalid JSON body');
    err.statusCode = 400;
    throw err;
  }
}
