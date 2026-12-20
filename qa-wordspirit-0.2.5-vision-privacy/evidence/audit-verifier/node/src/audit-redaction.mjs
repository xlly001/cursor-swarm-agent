/** 审计第二道防线：敏感字段与常见密钥形态脱敏。 */

const SECRET_KEY = /(?:api[_-]?key|authorization|bearer|password|passwd|secret|access[_-]?token|refresh[_-]?token|private[_-]?key|cookie)/i;

export function redactAuditData(value, key = '') {
  if (value === null || value === undefined) return value;
  if (SECRET_KEY.test(key)) return '[REDACTED]';
  if (typeof value === 'string') {
    return value
      .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
      .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED]')
      .slice(0, 512);
  }
  if (Array.isArray(value)) return value.slice(0, 40).map((item) => redactAuditData(item));
  if (typeof value === 'object') {
    const out = {};
    for (const [childKey, child] of Object.entries(value)) {
      if (['jpeg', 'rgba', 'image', 'dataUrl', 'base64'].includes(childKey)) continue;
      out[childKey] = redactAuditData(child, childKey);
    }
    return out;
  }
  return value;
}
