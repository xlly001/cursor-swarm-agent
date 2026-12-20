/** LLM endpoint 的 SSRF 边界与有界响应读取；仅使用 Node 内置模块。 */

import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import http from 'node:http';
import https from 'node:https';

const METADATA_HOSTS = new Set([
  'metadata', 'metadata.google.internal', 'metadata.google.internal.',
  'metadata.azure.com', 'metadata.tencentyun.com', 'metadata.aliyun.com',
  'instance-data', 'instance-data.ec2.internal', '169.254.169.254',
  'fd00:ec2::254'
]);
const BLOCKED_V4 = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4],
  ['240.0.0.0', 4]
];

function ipv4Bytes(ip) {
  return ip.split('.').map(Number);
}

function ipv6Hextets(ip) {
  const normalized = ip.toLowerCase().split('%')[0];
  if (normalized.includes('.')) {
    const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return null; // 映射地址由 classifyIp 递归按 IPv4 处理。
  }
  const [head, tail = ''] = normalized.split('::');
  const left = head ? head.split(':').filter(Boolean) : [];
  const right = tail ? tail.split(':').filter(Boolean) : [];
  const missing = 8 - left.length - right.length;
  if (missing < 0) return null;
  return [...left, ...Array(missing).fill('0'), ...right].map((part) => parseInt(part, 16));
}

function inCidrV6(ip, base, prefix) {
  const a = ipv6Hextets(ip);
  const b = ipv6Hextets(base);
  if (!a || !b || a.length !== 8 || b.length !== 8) return false;
  let remaining = prefix;
  for (let i = 0; i < 8; i += 1) {
    const bits = Math.max(0, Math.min(16, remaining));
    const mask = bits === 0 ? 0 : (0xffff << (16 - bits)) & 0xffff;
    if ((a[i] & mask) !== (b[i] & mask)) return false;
    remaining -= 16;
  }
  return true;
}

function inCidrV4(ip, base, prefix) {
  const a = ipv4Bytes(ip);
  const b = ipv4Bytes(base);
  let remaining = prefix;
  for (let i = 0; i < 4; i += 1) {
    const bits = Math.max(0, Math.min(8, remaining));
    const mask = bits === 0 ? 0 : (0xff << (8 - bits)) & 0xff;
    if ((a[i] & mask) !== (b[i] & mask)) return false;
    remaining -= 8;
  }
  return true;
}

export function classifyIp(ip) {
  const version = isIP(ip);
  if (version === 4) {
    if (inCidrV4(ip, '127.0.0.0', 8)) return 'loopback';
    if (BLOCKED_V4.some(([base, prefix]) => inCidrV4(ip, base, prefix))) return 'blocked';
    return 'public';
  }
  if (version === 6) {
    const normalized = ip.toLowerCase().split('%')[0];
    const hextetsForLoopback = ipv6Hextets(normalized);
    if (hextetsForLoopback && hextetsForLoopback.every((part, index) => part === (index === 7 ? 1 : 0))) {
      return 'loopback';
    }
    const hextets = ipv6Hextets(normalized);
    if (hextets && hextets.slice(0, 5).every((part) => part === 0)
      && (hextets[5] === 0 || hextets[5] === 0xffff)) {
      // ::/96 兼容地址整体禁用；::ffff:a.b.c.d 的十六进制写法按 IPv4 分类。
      if (hextets[5] === 0) return 'blocked';
      const v4 = [hextets[6] >> 8, hextets[6] & 0xff, hextets[7] >> 8, hextets[7] & 0xff].join('.');
      return classifyIp(v4);
    }
    if (normalized === '::' || inCidrV6(normalized, 'fe80::', 10)
      || normalized.startsWith('fc') || normalized.startsWith('fd')
      || normalized.startsWith('ff') || normalized.startsWith('::ffff:169.254.')
      || normalized.startsWith('::ffff:127.') || normalized.startsWith('::ffff:10.')
      || normalized.startsWith('::ffff:192.168.')) return 'blocked';
    // IPv4-mapped 地址必须按 IPv4 规则复核，不能绕过 RFC1918。
    const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return classifyIp(mapped[1]);
    return 'public';
  }
  return 'blocked';
}

export class EndpointSecurityError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'EndpointSecurityError';
    this.code = code;
  }
}

