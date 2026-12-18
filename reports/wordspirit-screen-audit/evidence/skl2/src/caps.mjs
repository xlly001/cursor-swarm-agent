/**
 * 能力位与协商。
 *
 * 规则（见 SPEC.md §4）：
 * 1. welcome.caps 是宿主能力全集；客户端只可使用其中为真的能力。
 * 2. hello.caps 是客户端自报子集，宿主按交集选择路径（例如 partials=false 时不发 asr.partial）。
 * 3. welcome.frames = 宿主可下发帧与 hello.accept 的交集（welcome 恒在列）。
 * 4. 无协议交集 → version_mismatch；无帧交集不算错误，只退化为最小连接。
 */

import { PROTOCOL_ID } from './protocol-id.mjs';

export const HOST_CAPS = Object.freeze({
  audio: { streaming: true, codecs: ['pcm_s16le'], maxFps: 50 },
  screen: { uiTree: true, ocr: false, pixels: false, multiMonitor: false },
  asr: { streaming: true, partials: true, languages: ['zh-CN', 'en-US'], offline: true },
  vision: { frames: false, fps: 0 },
  action: {
    kinds: ['focus', 'set_value', 'invoke', 'click', 'type_text', 'press_key', 'scroll', 'open_uri'],
    requiresApproval: ['medium', 'high']
  },
  audit: { hashChain: true, export: ['jsonl'] }
});

export const HOST_LIMITS = Object.freeze({
  maxFrameBytes: 65536,
  maxBinaryFrameBytes: 5120,
  heartbeatMs: 12000,
  maxClockSkewMs: 5000,
  idempotencyWindowMs: 300000,
  maxQueueDepth: 64,
  approvalTtlMs: 30000,
  rate: { framesPerSec: 200, burst: 400 }
});

export const HOST_EMITTABLE_FRAMES = Object.freeze([
  'welcome',
  'asr.partial',
  'asr.final',
  'plan.proposal',
  'action.awaiting_approval',
  'action.result',
  'error',
  'stopped'
]);

/**
 * 版本协商：hello.protocols 缺省视为 ['skl/2']。
 * @param {{payload?: {protocols?: string[]}}} helloFrame
 */
export function negotiateVersion(helloFrame) {
  const declared = helloFrame?.payload?.protocols;
  const protocols = Array.isArray(declared) && declared.length > 0 ? declared : [PROTOCOL_ID];
  if (!protocols.includes(PROTOCOL_ID)) {
    return {
      ok: false,
      code: 'version_mismatch',
      detail: `客户端支持 ${protocols.join(',')}，宿主仅支持 ${PROTOCOL_ID}`,
      params: { supported: protocols.join(','), host: PROTOCOL_ID }
    };
  }
  return { ok: true, protocol: PROTOCOL_ID, clientProtocols: protocols };
}

/**
 * 帧协商：返回宿主本次连接可以下发的帧类型。
 */
export function negotiateFrames(accept, hostFrames = HOST_EMITTABLE_FRAMES) {
  const accepted = new Set(Array.isArray(accept) ? accept : []);
  const frames = hostFrames.filter((type) => accepted.has(type));
  if (!frames.includes('welcome')) frames.unshift('welcome');
  return frames;
}

/**
 * 客户端是否允许某项能力。
 * 缺省（未声明）视为允许，避免旧客户端被新能力位误伤。
 */
export function clientAllows(clientCaps, group, key, fallback = true) {
  if (!clientCaps || typeof clientCaps !== 'object') return fallback;
  const bucket = clientCaps[group];
  if (!bucket || typeof bucket !== 'object') return fallback;
  const value = bucket[key];
  if (typeof value === 'boolean') return value;
  return fallback;
}

/**
 * 深合并宿主能力与客户端能力（客户端明确给出的布尔位覆盖宿主）。
 * 用于 welcome 里向客户端展示「本次链路实际可用」的能力视图。
 */
export function intersectCaps(hostCaps, clientCaps, depth = 0) {
  if (depth > 3 || !clientCaps || typeof clientCaps !== 'object') return hostCaps;
  const merged = Array.isArray(hostCaps) ? hostCaps.slice() : { ...hostCaps };
  for (const [key, value] of Object.entries(clientCaps)) {
    if (typeof value === 'boolean' && typeof merged[key] === 'boolean') {
      merged[key] = merged[key] && value;
    } else if (Array.isArray(value) && Array.isArray(merged[key])) {
      merged[key] = merged[key].filter((item) => value.includes(item));
    } else if (value && typeof value === 'object' && merged[key] && typeof merged[key] === 'object') {
      merged[key] = intersectCaps(merged[key], value, depth + 1);
    }
  }
  return merged;
}
