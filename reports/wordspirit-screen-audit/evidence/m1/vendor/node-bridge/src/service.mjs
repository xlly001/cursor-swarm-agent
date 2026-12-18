/**
 * 桥接服务核心：会话管理 + JSON-RPC 方法表 + 传输无关的分发。
 *
 * 传输层（WS / HTTP / MCP SSE / stdio）只负责"把一条消息交进来"与"把响应送出去"，
 * 业务语义全部收敛在这里，避免四套传输出现行为差异。
 */

import { AuditLog } from './audit.mjs';
import { ConfirmationBroker } from './confirm.mjs';
import { ActionQueue } from './queue.mjs';
import { VoiceSession } from './session.mjs';
import { McpHandler, SERVER_NAME, SERVER_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from './mcp.mjs';
import { buildTools } from './tools.mjs';
import { ErrorCodes, RpcError, toRpcError } from './errors.mjs';
import { now } from './util.mjs';
import { ACTION_SPECS } from './actions.mjs';
import { MOCK_MODEL } from './llm-mock.mjs';

const SESSION_OPTION_KEYS = [
  'defaultUtterance',
  'autoEndMs',
  'partialEveryMs',
  'mockCaptureMs',
  'llmDelayMs',
  'llmChunkChars',
  'allowTools',
  'actionTimeoutMs',
  'confirmTimeoutMs',
  'maxAudioBytesPerSec',
  'backpressure',
  'voiceStop'
];

const TERMINATION_METHODS = new Set([
  'session.close',
  'session.abort',
  'queue.cancel',
  'action.abort'
]);

export class BridgeService {
  constructor(options = {}) {
    this.capabilities = { mcpHttp: options.mcpHttp !== false, ...(options.capabilities ?? {}) };
    this.audit = new AuditLog({
      file: options.auditFile ?? null,
      maxEvents: options.maxAuditEvents,
      maxBytes: options.auditMaxBytes,
      // M1 语义：断链时拒绝启动（node 侧保持只读降级继续服务）。
      onCorrupt: 'fail'
    });
    this.confirm = new ConfirmationBroker({ defaultTimeoutMs: options.confirmTimeoutMs ?? 15000 });
    this.queue = new ActionQueue({
      confirm: this.confirm,
      audit: this.audit,
      onEvent: (event) => this.#onQueueEvent(event),
      maxSize: options.maxQueueSize ?? 64,
      latencyMs: options.actionLatencyMs ?? 25,
      confirmTimeoutMs: options.confirmTimeoutMs ?? 15000,
      maxConcurrent: options.maxConcurrentActions ?? 4,
      keepFinished: options.queueKeepFinished ?? 500,
      finishedTtlMs: options.queueFinishedTtlMs ?? 10000,
      assertSessionAccepting: (sessionId) => this.assertSessionAccepting(sessionId)
    });
    this.sessions = new Map();
    // 有界保留：只记「已结束」的会话，按结束顺序回收最老的。
    this.finishedSessions = new Map();
    this.sessionRetention = Math.max(1, Number(options.sessionRetention ?? 512));
    this.sessionTtlMs = Math.max(0, Number(options.sessionTtlMs ?? 10 * 60 * 1000));
    this.transports = new Set();
    this.startedAt = now();
    this.counters = { requests: 0, notifications: 0, errors: 0, sessions: 0, audioFrames: 0, audioBytes: 0, sessionsReaped: 0, actionsPruned: 0 };
    this.tools = buildTools(this);
    this.mcp = new McpHandler({ service: this });
    this.methodSpecs = this.#buildMethodSpecs();
    this.maintenanceTimer = null;
    const maintenanceMs = Math.max(0, Number(options.maintenanceIntervalMs ?? 5000));
    if (maintenanceMs > 0) {
      this.maintenanceTimer = setInterval(() => this.#maintain(), maintenanceMs);
      this.maintenanceTimer.unref?.();
    }
    this.scrubTimer = null;
    const scrubMs = Math.max(0, Number(options.auditScrubIntervalMs ?? 30000));
    if (scrubMs > 0) {
      this.scrubTimer = setInterval(() => {
        void this.audit.scrub().catch(() => {});
      }, scrubMs);
      this.scrubTimer.unref?.();
    }
  }

  /** 定时维护：动作表回收 + 会话有界回收。 */
  #maintain() {
    try {
      this.counters.actionsPruned += this.queue.prune();
      this.reapSessions();
    } catch {
      // 维护失败不影响主链路。
    }
  }

  info() {
    return {
      name: SERVER_NAME,
      version: SERVER_VERSION,
      mockModel: MOCK_MODEL,
      asr: 'mock-asr',
      startedAt: this.startedAt,
      uptimeMs: now() - this.startedAt,
      sessions: this.sessions.size,
      transports: this.transports.size,
      mcpProtocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
      mcpInitialized: this.mcp.initialized
    };
  }

  metrics() {
    return {
      ...this.counters,
      sessions: this.sessions.size,
      queue: this.queue.snapshot(),
      pendingConfirmations: this.confirm.list().length,
      audit: this.audit.head(),
      auditVerify: this.audit.lastScrub ?? null,
      actionTypes: Object.keys(ACTION_SPECS)
    };
  }

  /** —— 传输登记 —— */

  registerTransport(transport) {
    this.transports.add(transport);
    return () => {
      this.transports.delete(transport);
      const session = transport.sessionId ? this.sessions.get(transport.sessionId) : null;
      if (session) session.detachTransport(transport);
    };
  }

  /** 取（或创建）传输绑定的默认会话。 */
  bindSession(transport, { create = true } = {}) {
    if (transport.sessionId) {
      const existing = this.sessions.get(transport.sessionId);
      if (existing) return existing;
    }
    if (!create) return null;
    const session = this.createSession({}, { transport });
    transport.sessionId = session.id;
    return session;
  }

  createSession(options = {}, { transport = null, locale = 'zh-CN' } = {}) {
    const picked = {};
    for (const key of SESSION_OPTION_KEYS) {
      if (options?.[key] !== undefined) picked[key] = options[key];
    }
    const session = new VoiceSession({
      locale,
      audit: this.audit,
      confirm: this.confirm,
      queue: this.queue,
      onNotify: (msg) => this.#onSessionNotify(session, msg),
      ...picked
    });
    this.sessions.set(session.id, session);
    this.counters.sessions += 1;
    if (transport) {
      session.attachTransport(transport);
      transport.sessionId = session.id;
    }
    this.audit.append('session.created', { locale, options: Object.keys(picked) }, { sessionId: session.id });
    session.notify('session.created', { state: session.state, locale });
    return session;
  }

  getSession(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new RpcError(ErrorCodes.SESSION_NOT_FOUND, `会话不存在：${sessionId}`, { sessionId });
    }
    return session;
  }

  assertSessionAccepting(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new RpcError(ErrorCodes.SESSION_NOT_FOUND, `会话不存在或已关闭：${sessionId}`, { sessionId });
    }
    if (session.state === 'aborted' || session.state === 'closed') {
      throw new RpcError(ErrorCodes.SESSION_ABORTED, '会话已叫停或关闭，不再接受新动作', {
        sessionId,
        state: session.state
      });
    }
    return session;
  }

  authorizeTermination(method, params = {}, transport = null) {
    const rawSessionId = params?.sessionId;
    const sessionId = typeof rawSessionId === 'string' && rawSessionId.trim() ? rawSessionId : null;
    if (!sessionId) {
      throw new RpcError(ErrorCodes.CROSS_SESSION_DENIED, 'session_required', {
        error: 'session_required',
        method
      });
    }
    const bound = transport?.sessionId ?? null;
    if (bound && bound !== sessionId) {
      throw new RpcError(ErrorCodes.CROSS_SESSION_DENIED, 'cross_session_denied', {
        error: 'cross_session_denied',
        method,
        sessionId
      });
    }
    if (method === 'queue.cancel' && typeof params.actionId === 'string' && params.actionId) {
      const action = this.queue.get(params.actionId);
      if (action?.sessionId && action.sessionId !== sessionId) {
        throw new RpcError(ErrorCodes.CROSS_SESSION_DENIED, 'cross_session_denied', {
          error: 'cross_session_denied',
          method,
          actionId: params.actionId
        });
      }
    }
    return sessionId;
  }

  closeSession(sessionId, reason = 'client_close') {
    const session = this.getSession(sessionId);
    if (session.transport) {
      session.transport.closedSessionId = session.transport.sessionId;
      session.transport.sessionId = null;
    }
    session.close(reason);
    this.sessions.delete(sessionId);
    this.finishedSessions.delete(sessionId);
    return { sessionId, closed: true, reason };
  }

  /** 记录「本次运行已结束」，供 reapSessions 按结束顺序做有界回收。 */
  noteSessionFinished(sessionId) {
    if (!sessionId || !this.sessions.has(sessionId)) return;
    this.finishedSessions.delete(sessionId);
    this.finishedSessions.set(sessionId, Date.now());
  }

  /**
   * 有界保留：sessions 只增不删是长跑内存单调增长的主因之一。
   * 只回收「已结束 + 无活跃动作 + 无未决确认」的会话，按结束顺序最老的先走；
   * 触发条件是「超过 sessionRetention 条」或「结束超过 sessionTtlMs」。
   */
  reapSessions({ maxSessions = this.sessionRetention, ttlMs = this.sessionTtlMs } = {}) {
    if (this.finishedSessions.size === 0) return 0;
    const nowTs = Date.now();
    const activeStates = new Set(['listening', 'thinking', 'acting']);
    let reaped = 0;
    for (const [sessionId, finishedAt] of [...this.finishedSessions]) {
      const overCap = this.sessions.size > maxSessions;
      const expired = ttlMs > 0 && nowTs - finishedAt >= ttlMs;
      if (!overCap && !expired) break;
      const session = this.sessions.get(sessionId);
      if (!session) {
        this.finishedSessions.delete(sessionId);
        continue;
      }
      if (activeStates.has(session.state)) continue;
      if (this.queue.list({ sessionId, activeOnly: true }).length > 0) continue;
      if (this.confirm.list({ sessionId }).length > 0) continue;
      this.closeSession(sessionId);
      reaped += 1;
      this.counters.sessionsReaped += 1;
    }
    return reaped;
  }

  /** —— 消息入口 —— */

  /**
   * 处理一条原始消息（WS 文本帧 / HTTP body / stdio 行）。
   * 返回需要回写给客户端的响应（对象或对象数组），通知返回 null。
   */
  async handleMessage(raw, transport) {
    let payload;
    try {
      const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
      payload = JSON.parse(text);
    } catch {
      this.counters.errors += 1;
      return this.#errorResponse(null, new RpcError(ErrorCodes.PARSE_ERROR, 'JSON 解析失败'));
    }

    if (Array.isArray(payload)) {
      if (payload.length === 0) {
        return this.#errorResponse(null, new RpcError(ErrorCodes.INVALID_REQUEST, '空批次'));
      }
      // 批次里任一确认或终止操作归属非法即整批拒绝，不产生任何部分副作用。
      const invalid = this.#preflightConfirmBatch(payload, transport);
      if (invalid) {
        this.counters.errors += 1;
        return this.#errorResponse(null, invalid);
      }
      const responses = [];
      for (const item of payload) {
        const result = await this.#handleSingle(item, transport);
        if (result) responses.push(result);
      }
      return responses.length > 0 ? responses : null;
    }

    return this.#handleSingle(payload, transport);
  }

  /**
   * JSON-RPC batch 的确认预检：与 HTTP /confirm、WS confirm 共用同一归属规则。
   * 返回 RpcError 表示整批拒绝；返回 null 表示可以继续逐条处理。
   */
  #preflightConfirmBatch(items, transport) {
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const params = item.params ?? {};
      if (TERMINATION_METHODS.has(item.method)) {
        try {
          this.authorizeTermination(item.method, params, transport);
        } catch (err) {
          return err;
        }
      }
      if (item.method !== 'confirm.respond') continue;
      const bound = transport?.sessionId ?? null;
      const explicit =
        typeof params.sessionId === 'string' && params.sessionId.length > 0
          ? params.sessionId
          : null;
      const sessionId = explicit ?? bound;
      if (!sessionId) {
        return new RpcError(ErrorCodes.CROSS_SESSION_DENIED, 'confirm.respond 必须带 sessionId');
      }
      if (bound && explicit && bound !== explicit) {
        return new RpcError(ErrorCodes.CROSS_SESSION_DENIED, '不能应答其他会话的确认');
      }
      const owner = this.confirm.ownerOf(params.confirmId);
      if (owner === undefined) {
        return new RpcError(ErrorCodes.INVALID_PARAMS, `没有待确认的请求：${params.confirmId}`, {
          confirmId: params.confirmId
        });
      }
      if (owner && owner !== sessionId) {
        return new RpcError(ErrorCodes.CROSS_SESSION_DENIED, '确认请求不属于当前会话', {
          confirmId: params.confirmId
        });
      }
    }
    return null;
  }

  async #handleSingle(message, transport) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      this.counters.errors += 1;
      return this.#errorResponse(null, new RpcError(ErrorCodes.INVALID_REQUEST, '请求必须是 JSON 对象'));
    }

    const hasId = Object.prototype.hasOwnProperty.call(message, 'id');
    const id = message.id ?? null;

    // 客户端对"服务端发起请求"的应答（例如 confirm/request）。
    if (message.method === undefined && (message.result !== undefined || message.error !== undefined)) {
      transport?.onResponse?.(id, message);
      return null;
    }

    if (message.jsonrpc !== undefined && message.jsonrpc !== '2.0') {
      this.counters.errors += 1;
      return hasId ? this.#errorResponse(id, new RpcError(ErrorCodes.INVALID_REQUEST, 'jsonrpc 必须是 "2.0"')) : null;
    }

    if (typeof message.method !== 'string' || message.method.length === 0) {
      this.counters.errors += 1;
      return this.#errorResponse(id, new RpcError(ErrorCodes.INVALID_REQUEST, 'method 必须是非空字符串'));
    }

    if (!hasId) {
      this.counters.notifications += 1;
      try {
        await this.#dispatch(message.method, message.params ?? {}, transport, { notification: true });
      } catch (err) {
        this.audit.append('rpc.notification_error', { method: message.method, message: err?.message ?? String(err) }, { level: 'warn' });
      }
      return null;
    }

    this.counters.requests += 1;
    try {
      const result = await this.#dispatch(message.method, message.params ?? {}, transport, { notification: false });
      return { jsonrpc: '2.0', id, result: result ?? {} };
    } catch (err) {
      this.counters.errors += 1;
      const rpcError = toRpcError(err);
      if (rpcError.code === ErrorCodes.INTERNAL_ERROR) {
        this.audit.append('rpc.error', { method: message.method, message: rpcError.message }, {
          level: 'error',
          sessionId: transport?.sessionId ?? null
        });
      }
      return this.#errorResponse(id, rpcError);
    }
  }

  #errorResponse(id, error) {
    return { jsonrpc: '2.0', id: id ?? null, error: error.toJSON ? error.toJSON() : error };
  }

  async #dispatch(method, params, transport, meta) {
    const ctx = this.#ctx(transport);
    if (TERMINATION_METHODS.has(method)) this.authorizeTermination(method, params, transport);
    if (method.startsWith('notifications/')) {
      return this.mcp.handle(method, params, ctx);
    }

    if (method === 'initialize' || method === 'ping' || method === 'tools/list' || method === 'tools/call' ||
        method.startsWith('resources/') || method.startsWith('prompts/') || method === 'logging/setLevel') {
      return this.mcp.handle(method, params, ctx);
    }

    const handler = this.methodSpecs[method]?.handler;
    if (!handler) {
      throw new RpcError(ErrorCodes.METHOD_NOT_FOUND, `不支持的方法：${method}`, {
        hint: '可用方法见 rpc.describe 或 docs/protocol.md'
      });
    }
    return handler(params ?? {}, ctx, meta);
  }

  #ctx(transport) {
    return {
      service: this,
      transport,
      get session() {
        return transport ? this.service.bindSession(transport) : null;
      }
    };
  }

  #onSessionNotify(session, msg) {
    if (msg.method === 'confirm.request') {
      const params = msg.params ?? {};
      this.audit.append(
        'confirm.requested',
        {
          confirmId: params.confirmId,
          actionId: params.actionId,
          risk: params.risk,
          question: params.question,
          timeoutMs: params.timeoutMs
        },
        { sessionId: session.id }
      );
    }
    if (msg.method === 'stream.overflow') {
      this.audit.append('stream.overflow', msg.params, { sessionId: session.id, level: 'warn' });
    }
  }

  #onQueueEvent(event) {
    const { action } = event;
    const sessionId = action?.sessionId ?? null;
    const base = {
      actionId: action?.actionId,
      type: action?.type,
      risk: action?.risk,
      status: action?.status,
      summary: action?.summary
    };

    const map = {
      'action.queued': ['action.enqueued', 'info'],
      'action.awaiting_confirmation': ['action.awaiting_confirmation', 'info'],
      'action.confirmed': ['confirm.approved', 'info'],
      'action.started': ['action.started', 'info'],
      'action.succeeded': ['action.succeeded', 'info'],
      'action.failed': ['action.failed', 'error'],
      'action.denied': ['action.denied', 'warn'],
      'action.canceled': ['action.canceled', 'warn']
    };
    const mapped = map[event.type];
    if (mapped) {
      const [type, level] = mapped;
      const data = { ...base };
      if (event.type === 'action.confirm_requested') data.confirmId = event.confirm?.confirmId;
      if (event.type === 'action.denied') data.reason = action?.error?.reason;
      if (event.type === 'action.failed') data.error = action?.error;
      this.audit.append(type, data, { sessionId, level });
    }

    const session = sessionId ? this.sessions.get(sessionId) : null;
    if (!session) return;
    if (event.type === 'action.confirm_requested' && event.confirm) {
      session.pushConfirmation(event.confirm);
      return;
    }
    session.notify('queue.action', { event: event.type, action });
  }

  /** —— 方法表 —— */

  #buildMethodSpecs() {
    const service = this;

    return {
      'rpc.describe': {
        summary: '返回协议自述：方法、通知、传输、错误码',
        handler: async () => ({
          name: SERVER_NAME,
          version: SERVER_VERSION,
          mock: { asr: 'mock-asr', llm: MOCK_MODEL },
          transports: {
            http: [
              'POST /rpc',
              ...(service.capabilities.mcpHttp ? ['POST /mcp', 'GET /mcp'] : []),
              'GET /events',
              'GET /audit',
              'GET /audit/verify',
              'GET /health',
              'GET /metrics'
            ],
            websocket: 'ws://<host>:<port>/ws',
            stdio: 'bin/mcp-stdio.mjs（经 POST /rpc 转发到 HTTP 桥；无需 HTTP /mcp）'
          },
          methods: Object.fromEntries(
            Object.entries(this.methodSpecs).map(([name, spec]) => [
              name,
              { summary: spec.summary, streaming: spec.streaming === true }
            ])
          ),
          mcp: {
            httpEnabled: service.capabilities.mcpHttp,
            protocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
            methods: ['initialize', 'ping', 'tools/list', 'tools/call', 'resources/list', 'resources/templates/list', 'prompts/list', 'logging/setLevel'],
            tools: this.tools.map((tool) => tool.name)
          },
          notifications: [
            'session.created',
            'session.state',
            'session.aborted',
            'asr.start',
            'asr.partial',
            'asr.final',
            'asr.throttled',
            'llm.start',
            'llm.delta',
            'llm.tool_call',
            'llm.done',
            'llm.aborted',
            'tool.result',
            'tool.done',
            'queue.action',
            'queue.timeout',
            'confirm.request',
            'stream.overflow'
          ],
          errorCodes: ErrorCodes
        })
      },

      'metrics.get': {
        summary: '运行指标',
        handler: async () => service.metrics()
      },

      'session.create': {
        summary: '创建语音会话（可带 mock 参数）',
        handler: async (params, ctx) => {
          const session = service.createSession(params?.options ?? params ?? {}, {
            transport: ctx.transport,
            locale: typeof params?.locale === 'string' ? params.locale : 'zh-CN'
          });
          return { sessionId: session.id, state: session.state, locale: session.locale, options: session.options };
        }
      },

      'session.get': {
        summary: '会话快照',
        handler: async (params, ctx) => {
          const session = params?.sessionId ? service.getSession(params.sessionId) : ctx.session;
          return session.snapshot();
        }
      },

      'session.list': {
        summary: '列出所有会话',
        handler: async () => ({
          sessions: [...service.sessions.values()].map((session) => session.snapshot())
        })
      },

      'session.close': {
        summary: '关闭会话',
        handler: async (params, ctx) => {
          const session = params?.sessionId ? service.getSession(params.sessionId) : ctx.session;
          return service.closeSession(session.id);
        }
      },

      'session.abort': {
        summary: '叫停：中止流、清空队列、拒绝确认',
        handler: async (params, ctx) => {
          const session = params?.sessionId ? service.getSession(params.sessionId) : ctx.session;
          return session.abort(typeof params?.reason === 'string' ? params.reason : 'client_abort');
        }
      },

      'voice.text': {
        summary: '注入一条转写文本（等价于 ASR final，不触发 LLM）',
        handler: async (params, ctx) => {
          const session = params?.sessionId ? service.getSession(params.sessionId) : ctx.session;
          const text = typeof params?.text === 'string' ? params.text : '';
          if (!text.trim()) throw new RpcError(ErrorCodes.INVALID_PARAMS, 'text 不能为空');
          return session.injectTranscript(text);
        }
      },

      'voice.listen.begin': {
        summary: '开始一轮聆听（PCM16 二进制帧随后进入）',
        handler: async (params, ctx) => {
          const session = params?.sessionId ? service.getSession(params.sessionId) : ctx.session;
          return session.beginListening({
            sampleRate: Number(params?.sampleRate ?? 16000),
            autoEndMs: params?.autoEndMs ?? null,
            autoRun: params?.autoRun === true,
            utterance: typeof params?.utterance === 'string' ? params.utterance : null
          });
        }
      },

      'voice.audio': {
        summary: '推入一段 base64 PCM16（WS 建议直接发二进制帧）',
        streaming: true,
        handler: async (params, ctx) => {
          const session = params?.sessionId ? service.getSession(params.sessionId) : ctx.session;
          const result = session.pushAudioBase64(params?.chunkBase64);
          service.counters.audioFrames += 1;
          service.counters.audioBytes += result.acceptedBytes ?? 0;
          return result;
        }
      },

      'voice.listen.end': {
        summary: '结束聆听，返回唯一一次 final 转写',
        handler: async (params, ctx) => {
          const session = params?.sessionId ? service.getSession(params.sessionId) : ctx.session;
          return session.endListening();
        }
      },

      'voice.listen.once': {
        summary: '一次性聆听（mock 不需要真实音频）',
        handler: async (params, ctx) => {
          const session = params?.sessionId ? service.getSession(params.sessionId) : ctx.session;
          return session.listenOnce({ timeoutMs: params?.timeoutMs ?? null, utterance: params?.utterance ?? null });
        }
      },

      'voice.speak': {
        summary: '播报文本（进动作队列）',
        handler: async (params, ctx) => {
          const session = params?.sessionId ? service.getSession(params.sessionId) : ctx.session;
          if (typeof params?.text !== 'string' || !params.text.trim()) {
            throw new RpcError(ErrorCodes.INVALID_PARAMS, 'text 不能为空');
          }
          return service.queue.enqueue({ sessionId: session.id, type: 'speak', params: { text: params.text } });
        }
      },

      'turn.run': {
        summary: '跑完整一轮：转写 → LLM 流 → 工具 → 队列 → 确认',
        streaming: true,
        handler: async (params, ctx) => {
          const session = params?.sessionId ? service.getSession(params.sessionId) : ctx.session;
          if (typeof params?.text !== 'string' || !params.text.trim()) {
            throw new RpcError(ErrorCodes.INVALID_PARAMS, 'text 不能为空');
          }
          return session.runTurn({
            text: params.text,
            source: typeof params?.source === 'string' ? params.source : 'rpc',
            awaitActions: params?.awaitActions !== false,
            allowTools: typeof params?.allowTools === 'boolean' ? params.allowTools : null
          });
        }
      },

      'llm.stream': {
        summary: '只跑 LLM 流式输出（增量走 llm.delta 通知，请求在流结束后返回）',
        streaming: true,
        handler: async (params, ctx) => {
          const session = params?.sessionId ? service.getSession(params.sessionId) : ctx.session;
          if (typeof params?.prompt !== 'string' || !params.prompt.trim()) {
            throw new RpcError(ErrorCodes.INVALID_PARAMS, 'prompt 不能为空');
          }
          const result = await session.runTurn({
            text: params.prompt,
            source: 'llm.stream',
            awaitActions: false,
            allowTools: false
          });
          return { turnId: result.turnId, text: result.reply, aborted: result.aborted };
        }
      },

      'queue.enqueue': {
        summary: '提交动作（high 风险会等待人工确认）',
        handler: async (params, ctx) => {
          const session = params?.sessionId ? service.getSession(params.sessionId) : ctx.session;
          if (typeof params?.type !== 'string') throw new RpcError(ErrorCodes.INVALID_PARAMS, 'type 必填');
          return service.queue.enqueue({
            sessionId: session.id,
            type: params.type,
            params: params.params ?? {},
            requireConfirmation: typeof params?.requireConfirmation === 'boolean' ? params.requireConfirmation : null
          });
        }
      },

      'queue.list': {
        summary: '列出动作',
        handler: async (params, ctx) => {
          const session = params?.sessionId ? service.getSession(params.sessionId) : ctx.session;
          return {
            queue: service.queue.snapshot({ sessionId: session?.id ?? null }),
            actions: service.queue.list({ sessionId: session?.id ?? null, activeOnly: params?.activeOnly === true })
          };
        }
      },

      'queue.cancel': {
        summary: '取消单个动作或全部',
        handler: async (params, ctx) => {
          const session = params?.sessionId ? service.getSession(params.sessionId) : ctx.session;
          if (params?.all === true) {
            const count = service.queue.cancelAll('canceled_by_client', { sessionId: session?.id ?? null });
            return { canceled: count };
          }
          if (typeof params?.actionId !== 'string') throw new RpcError(ErrorCodes.INVALID_PARAMS, 'actionId 或 all 必填');
          return service.queue.cancel(params.actionId, 'canceled_by_client', { sessionId: session?.id ?? null });
        }
      },

      'queue.prune': {
        summary: '清理已结束的动作记录',
        handler: async () => ({ removed: service.queue.prune() })
      },

      'confirm.pending': {
        summary: '列出待确认请求',
        handler: async (params) => ({ pending: service.confirm.list({ sessionId: params?.sessionId ?? null }) })
      },

      'confirm.respond': {
        summary: '应答一次确认（approved=false 即拒绝；必须带本会话 sessionId）',
        handler: async (params, ctx) => {
          // 传输层入口一律要求 sessionId，并由 broker 复核归属，防止跨会话代批准。
          const bound = ctx?.transport?.sessionId ?? null;
          const explicit =
            typeof params?.sessionId === 'string' && params.sessionId.length > 0
              ? params.sessionId
              : null;
          const sessionId = explicit ?? bound;
          if (!sessionId) {
            throw new RpcError(ErrorCodes.CROSS_SESSION_DENIED, 'confirm.respond 必须带 sessionId', {
              hint: '确认票据绑定发起会话，跨会话应答不被接受'
            });
          }
          if (bound && explicit && bound !== explicit) {
            throw new RpcError(ErrorCodes.CROSS_SESSION_DENIED, '不能应答其他会话的确认', {
              sessionId: explicit
            });
          }
          return service.confirm.respond({
            confirmId: params?.confirmId,
            approved: params?.approved === true,
            reason: typeof params?.reason === 'string' ? params.reason : null,
            sessionId
          });
        }
      },

      'audit.query': {
        summary: '查询审计事件',
        handler: async (params) => {
          const events = service.audit.list({
            since: Number(params?.since ?? 0),
            limit: Number(params?.limit ?? 100),
            sessionId: params?.sessionId ?? null,
            types: Array.isArray(params?.types) ? params.types : null
          });
          return { events, head: service.audit.head() };
        }
      },

      'audit.verify': {
        summary: '校验哈希链完整性',
        handler: async () => service.audit.verify()
      }
    };
  }

  /** 供测试与优雅退出使用。 */
  async close() {
    if (this.maintenanceTimer) {
      clearInterval(this.maintenanceTimer);
      this.maintenanceTimer = null;
    }
    if (this.scrubTimer) {
      clearInterval(this.scrubTimer);
      this.scrubTimer = null;
    }
    for (const session of [...this.sessions.values()]) session.close();
    this.sessions.clear();
    this.finishedSessions.clear();
    await this.audit.close();
  }
}
