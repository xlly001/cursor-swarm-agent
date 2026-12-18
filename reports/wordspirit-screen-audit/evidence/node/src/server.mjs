/**
 * HTTP / WebSocket / SSE 传输层。
 *
 * 端点：
 *   POST /rpc     JSON-RPC 2.0（单条或批量）
 *   POST /mcp     MCP Streamable HTTP（支持 text/event-stream 流式响应）
 *   GET  /mcp     服务端→客户端 SSE 通道（确认请求等）
 *   GET  /events  会话遥测 SSE（asr.partial / llm.delta / queue.action ...）
 *   GET  /audit   哈希链审计查询；GET /audit/verify 校验
 *   GET  /health  存活与概要；GET /metrics 运行指标
 *   WS   /ws      JSON-RPC 双向 + 二进制 PCM16 音频上行
 */

import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { attachWebSocket } from './ws.mjs';
import { BridgeService } from './service.mjs';
import { MobileLink } from './mobile.mjs';
import { ErrorCodes, RpcError } from './errors.mjs';
import { newId, readJsonBody } from './util.mjs';
import { SERVER_NAME, SERVER_VERSION } from './mcp.mjs';
import { envValue, reportEnvConflicts } from './compat.mjs';
import {
  hostAllowed,
  isJsonRequest,
  originAllowed,
  parseList,
  redactValue
} from './security.mjs';

const DEFAULT_PORT = 4590;
const DEFAULT_HOST = '127.0.0.1';
const MAX_BODY_BYTES = 4 * 1024 * 1024;

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders
  });
  res.end(body);
}

/** 跨会话归属拒绝在 HTTP 入口统一映射为 403（JSON-RPC 仍带 -32009 业务码）。 */
function responseStatus(response) {
  const items = Array.isArray(response) ? response : [response];
  return items.some((item) => item?.error?.code === ErrorCodes.CROSS_SESSION_DENIED) ? 403 : 200;
}

function sseHead(res, extraHeaders = {}) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    ...extraHeaders
  });
  res.write(': connected\n\n');
}

function writeSse(res, event, data) {
  if (res.writableEnded) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function corsHeaders(req, allowedOrigins) {
  const origin = String(req.headers.origin ?? '');
  if (!origin || !originAllowed(origin, { allowOrigins: allowedOrigins })) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    Vary: 'Origin',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'content-type, authorization, mcp-session-id, x-skydive-token',
    'Access-Control-Expose-Headers': 'Mcp-Session-Id'
  };
}

/** HTTP 一次性请求的传输实现：通知无法回推，只能通过 SSE 或会话历史获取。 */
function makeHttpTransport() {
  return {
    id: newId('tx'),
    kind: 'http',
    sessionId: null,
    closed: false,
    outbox: [],
    send(msg) {
      this.outbox.push(msg);
    },
    onResponse() {}
  };
}

/** 首帧是否为移动端线协议帧：带 type、无 method/jsonrpc。 */
function isMobileCandidate(text) {
  try {
    const value = JSON.parse(text);
    return Boolean(
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      typeof value.type === 'string' &&
      value.method === undefined &&
      value.jsonrpc === undefined
    );
  } catch {
    return false;
  }
}

function makeWsTransport(conn, service) {  const pending = new Map();
  let serverSeq = 0;
  const transport = {
    id: newId('tx'),
    kind: 'ws',
    sessionId: null,
    closed: false,
    send(msg) {
      if (conn.open) conn.sendJson(msg);
    },
    request(method, params, timeoutMs = 10000) {
      const id = `srv-${++serverSeq}`;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`server request timeout: ${method}`));
        }, timeoutMs);
        timer.unref?.();
        pending.set(id, { resolve, reject, timer });
        conn.sendJson({ jsonrpc: '2.0', id, method, params });
      });
    },
    onResponse(id, message) {
      const record = pending.get(id);
      if (!record) return;
      clearTimeout(record.timer);
      pending.delete(id);
      if (message.error) record.reject(new RpcError(message.error.code ?? -32603, message.error.message ?? 'client error'));
      else record.resolve(message.result ?? {});
    },
    bufferedAmount() {
      return conn.bufferedAmount;
    },
    waitDrain(highWaterBytes, timeoutMs) {
      return conn.waitDrain(highWaterBytes, timeoutMs);
    },
    close() {
      this.closed = true;
      for (const [id, record] of pending) {
        clearTimeout(record.timer);
        pending.delete(id);
        record.reject(new Error('transport closed'));
      }
    }
  };
  service.registerTransport(transport);
  return transport;
}