export function isLoopbackEndpointHost(host) {
  const normalized = String(host || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (normalized === 'localhost' || normalized.endsWith('.localhost')) return true;
  return isIP(normalized) ? classifyIp(normalized) === 'loopback' : false;
}

export function assertSafeEndpointUrl(value, {
  allowLoopback = false,
  allowInsecureHttp = allowLoopback
} = {}) {
  let url;
  try { url = value instanceof URL ? new URL(value.toString()) : new URL(value); } catch {
    throw new EndpointSecurityError('LLM_ENDPOINT_INVALID', 'endpoint 不是合法 URL');
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new EndpointSecurityError('LLM_ENDPOINT_PROTOCOL_BLOCKED', 'endpoint 只允许 HTTPS，或显式允许的 loopback HTTP');
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (METADATA_HOSTS.has(host) || host.endsWith('.metadata.google.internal')) {
    throw new EndpointSecurityError('LLM_ENDPOINT_METADATA_BLOCKED', '拒绝云元数据主机名');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new EndpointSecurityError('LLM_ENDPOINT_INVALID', 'endpoint 不得包含凭据、查询或片段');
  }
  const kind = isIP(host) ? classifyIp(host) : 'hostname';
  const loopback = isLoopbackEndpointHost(host);
  // 0.2.6：loopback 对 HTTPS 也默认阻断；不能因为协议是 HTTPS 就视为公网。
  if (loopback && !allowLoopback) {
    throw new EndpointSecurityError(
      'LLM_ENDPOINT_ADDRESS_BLOCKED',
      'loopback/localhost 默认阻断；仅本地模型可显式设置 WORDSPIRIT_LLM_ALLOW_LOOPBACK=1'
    );
  }
  if (url.protocol === 'http:' && (!allowInsecureHttp || !loopback)) {
    throw new EndpointSecurityError('LLM_ENDPOINT_HTTP_BLOCKED', 'HTTP 仅允许显式开关下的 loopback');
  }
  if (kind === 'blocked') {
    throw new EndpointSecurityError('LLM_ENDPOINT_ADDRESS_BLOCKED', 'endpoint 地址属于禁止网段');
  }
  return url;
}

export async function resolveAndVerifyEndpoint(url, options = {}) {
  const parsed = assertSafeEndpointUrl(url, options);
  url = parsed;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) {
    const kind = classifyIp(host);
    if (kind === 'blocked' || (kind === 'loopback' && !options.allowLoopback)) {
      throw new EndpointSecurityError('LLM_ENDPOINT_ADDRESS_BLOCKED', '禁止的 endpoint IP');
    }
    return [{ address: host, family: isIP(host) }];
  }
  let records;
  try {
    const lookup = options.lookupImpl || dnsLookup;
    records = await lookup(host, { all: true, verbatim: true });
  } catch (error) {
    if (error instanceof EndpointSecurityError) throw error;
    throw new EndpointSecurityError('LLM_ENDPOINT_DNS_FAILED', 'endpoint DNS 解析失败');
  }
  if (!records.length) {
    throw new EndpointSecurityError('LLM_ENDPOINT_DNS_BLOCKED', 'DNS 没有返回可用地址');
  }
  for (const { address } of records) {
    const kind = classifyIp(address);
    if (kind === 'loopback' && !options.allowLoopback) {
      throw new EndpointSecurityError(
        'LLM_ENDPOINT_ADDRESS_BLOCKED',
        'DNS 解析到 loopback；默认阻断，仅本地模型可显式放行'
      );
    }
    if (kind === 'blocked') {
      throw new EndpointSecurityError('LLM_ENDPOINT_DNS_BLOCKED', 'DNS 返回了禁止地址');
    }
  }
  return records;
}

function readBounded(response, limit, controller) {
  return new Promise((resolve, reject) => {
    const declared = Number(response.headers?.['content-length'] || 0);
    if (declared > limit) {
      response.destroy?.();
      reject(new EndpointSecurityError('LLM_RESPONSE_TOO_LARGE', `响应超过 ${limit} 字节`));
      return;
    }
    const chunks = [];
    let total = 0;
    response.on('data', (chunk) => {
      total += chunk.length;
      if (total > limit) {
        controller.abort();
        response.destroy?.();
        reject(new EndpointSecurityError('LLM_RESPONSE_TOO_LARGE', `响应超过 ${limit} 字节`));
      } else chunks.push(chunk);
    });
    response.on('end', () => { if (total <= limit) resolve(Buffer.concat(chunks)); });
    response.on('error', (error) => {
      if (error instanceof EndpointSecurityError) reject(error);
      else reject(Object.assign(new Error('LLM_RESPONSE_READ_FAILED'), { code: 'LLM_RESPONSE_READ_FAILED', cause: error }));
    });
  });
}

/** 自定义 fetch 兼容层：DNS 预检、固定连接地址、禁重定向、8 MiB 实际上限。 */
export async function secureFetch(rawUrl, init = {}, options = {}) {
  const maxResponseBytes = options.maxResponseBytes ?? 8 * 1024 * 1024;
  const url = new URL(rawUrl);
  const records = await resolveAndVerifyEndpoint(url, options);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 30000);
  const onAbort = () => controller.abort();
  init.signal?.addEventListener?.('abort', onAbort, { once: true });
  let settled = false;
  try {
    for (const record of records) {
      if (settled) break;
      const result = await new Promise((resolve, reject) => {
        const transport = url.protocol === 'https:' ? https : http;
        const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
        const request = transport.request({
          protocol: url.protocol,
          hostname: url.hostname.replace(/^\[|\]$/g, ''),
          port,
          path: `${url.pathname}${url.search}`,
          method: init.method || 'GET',
          headers: init.headers || {},
          // 固定到已校验的 A/AAAA；TLS servername/host 仍是原始主机名。
          lookup: (_hostname, _opts, cb) => cb(null, record.address, record.family),
          servername: url.hostname.replace(/^\[|\]$/g, ''),
          // 仅接受调用方显式提供的 CA  Bundle；不提供关闭证书校验的选项。
          ...(options.ca ? { ca: options.ca } : {}),
          signal: controller.signal
        }, (response) => {
          const status = response.statusCode || 0;
          const headers = response.headers || {};
          if (status >= 300 && status < 400) {
            response.resume();
            reject(new EndpointSecurityError('LLM_REDIRECT_BLOCKED', '禁止跟随模型 endpoint 重定向'));
            return;
          }
          const chunks = [];
          let total = 0;
          let tooLarge = false;
          response.on('data', (chunk) => {
            total += chunk.length;
            if (total > maxResponseBytes) {
              tooLarge = true;
              controller.abort();
              request.destroy();
              response.destroy();
              reject(new EndpointSecurityError('LLM_RESPONSE_TOO_LARGE', `响应超过 ${maxResponseBytes} 字节`));
            } else if (!tooLarge) chunks.push(chunk);
          });
          response.on('end', () => {
            if (tooLarge) return;
            const body = Buffer.concat(chunks);
            resolve({
              ok: status >= 200 && status < 300,
              status,
              headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
              bytes: body.length,
              async json() { return JSON.parse(body.toString('utf8')); },
              async text() { return body.toString('utf8'); }
            });
          });
          response.on('error', (error) => {
            if (tooLarge) return;
            reject(Object.assign(new Error('LLM_RESPONSE_READ_FAILED'), { code: 'LLM_RESPONSE_READ_FAILED', cause: error }));
          });
        });
        request.on('error', (error) => {
          if (error instanceof EndpointSecurityError || error?.code === 'LLM_REDIRECT_BLOCKED'
            || error?.code === 'LLM_RESPONSE_TOO_LARGE') {
            reject(error);
            return;
          }
          if (controller.signal.aborted && init.signal?.aborted) {
            reject(Object.assign(new Error('LLM_REQUEST_ABORTED'), { code: 'LLM_REQUEST_ABORTED' }));
          } else if (controller.signal.aborted) {
            reject(Object.assign(new Error('LLM_TIMEOUT'), { code: 'LLM_TIMEOUT' }));
          } else reject(error);
        });
        request.setTimeout(options.timeoutMs ?? 30000, () => {
          const err = new Error('LLM_TIMEOUT');
          err.code = 'LLM_TIMEOUT';
          request.destroy(err);
        });
        if (init.body) request.write(init.body);
        request.end();
      });
      settled = true;
      return result;
    }
    throw new EndpointSecurityError('LLM_CONNECTION_FAILED', 'endpoint 所有解析地址均不可连接');
  } finally {
    clearTimeout(timer);
    init.signal?.removeEventListener?.('abort', onAbort);
  }
}

export { readBounded };
