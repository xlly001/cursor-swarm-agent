#!/usr/bin/env node
/**
 * stdio MCP 桥：把宿主（Claude Desktop / Cursor / 自研客户端）的 stdio JSON-RPC
 * 转给本地 HTTP 桥接服务，并把服务端事件回流到 stdout。
 *
 * 纪律：stdout 只允许出现 JSON-RPC 报文，任何日志一律走 stderr，否则宿主会解析失败。
 *
 * 用法：
 *   node bin/mcp-stdio.mjs [--url http://127.0.0.1:4590] [--token <token>] [--no-stream]
 */

import { createInterface } from 'node:readline';
import { envValue, reportEnvConflicts } from '../src/compat.mjs';

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    if (key === 'no-stream') {
      args.stream = false;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) continue;
    args[key] = value;
    i += 1;
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
reportEnvConflicts();
const baseUrl = (args.url ?? envValue('URL') ?? 'http://127.0.0.1:4590').replace(/\/+$/, '');
const token = args.token ?? envValue('TOKEN') ?? null;
const streamEnabled = args.stream !== false;

const log = (...parts) => process.stderr.write(`[mcp-stdio] ${parts.join(' ')}\n`);
const emit = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

let sessionId = null;
let streamAbort = null;
let serverRequestSeq = 0;
const pendingConfirms = new Map();

function headers() {
  const out = { 'content-type': 'application/json' };
  if (token) out.authorization = `Bearer ${token}`;
  return out;
}

function withBoundSession(message) {
  if (!sessionId || !message || typeof message !== 'object' || Array.isArray(message)) return message;
  if (message.method === 'tools/call') {
    const args = message.params?.arguments;
    if (args && typeof args === 'object' && !Array.isArray(args) && args.sessionId === undefined) {
      return {
        ...message,
        params: { ...message.params, arguments: { ...args, sessionId } }
      };
    }
  }
  if (message.method === 'confirm.respond' && message.params?.sessionId === undefined) {
    return { ...message, params: { ...message.params, sessionId } };
  }
  return message;
}

function bindMessage(message) {
  return Array.isArray(message) ? message.map((item) => withBoundSession(item)) : withBoundSession(message);
}

async function callRpc(message) {
  const response = await fetch(`${baseUrl}/rpc`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify(bindMessage(message))
  });
  if (response.status === 204) return null;
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`桥接服务返回了非 JSON 响应（HTTP ${response.status}）`);
  }
}

/** 建立默认会话，供工具调用共享；顺便拿到事件流地址。 */
async function ensureSession() {
  if (sessionId) return sessionId;
  const response = await callRpc({
    jsonrpc: '2.0',
    id: `bridge-init-${Date.now()}`,
    method: 'session.create',
    params: { locale: 'zh-CN' }
  });
  sessionId = response?.result?.sessionId ?? null;
  if (sessionId && streamEnabled) void startStream();
  return sessionId;
}

async function startStream() {
  if (!sessionId || streamAbort) return;
  const controller = new AbortController();
  streamAbort = controller;
  try {
    const response = await fetch(`${baseUrl}/events?sessionId=${encodeURIComponent(sessionId)}`, {
      headers: { accept: 'text/event-stream' },
      signal: controller.signal
    });
    if (!response.ok || !response.body) return;
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let index = buffer.indexOf('\n\n');
      while (index !== -1) {
        const frame = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        index = buffer.indexOf('\n\n');
        const data = frame
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trim())
          .join('');
        if (!data) continue;
        let message;
        try {
          message = JSON.parse(data);
        } catch {
          continue;
        }
        forwardServerMessage(message);
      }
    }
  } catch (err) {
    if (err?.name !== 'AbortError') log('事件流中断:', err?.message ?? String(err));
  } finally {
    streamAbort = null;
  }
}

/**
 * 会话事件 → stdio。
 * `confirm.request` 转成真正的 JSON-RPC 服务端请求，宿主可以直接用 response 应答，
 * 应答再翻译成 `confirm.respond`。其余事件按通知原样转发。
 */
function forwardServerMessage(message) {
  if (message.method === 'confirm.request') {
    const id = `confirm-${++serverRequestSeq}`;
    pendingConfirms.set(id, message.params.confirmId);
    emit({ jsonrpc: '2.0', id, method: 'confirm/request', params: message.params });
    return;
  }
  if (message.method === 'bridge.ready' || message.method === 'session.created') return;
  if (message.jsonrpc === '2.0' && typeof message.method === 'string') emit(message);
}

async function handleLine(line) {
  const text = line.trim();
  if (!text) return;

  let message;
  try {
    message = JSON.parse(text);
  } catch {
    emit({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }

  const messages = Array.isArray(message) ? message : [message];
  for (const item of messages) {
    const hasId = item && Object.prototype.hasOwnProperty.call(item, 'id');
    const isResponse = item && item.method === undefined && (item.result !== undefined || item.error !== undefined);

    if (isResponse) {
      const confirmId = pendingConfirms.get(item.id);
      if (confirmId) {
        pendingConfirms.delete(item.id);
        const approved = item.result?.approved === true;
        await callRpc({
          jsonrpc: '2.0',
          id: `confirm-${Date.now()}`,
          method: 'confirm.respond',
          params: { confirmId, approved, reason: approved ? 'stdio_approved' : 'stdio_denied' }
        }).catch((err) => log('confirm.respond 失败:', err?.message ?? String(err)));
      }
      continue;
    }

    if (!hasId) {
      await callRpc(item).catch((err) => log('通知转发失败:', err?.message ?? String(err)));
      if (item?.method === 'initialize') await ensureSession();
      continue;
    }

    try {
      if (item.method !== 'initialize' && item.method !== 'session.create') await ensureSession();
      const response = await callRpc(item);
      if (Array.isArray(response)) {
        for (const entry of response) emit(entry);
      } else if (response) {
        emit(response);
      } else {
        emit({ jsonrpc: '2.0', id: item.id, result: {} });
      }
      if (item.method === 'initialize') await ensureSession();
      if (
        (item.method === 'tools/call' && ['session_close', 'session.close'].includes(item.params?.name)) ||
        item.method === 'session.close'
      ) {
        sessionId = null;
      }
    } catch (err) {
      emit({
        jsonrpc: '2.0',
        id: item.id,
        error: { code: -32603, message: `桥接服务不可达：${err?.message ?? String(err)}` }
      });
    }
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let queue = Promise.resolve();
rl.on('line', (line) => {
  queue = queue.then(() => handleLine(line)).catch((err) => log('处理失败:', err?.message ?? String(err)));
});
rl.on('close', () => {
  queue.finally(() => {
    streamAbort?.abort();
    setTimeout(() => process.exit(0), 20).unref?.();
  });
});

log(`已连接 ${baseUrl}${streamEnabled ? '（事件流已开启）' : ''}`);