export function createBridgeServer(options = {}) {
  reportEnvConflicts();
  const service = options.service ?? new BridgeService({
    auditFile: options.auditFile ?? envValue('AUDIT_FILE') ?? null,
    auditMaxBytes:
      options.auditMaxBytes ??
      (envValue('AUDIT_MAX_BYTES') ? Number(envValue('AUDIT_MAX_BYTES')) : undefined),
    confirmTimeoutMs: options.confirmTimeoutMs,
    maxQueueSize: options.maxQueueSize,
    actionLatencyMs: options.actionLatencyMs,
    platformMode: options.platformMode,
    platformDir: options.platformDir,
    platformPython: options.platformPython,
    platformLocale: options.platformLocale,
    platformTimeoutMs: options.platformTimeoutMs,
    platformSubmitAllowlist: options.platformSubmitAllowlist,
    platformAllowSubmit: options.platformAllowSubmit,
    platformPreviewTtlMs: options.platformPreviewTtlMs,
    ticketTtlMs: options.ticketTtlMs,
    ticketMaxAttempts: options.ticketMaxAttempts
  });
  const token = options.token ?? envValue('TOKEN') ?? null;
  const mobile = new MobileLink({
    service,
    code: options.mobileCode ?? envValue('MOBILE_CODE') ?? '',
    approvalTtlMs: options.approvalTtlMs ?? envValue('APPROVAL_TTL_MS') ?? 30000,
    bridgeName: SERVER_NAME,
    bridgeVersion: SERVER_VERSION,
    onLog: options.mobileLog === false ? null : (message) => {
      if (options.quiet) return;
      process.stdout.write(`[mobile] ${message}\n`);
    }
  });
  const allowedOrigins = parseList(options.allowedOrigins ?? envValue('ALLOWED_ORIGINS'));
  const allowedHosts = parseList(options.allowedHosts ?? envValue('ALLOWED_HOSTS'));
  if (
    options.host &&
    !['0.0.0.0', '::', '127.0.0.1', 'localhost', '::1'].includes(String(options.host).toLowerCase())
  ) {
    allowedHosts.push(String(options.host).toLowerCase());
  }
  const connections = new Set();
  const heartbeat = setInterval(() => {
    for (const conn of connections) {
      try {
        conn.ping();
      } catch {
        // 已断开的连接会在 close 事件中清理。
      }
    }
  }, options.heartbeatMs ?? 30000);
  heartbeat.unref?.();

  function authorized(req, url) {
    if (!token) return true;
    const header = String(req.headers.authorization ?? '');
    const bearer = header.toLowerCase().startsWith('bearer ') ? header.slice(7) : '';
    const alt = req.headers['x-skydive-token'];
    const query = url.searchParams.get('token') ?? '';
    return [bearer, alt, query].some((candidate) => candidate && safeEqual(candidate, token));
  }

  async function route(req, res) {
    if (!hostAllowed(req.headers.host, { allowHosts: allowedHosts })) {
      sendJson(res, 421, { error: 'invalid_host', hint: '只接受回环 Host 或 WORDSPIRIT_ALLOWED_HOSTS（旧 SKYDIVE_ALLOWED_HOSTS）中的网关' });
      return;
    }
    const origin = String(req.headers.origin ?? '');
    if (origin && !originAllowed(origin, { allowOrigins: allowedOrigins })) {
      sendJson(res, 403, {
        error: 'origin_rejected',
        hint: '只接受回环来源或 WORDSPIRIT_ALLOWED_ORIGINS（旧 SKYDIVE_ALLOWED_ORIGINS）中的来源'
      });
      return;
    }

    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    for (const [key, value] of Object.entries(corsHeaders(req, allowedOrigins))) res.setHeader(key, value);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && !isJsonRequest(req)) {
      sendJson(res, 415, { error: 'unsupported_media_type', hint: '副作用接口只接受 application/json' });
      return;
    }

    const publicPaths = new Set(['/health', '/']);
    if (!publicPaths.has(path) && !authorized(req, url)) {
      sendJson(res, 401, { error: 'unauthorized', hint: '需要 Authorization: Bearer <token> 或 ?token=' });
      return;
    }

    if (req.method === 'GET' && (path === '/' || path === '/health')) {
      sendJson(res, 200, { ok: true, ...service.info() });
      return;
    }

    if (req.method === 'GET' && path === '/metrics') {
      sendJson(res, 200, { ok: true, ...service.metrics() });
      return;
    }

    if (req.method === 'GET' && path === '/audit') {
      const verify = url.searchParams.get('verify') === '1';
      const full = url.searchParams.get('full') === '1';
      const sessionId = url.searchParams.get('sessionId');
      const events = service.audit.list({
        since: Number(url.searchParams.get('since') ?? 0),
        limit: Math.min(1000, Math.max(1, Number(url.searchParams.get('limit') ?? 100))),
        sessionId,
        types: url.searchParams.get('types') ? url.searchParams.get('types').split(',') : null
      });
      sendJson(res, 200, {
        ok: true,
        count: events.length,
        head: service.audit.head(),
        events,
        ...(verify ? { verify: service.audit.verify(sessionId ? { sessionId, full } : { full }) } : {})
      });
      return;
    }

    if (req.method === 'GET' && path === '/audit/verify') {
      const sessionId = url.searchParams.get('sessionId') || null;
      // ?full=1 走全量重算（人工对账 ground truth）；默认按增量段校验。
      const full = url.searchParams.get('full') === '1';
      // 判定优先级：会话不存在 → 404；落盘不可用/链不完整/有缺口 → 409；其余 → 200。
      if (sessionId) {
        const hasEvent = service.audit.list({ sessionId, limit: 1 }).length > 0;
        if (!hasEvent && !service.sessions.has(sessionId)) {
          const unknown = service.audit.verify({ allowEmpty: true, full });
          sendJson(res, 404, {
            ...unknown,
            ok: false,
            reason: 'session_not_found',
            session: { sessionId, reason: 'session_not_found' }
          });
          return;
        }
      }
      const result = service.audit.verify(sessionId ? { sessionId, full } : { allowEmpty: true, full });
      const degraded = service.audit.isDurable() !== true;
      const incomplete = result.complete === false || (result.gaps?.length ?? 0) > 0;
      const ok = result.ok === true && !degraded && !incomplete;
      // 不传 sessionId 时 verify 不返回 session 字段，保持旧版响应结构。
      sendJson(res, ok ? 200 : 409, { ...result, ok, degraded, incomplete });
      return;
    }

    if (req.method === 'POST' && path === '/rpc') {
      let payload;
      try {
        payload = await readJsonBody(req, MAX_BODY_BYTES);
      } catch (err) {
        sendJson(res, err.statusCode ?? 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: ErrorCodes.PARSE_ERROR, message: err.message }
        });
        return;
      }
      if (payload === undefined) {
        sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: ErrorCodes.INVALID_REQUEST, message: '空请求体' } });
        return;
      }
      const transport = makeHttpTransport();
      const response = await service.handleMessage(JSON.stringify(payload), transport);
      if (response === null) {
        res.writeHead(204);
        res.end();
        return;
      }
      sendJson(res, responseStatus(response), response);
      return;
    }

    if (path === '/mcp' && (req.method === 'POST' || req.method === 'GET')) {
      await handleMcp(req, res, url);
      return;
    }

    if (req.method === 'GET' && path === '/events') {
      handleEvents(res, url);
      return;
    }

    sendJson(res, 404, { error: 'not_found', path, hint: '见 docs/protocol.md' });
  }

  async function handleMcp(req, res, url) {
    if (req.method === 'GET') {
      const sid = req.headers['mcp-session-id'];
      if (typeof sid !== 'string' || !service.sessions.has(sid)) {
        sendJson(res, 400, { error: 'missing_or_unknown_session', hint: '先 POST /mcp 完成 initialize 获取 Mcp-Session-Id' });
        return;
      }
      const session = service.sessions.get(sid);
      sseHead(res, { 'Mcp-Session-Id': sid });
      writeSse(res, 'endpoint', { sessionId: sid, session: session.snapshot() });
      const unsubscribe = session.subscribe((msg) => writeSse(res, 'message', msg));
      const ping = setInterval(() => {
        if (!res.writableEnded) res.write(': ping\n\n');
      }, 15000);
      ping.unref?.();
      res.on('close', () => {
        clearInterval(ping);
        unsubscribe();
      });
      return;
    }

    let payload;
    try {
      payload = await readJsonBody(req, MAX_BODY_BYTES);
    } catch (err) {
      sendJson(res, err.statusCode ?? 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: ErrorCodes.PARSE_ERROR, message: err.message }
      });
      return;
    }
    if (payload === undefined) {
      sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: ErrorCodes.INVALID_REQUEST, message: '空请求体' } });
      return;
    }

    const headerSid = req.headers['mcp-session-id'];
    if (typeof headerSid === 'string' && headerSid && !service.sessions.has(headerSid)) {
      sendJson(res, 404, {
        jsonrpc: '2.0',
        id: payload?.id ?? null,
        error: { code: ErrorCodes.SESSION_NOT_FOUND, message: 'MCP 会话不存在或已关闭，请重新 initialize' }
      });
      return;
    }
    const knownSession = typeof headerSid === 'string' ? service.sessions.get(headerSid) : null;
    const wantsStream = String(req.headers.accept ?? '').includes('text/event-stream');

    const transport = makeHttpTransport();
    transport.kind = 'mcp';
    if (knownSession) {
      transport.sessionId = knownSession.id;
      knownSession.attachTransport(transport);
    }

    if (!wantsStream) {
      // initialize 时就把会话建立起来，后续请求凭 Mcp-Session-Id 复用同一份语音状态。
      if (!Array.isArray(payload) && payload?.method === 'initialize' && !transport.sessionId) {
        service.bindSession(transport);
      }
      const response = await service.handleMessage(JSON.stringify(payload), transport);
      const sessionId = transport.closedSessionId ?? transport.sessionId ?? null;
      const headers = sessionId ? { 'Mcp-Session-Id': sessionId } : {};
      if (response === null) {
        res.writeHead(202, headers);
        res.end();
        return;
      }
      sendJson(res, responseStatus(response), response, headers);
      return;
    }

    // 流式：先建会话，保证事件与最终响应都写进同一条 SSE 流。
    const session = transport.sessionId ? service.sessions.get(transport.sessionId) : service.bindSession(transport);
    sseHead(res, { 'Mcp-Session-Id': session.id });
    const unsubscribe = session.subscribe((msg) => writeSse(res, 'message', msg));
    const send = (msg) => writeSse(res, 'message', msg);
    transport.send = send;
    try {
      const response = await service.handleMessage(JSON.stringify(payload), transport);
      if (Array.isArray(response)) {
        for (const item of response) send(item);
      } else if (response) {
        send(response);
      }
    } catch (err) {
      send({ jsonrpc: '2.0', id: payload?.id ?? null, error: { code: -32603, message: err?.message ?? 'internal error' } });
    } finally {
      unsubscribe();
      res.end();
    }
  }

  function handleEvents(res, url) {
    const sessionId = url.searchParams.get('sessionId');
    const from = Number(url.searchParams.get('from') ?? 0);
    if (url.searchParams.get('all') === '1') {
      sseHead(res);
      const send = (event) => writeSse(res, 'audit', event);
      const unsubscribe = service.audit.subscribe(send);
      writeSse(res, 'hello', { mode: 'audit', head: service.audit.head() });
      const ping = setInterval(() => {
        if (!res.writableEnded) res.write(': ping\n\n');
      }, 15000);
      ping.unref?.();
      res.on('close', () => {
        clearInterval(ping);
        unsubscribe();
      });
      return;
    }

    const session = sessionId ? service.sessions.get(sessionId) : null;
    if (!session) {
      sendJson(res, 404, { error: 'session_not_found', sessionId });
      return;
    }
    sseHead(res);
    writeSse(res, 'hello', { mode: 'session', sessionId: session.id, state: session.state, head: { seq: session.notifySeq } });
    for (const msg of session.eventsSince(from)) writeSse(res, 'message', msg);
    const unsubscribe = session.subscribe((msg) => writeSse(res, 'message', msg));
    const ping = setInterval(() => {
      if (!res.writableEnded) res.write(': ping\n\n');
    }, 15000);
    ping.unref?.();
    res.on('close', () => {
      clearInterval(ping);
      unsubscribe();
    });
  }

  const server = createServer((req, res) => {
    route(req, res).catch((err) => {
      if (!res.writableEnded) {
        sendJson(res, 500, { error: 'internal_error', message: redactValue(err?.message ?? String(err)) });
      }
    });
  });

  // 畸形请求 / 单个 socket 错误只回收该连接，不影响进程与其他连接。
  server.on('clientError', (err, socket) => {
    try {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    } catch {
      // 连接已断开，忽略。
    }
    socket.destroy();
  });
  // 监听期错误（如端口占用）记录后由 listen() 的 promise 处理，避免未捕获事件杀进程。
  server.on('error', (err) => {
    server.lastError = err;
  });

  const detach = attachWebSocket(server, {
    path: '/ws',
    maxPayload: options.maxWsPayload ?? 8 * 1024 * 1024,
    authorize: (req, url) => {
      if (!hostAllowed(req.headers.host, { allowHosts: allowedHosts })) return false;
      const origin = String(req.headers.origin ?? '');
      if (origin && !originAllowed(origin, { allowOrigins: allowedOrigins })) return false;
      return authorized(req, url);
    },
    onConnection: (conn, req, url) => {
      if (!authorized(req, url)) {
        conn.close(4401, 'unauthorized');
        return;
      }
      connections.add(conn);
      const transport = makeWsTransport(conn, service);
      let attachedExisting = false;
      if (url.searchParams.get('sessionId')) {
        const existing = service.sessions.get(url.searchParams.get('sessionId'));
        if (existing) {
          transport.sessionId = existing.id;
          existing.attachTransport(transport);
          attachedExisting = true;
        }
      }
      const session = service.bindSession(transport);
      let mobilePeer = null;
      conn.sendJson({
        jsonrpc: '2.0',
        method: 'bridge.ready',
        params: {
          server: { name: SERVER_NAME, version: SERVER_VERSION },
          sessionId: session.id,
          audio: { format: 'pcm16le', sampleRate: 16000, channels: 1, transport: 'binary-frame' }
        }
      });

      conn.on('message', async (data, isBinary) => {
        if (isBinary) {
          if (mobilePeer) {
            mobilePeer.handleBinary();
            return;
          }
          try {
            const bound = transport.sessionId ? service.sessions.get(transport.sessionId) : null;
            if (!bound) {
              conn.sendJson({ jsonrpc: '2.0', method: 'bridge.error', params: { code: ErrorCodes.SESSION_NOT_FOUND, message: '二进制音频前需要先建立会话' } });
              return;
            }
            const result = bound.pushAudio(Buffer.isBuffer(data) ? data : Buffer.from(data));
            service.counters.audioFrames += 1;
            service.counters.audioBytes += result.acceptedBytes ?? 0;
          } catch (err) {
            conn.sendJson({
              jsonrpc: '2.0',
              method: 'bridge.error',
              params: { code: err?.code ?? ErrorCodes.INTERNAL_ERROR, message: err?.message ?? String(err) }
            });
          }
          return;
        }
        const text = String(data);
        if (mobilePeer) {
          mobilePeer.handleRaw(text);
          return;
        }
        if (!isMobileCandidate(text)) {
          const response = await service.handleMessage(text, transport);
          if (!response) return;
          for (const item of Array.isArray(response) ? response : [response]) {
            if (conn.open) conn.sendJson(item);
          }
          return;
        }

        // 首帧带 type 且无 method：进入移动端线协议；JSON-RPC 客户端完全不受影响。
        mobilePeer = mobile.attach(conn, req, url, session);
        mobilePeer.handleRaw(text);
      });

      conn.on('close', () => {
        connections.delete(conn);
        if (mobilePeer) {
          // 移动端断线保留会话、未决确认与审计，等待 hello.resumeSessionId 恢复。
          mobilePeer.close();
          transport.close();
          return;
        }
        transport.close();
        const bound = transport.sessionId ? service.sessions.get(transport.sessionId) : null;
        // 只有“本连接创建的会话”随连接关闭；借 ?sessionId 挂到别人会话时不销毁它。
        if (bound && !attachedExisting) {
          try {
            service.closeSession(bound.id);
          } catch {
            // 服务整体关闭时会话可能已被清理。
          }
        }
      });

      conn.on('error', () => {
        connections.delete(conn);
      });
    }
  });

  return {
    server,
    service,
    get port() {
      const address = server.address();
      return typeof address === 'object' && address ? address.port : null;
    },
    async listen({ port = DEFAULT_PORT, host = DEFAULT_HOST } = {}) {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          resolve();
        });
      });
      return this;
    },
    async close() {
      clearInterval(heartbeat);
      detach();
      for (const conn of connections) conn.destroy();
      connections.clear();
      await new Promise((resolve) => server.close(() => resolve()));
      await service.close();
    }
  };
}

export async function startBridgeServer(options = {}) {
  const bridge = createBridgeServer(options);
  await bridge.listen({ port: options.port ?? DEFAULT_PORT, host: options.host ?? DEFAULT_HOST });
  return bridge;
}
