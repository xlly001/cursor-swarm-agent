/**
 * M1 HTTP / WebSocket 服务（零第三方依赖）。
 *
 * HTTP：
 *   GET  /health                 存活与 mock 声明
 *   POST /listen                 启动一次 WAV 运行（202 + runId/sessionId）
 *   GET  /runs/:runId            运行状态与结果
 *   GET  /events?sessionId=      会话事件 SSE（partial/final/proposal/confirm/action/abort）
 *   POST /confirm                确认（approved 布尔，或 phrase 精确短语）
 *   POST /abort                  叫停：停识别、清队列、拒绝确认
 *   GET  /audit                  审计查询；/audit/verify 内存 + 文件哈希链校验
 *   GET  /export?sessionId=      导出本次会话 JSON
 *   POST /rpc                    透传 Node 桥接 JSON-RPC（兼容原生协议）
 * WebSocket /ws：
 *   {type:'listen'|'confirm'|'abort'|'subscribe'}，服务端推 {type:'event'|'result'|'started'}
 */

import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { attachWebSocket } from '../vendor/node-bridge/src/ws.mjs';
import { BridgeService } from '../vendor/node-bridge/src/service.mjs';
import { newId, readJsonBody } from '../vendor/node-bridge/src/util.mjs';
import { readWav } from './wav.mjs';
import { runSession } from './runner.mjs';
import { classifyConfirmation } from './phrase.mjs';
import { AuditFileIndex, verifyAuditFile, listAuditSegments, readAuditEvents } from './audit-file.mjs';
import { buildSessionExport, createExportWriter } from './exporter.mjs';
import { BackendClient } from './backend-client.mjs';
import { BackendSync } from './backend-sync.mjs';
import { DEFAULT_RUN_STATE_FILE, RunStore } from './run-store.mjs';
import { planInterruptedActions, recoveredActionIds } from './run-recovery-audit.mjs';
import { envValue } from '../vendor/node-bridge/src/compat.mjs';
import { resolveAsrConfig } from './asr-config.mjs';

const MAX_BODY_BYTES = 2 * 1024 * 1024;

// 优雅关闭：先给对端一个短窗口完成关闭握手，再强制销毁，硬上限 2 秒。
// 只等待不销毁会让 server.close() 永远挂住；只销毁不等待会丢 close 帧。
const SHUTDOWN_GRACE_MS = 500;
const SHUTDOWN_TIMEOUT_MS = 2000;

// 有界保留的默认值（可用 createM1Server options 覆盖）。
const DEFAULTS = {
  maxRunEvents: 256,        // 单个 run 在内存里最多保留多少条事件（环形）
  maxFinishedRuns: 200,     // 已结束 run 的保留条数（/runs/:id、/events 重放窗口）
  runIndexLimit: 2000,      // 被淘汰 run 的摘要索引上限
  sessionRetention: 512,    // 已结束会话保留条数
  sessionTtlMs: 10 * 60 * 1000,
  auditSweepMs: 15000,      // 审计文件后台全量巡检周期
  maxConcurrentActions: 4,  // 全局动作并发上限
  queueKeepFinished: 500,
  // 连接上限（R-14）：防单进程被大量长连接拖垮。
  maxWsConnectionsPerSession: 4,   // 单个会话可同时挂的 WS 连接数
  maxWsConnections: 64,            // 全进程 WS 连接数
  maxSseConnectionsPerSession: 4,  // 单个会话可同时挂的 SSE 连接数
  maxSseConnections: 64,           // 全进程 SSE 连接数
  // 慢速半帧：装配总时限与主动 close 后的 FD 强制销毁宽限。
  wsFrameTimeoutMs: 30000,
  wsCloseGraceMs: 1000
};

/** 会话终态：进入这些状态的会话再叫停只能如实回终态，不得改写状态或补审计。 */
const TERMINAL_SESSION_STATES = new Set(['done', 'aborted', 'closed', 'error']);

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);

function parseList(value) {
  if (!value) return [];
  return String(value).split(',').map((item) => item.trim().toLowerCase()).filter(Boolean);
}

const ALLOWED_HOSTS = parseList(envValue('ALLOWED_HOSTS'));
const ALLOWED_ORIGINS = parseList(envValue('ALLOWED_ORIGINS'));

function hostAllowed(hostHeader) {
  if (!hostHeader) return false;
  let hostname = '';
  try {
    hostname = new URL(`http://${hostHeader}`).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return false;
  }
  return LOOPBACK.has(hostname) || ALLOWED_HOSTS.includes(hostname);
}

function originAllowed(origin) {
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
  return ALLOWED_ORIGINS.includes(`${parsed.protocol}//${parsed.host}`.toLowerCase());
}

function isJsonRequest(req) {
  const raw = String(req.headers['content-type'] ?? '');
  return raw.split(';')[0].trim().toLowerCase() === 'application/json';
}

function sendJson(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...headers
  });
  res.end(body);
}

function sseHead(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.write(': connected\n\n');
}

function writeSse(res, event, data) {
  if (res.writableEnded) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function corsHeaders(req) {
  const origin = String(req.headers.origin ?? '');
  if (!origin || !originAllowed(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    Vary: 'Origin',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'content-type, authorization, x-skydive-token'
  };
}

function makeHttpTransport() {
  return {
    id: newId('tx'),
    kind: 'http',
    sessionId: null,
    send() {},
    onResponse() {}
  };
}

export function createM1Server(options = {}) {
  const limits = { ...DEFAULTS, ...Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined)) };
  const service = new BridgeService({
    auditFile: options.auditFile ?? null,
    auditMaxBytes: options.auditMaxBytes,
    confirmTimeoutMs: options.confirmTimeoutMs ?? 15000,
    actionLatencyMs: options.actionLatencyMs ?? 25,
    maxQueueSize: options.maxQueueSize ?? 64,
    maxConcurrentActions: limits.maxConcurrentActions,
    queueKeepFinished: limits.queueKeepFinished,
    sessionRetention: limits.sessionRetention,
    sessionTtlMs: limits.sessionTtlMs,
    auditScrubIntervalMs: options.auditScrubIntervalMs ?? 30000,
    // M1 入口只有 /rpc 与私有 /ws，不提供 Streamable HTTP /mcp。
    mcpHttp: false
  });
  const token = options.token ?? null;
  const backendConfig = options.backend ?? null;
  const backendClient = backendConfig?.baseUrl && backendConfig?.apiKey
    ? new BackendClient({
        baseUrl: backendConfig.baseUrl,
        apiKey: backendConfig.apiKey,
        timeoutMs: backendConfig.timeoutMs ?? 10000
      })
    : null;
  const runs = new Map();
  const sessionRuns = new Map();
  const runIndex = new Map();
  const finishedRuns = [];
  const configuredDataDir = envValue('DATA_DIR', null);
  const configuredRunState = envValue('RUN_STATE_FILE', null);
  const defaultRunStateFile = configuredRunState
    ? resolve(configuredRunState)
    : options.auditFile
      ? join(dirname(resolve(options.auditFile)), DEFAULT_RUN_STATE_FILE)
      : configuredDataDir
        ? join(resolve(configuredDataDir), DEFAULT_RUN_STATE_FILE)
        : join(homedir(), '.wordspirit', DEFAULT_RUN_STATE_FILE);
  const runStateFile = options.runStateFile === undefined ? defaultRunStateFile : options.runStateFile;
  const runStore = new RunStore({
    file: runStateFile,
    onError: (event, error) => {
      if (options.quiet !== true) {
        process.stderr.write(`[wordspirit][runs] ${event}: ${error.code ?? ''} ${error.message}\n`);
      }
      // 状态文件降级不能静默：审计链仍由 AuditLog 独立保证，这里只记元数据故障。
      service.audit.append(event, { ...error, component: 'run_store' }, { level: 'warn' });
    }
  }).init();
  const subscribers = new Map();
  const auditIndex = options.auditFile
    ? new AuditFileIndex({ file: options.auditFile, sweepIntervalMs: limits.auditSweepMs }).start()
    : null;
  const exportWriter = Object.prototype.hasOwnProperty.call(options, 'exportWriter')
    ? options.exportWriter
    : (options.exportDir ? createExportWriter({ exportDir: options.exportDir }) : null);
  const stats = {
    runsStarted: 0,
    runsEvicted: 0,
    eventsDropped: 0,
    sessionsReaped: 0,
    wsRejectedSession: 0,
    wsRejectedGlobal: 0,
    wsFrameTimeouts: 0,
    sseRejectedSession: 0,
    sseRejectedGlobal: 0
  };
  // 活动连接登记（N-1）：升级后的 WS socket 不在 http.Server 的关闭语义里，
  // 不自己记账就只能等外部 SIGKILL。SSE 与普通 socket 一并登记，关闭时统一收尾。
  const sockets = new Set();
  const wsConnections = new Set();
  const sseStreams = new Set();
  const wsSessionCounts = new Map();
  const sseSessionCounts = new Map();
  let closing = false;
  let closePromise = null;

  // 必须在开始监听前完成：恢复记录是终态，不对应任何可继续执行的内存 run。
  const recoveredRuns = runStore.recoverRunning();
  const pendingRecoveryAudits = runStore.list()
    .filter((stored) => stored.recovery && stored.recovery.audited !== true);
  const recoveryCandidates = [...new Map(
    [...recoveredRuns, ...pendingRecoveryAudits].map((run) => [run.runId, run])
  ).values()];
  let recoveryAuditEvents = [];
  if (options.auditFile) {
    // 只读归并动作结局；失败不阻止 run 记录恢复，审计链仍由 AuditLog/verify 判定。
    for (const file of listAuditSegments(options.auditFile)) {
      const read = readAuditEvents(file);
      if (read.ok) recoveryAuditEvents.push(...read.events);
    }
  }
  const plannedActions = planInterruptedActions(recoveryAuditEvents, recoveryCandidates);
  for (const action of plannedActions) {
    const already = new Set(recoveredActionIds(recoveryAuditEvents, action.runId));
    if (action.alreadyRecovered || already.has(action.actionId)) continue;
    const event = service.audit.append(
      'action.interrupted',
      {
        runId: action.runId,
        actionId: action.actionId,
        type: action.type,
        previousStatus: action.previousStatus,
        status: 'interrupted',
        outcome: action.outcome,
        reason: 'process_restart',
        replayed: false
      },
      { sessionId: action.sessionId, level: 'warn' }
    );
    if (event) recoveryAuditEvents.push(event);
  }
  for (const recovered of pendingRecoveryAudits) {
    const at = recovered.finishedAt ?? Date.now();
    // 恢复标记已落盘但审计尚未追加时再次崩溃：从已有审计恢复幂等判断，避免重复事件。
    const existingRecoveryAudit = recoveryAuditEvents.find(
      (event) => event.type === 'm1.run.finished'
        && event.data?.runId === recovered.runId
        && event.data?.recovered === true
    ) ?? service.audit.list({
      sessionId: recovered.sessionId,
      types: ['m1.run.finished'],
      limit: 100000
    }).find((event) => event.data?.runId === recovered.runId && event.data?.recovered === true);
    const event = existingRecoveryAudit ?? service.audit.append(
      'm1.run.finished',
      {
        runId: recovered.runId,
        status: 'interrupted',
        recovered: true,
        recoveryReason: recovered.recovery?.reason ?? 'process_restart',
        previousStatus: recovered.recovery?.previousStatus ?? 'running',
        finishedAt: at,
        replayed: false,
        replayedActions: false,
        finals: 0,
        final: null,
        actions: plannedActions
          .filter((action) => action.runId === recovered.runId)
          .map((action) => ({
            actionId: action.actionId,
            type: action.type,
            status: 'interrupted',
            outcome: action.outcome,
            replayed: false
          })),
        inFlightActionIds: plannedActions
          .filter((action) => action.runId === recovered.runId)
          .map((action) => action.actionId),
        aborted: false,
        abortReason: 'process_restart',
        audio: { released: true },
        recoverableResultVersion: 1
      },
      { sessionId: recovered.sessionId, level: 'warn' }
    );
    if (event) {
      runStore.markRecoveryAudited(recovered.runId, event.seq);
      runStore.update(recovered.runId, {
        finishSeq: event.seq,
        result: {
          ...(recovered.result ?? {}),
          status: 'interrupted',
          recovered: true,
          interrupted: true,
          actions: plannedActions
            .filter((action) => action.runId === recovered.runId)
            .map((action) => ({
              actionId: action.actionId,
              type: action.type,
              status: 'interrupted',
              error: { reason: 'process_restart', outcome: action.outcome, replayed: false }
            })),
          recovery: {
            ...(recovered.result?.recovery ?? {}),
            ...(recovered.recovery ?? {}),
            inFlightActionIds: plannedActions.filter((action) => action.runId === recovered.runId).map((action) => action.actionId)
          }
        }
      });
    }
    runIndex.set(recovered.runId, {
      runId: recovered.runId,
      sessionId: recovered.sessionId,
      status: recovered.status,
      startedAt: recovered.startedAt,
      finishedAt: recovered.finishedAt,
      finishSeq: event?.seq ?? recovered.finishSeq ?? null,
      durationMs: recovered.durationMs ?? null,
      interrupted: true,
      recovered: true,
      recovery: recovered.recovery
    });
  }
  const retention = runStore.applyRetention({
    runKeep: limits.maxFinishedRuns,
    indexLimit: limits.runIndexLimit
  });
  const retainedRunIds = new Set(retention.retainedIds);
  for (const runId of retention.indexedIds) {
    const stored = runStore.get(runId);
    if (!stored) continue;
    runIndex.set(runId, {
      runId,
      sessionId: stored.sessionId,
      status: stored.status,
      startedAt: stored.startedAt,
      finishedAt: stored.finishedAt,
      finishSeq: stored.finishSeq,
      durationMs: stored.durationMs,
      recovered: stored.recovery !== null
    });
  }
  for (const runId of retainedRunIds) {
    const stored = runStore.get(runId);
    if (!stored) continue;
    const restored = {
      ...stored,
      recovered: true,
      abort: () => ({
        accepted: false,
        duplicate: true,
        alreadyFinished: true,
        status: stored.status,
        abortReason: stored.abortReason ?? null
      })
    };
    runs.set(runId, restored);
    finishedRuns.push(runId);
    if (stored.sessionId) sessionRuns.set(stored.sessionId, restored);
  }
  finishedRuns.sort((a, b) => {
    const left = runs.get(a);
    const right = runs.get(b);
    return (left?.finishSeq ?? 0) - (right?.finishSeq ?? 0)
      || (left?.finishedAt ?? 0) - (right?.finishedAt ?? 0);
  });

  function bumpCount(map, key, delta) {
    const next = (map.get(key) ?? 0) + delta;
    if (next <= 0) map.delete(key);
    else map.set(key, next);
  }

  /** 把 run 收尾：收缩事件、登记会话已结束、按上限淘汰最老的已结束 run。 */
  function finalizeRun(run) {
    if (run.events && run.events.length > 32) {
      stats.eventsDropped += run.events.length - 32;
      run.events = run.events.slice(-32);
    }
    service.noteSessionFinished(run.sessionId);
    finishedRuns.push(run.runId);
    while (finishedRuns.length > limits.maxFinishedRuns) {
      const runId = finishedRuns.shift();
      const evicted = runs.get(runId);
      if (!evicted) continue;
      // 与内存淘汰语义一致：只长期保留摘要，完整 result 随实时对象释放。
      runStore.update(runId, { result: null });
      runIndex.set(runId, {
        runId,
        sessionId: evicted.sessionId,
        status: evicted.status,
        startedAt: evicted.startedAt,
        finishedAt: evicted.finishedAt,
        finishSeq: evicted.finishSeq ?? null,
        durationMs: evicted.durationMs ?? null,
        recovered: evicted.recovered === true,
        recovery: evicted.recovery ?? null
      });
      runs.delete(runId);
      if (sessionRuns.get(evicted.sessionId) === evicted) sessionRuns.delete(evicted.sessionId);
      stats.runsEvicted += 1;
    }
    while (runIndex.size > limits.runIndexLimit) {
      const oldest = runIndex.keys().next().value;
      runIndex.delete(oldest);
      runStore.remove(oldest);
    }
  }

  function subscribe(sessionId, fn) {
    if (!subscribers.has(sessionId)) subscribers.set(sessionId, new Set());
    subscribers.get(sessionId).add(fn);
    return () => {
      const set = subscribers.get(sessionId);
      if (!set) return;
      set.delete(fn);
      if (set.size === 0) subscribers.delete(sessionId);
    };
  }

  function broadcast(sessionId, frame) {
    for (const fn of subscribers.get(sessionId) ?? []) {
      try {
        fn(frame);
      } catch {
        // 订阅者断开不影响运行。
      }
    }
  }

  function startRun(body = {}) {
    const asrDefaults = options.asrConfig
      ? { ...options.asrConfig, mode: options.asrConfig.mode }
      : {};
    const asrConfig = resolveAsrConfig({
      body,
      args: options.asrConfig ? {
        asr: asrDefaults.mode,
        paraformerModelDir: asrDefaults.paraformerModelDir,
        paraformerPython: asrDefaults.paraformerPython,
        paraformerThreads: asrDefaults.paraformerThreads,
        whisperUrl: asrDefaults.whisperUrl,
        whisperFlavor: asrDefaults.whisperFlavor,
        whisperLanguage: asrDefaults.whisperLanguage,
        whisperTimeoutMs: asrDefaults.whisperTimeoutMs,
        asrEndSilenceMs: asrDefaults.vadEndSilenceMs,
        asrPartialIntervalMs: asrDefaults.partialIntervalMs,
        asrFrontend: asrDefaults.frontend,
        asrGlossary: asrDefaults.glossary,
        asrGlossaryPath: asrDefaults.glossaryPath,
        ...(asrDefaults.explicitGlossaryMinTermChars
          ? { asrGlossaryMinTermChars: asrDefaults.glossaryMinTermChars } : {}),
        ...(asrDefaults.explicitGlossaryMaxChanges
          ? { asrGlossaryMaxChanges: asrDefaults.glossaryMaxChangesPerSegment } : {}),
        asrGlossaryMaxSyllableDistance: asrDefaults.glossaryMaxSyllableDistance,
        asrGlossaryBoundaryGuard: asrDefaults.glossaryBoundaryGuard,
      } : {},
      defaults: asrDefaults,
    });
    if (asrConfig.mode === 'invalid') {
      const err = new Error('asr 只能是 mock/streaming/paraformer/whisper/auto');
      err.statusCode = 400;
      throw err;
    }
    if (asrConfig.invalid.length > 0) {
      const err = new Error(`非法 ASR 配置：${asrConfig.invalid.join(', ')}`);
      err.statusCode = 400;
      throw err;
    }
    const input = resolve(String(body.input ?? 'demo.wav'));
    let wav;
    try {
      wav = readWav(input);
    } catch (err) {
      err.statusCode = 422;
      throw err;
    }
    const approval = body.approval ?? 'pending';
    if (!['approve', 'deny', 'pending'].includes(approval)) {
      const err = new Error('approval 只能是 approve/deny/pending');
      err.statusCode = 422;
      throw err;
    }
    const session = service.createSession({
      defaultUtterance: body.utterance ?? '删除下载目录里的演示文件',
      partialEveryMs: Number(body.partialEveryMs ?? 160),
      llmDelayMs: Number(body.llmDelayMs ?? 4),
      actionTimeoutMs: Number(body.actionTimeoutMs ?? 6000),
      confirmTimeoutMs: Number(body.confirmTimeoutMs ?? options.confirmTimeoutMs ?? 15000),
      // 语音叫停：默认开启；body.voiceStop 可按会话覆盖 { enabled, phrases }。
      voiceStop: body.voiceStop ?? options.voiceStop ?? undefined
    });
    const controller = new AbortController();
    const run = {
      runId: newId('run'),
      sessionId: session.id,
      status: 'running',
      startedAt: Date.now(),
      finishedAt: null,
      input,
      wav: { durationMs: wav.durationMs, sampleRate: wav.sampleRate, channels: wav.channels },
      durationMs: null,
      events: [],
      eventCount: 0,
      eventsTruncated: false,
      result: null,
      abort: null,
      aborting: false,
      abortReason: null,
      finalized: false,
      audioState: body.asr === 'mock' ? 'released' : 'idle'
    };
    run.abort = (reason = 'aborted') => {
      // 终态优先：已终结的运行再叫停，如实回终态，不得因为 aborting 残留而谎报“还在跑”。
      if (run.finalized || run.status !== 'running') {
        return {
          accepted: false,
          duplicate: true,
          alreadyFinished: true,
          status: run.status,
          abortReason: run.abortReason
        };
      }
      // 幂等：已经叫停过的运行再叫停，返回同一结论，不重复 abort/审计。
      if (run.aborting) {
        return { accepted: true, duplicate: true, alreadyFinished: false, status: 'running', abortReason: run.abortReason };
      }
      run.aborting = true;
      run.abortReason = reason;
      runStore.put(run);
      controller.abort(reason);
      try {
        // 兜底：runSession 的信号监听是同步注册的，这里再叫一次是幂等的，
        // 保证即使监听尚未注册也不会出现“受理了但没停”。
        session.abort(reason);
      } catch {
        // 已结束。
      }
      return { accepted: true, duplicate: false, alreadyFinished: false, status: 'running', abortReason: reason };
    };
    runs.set(run.runId, run);
    sessionRuns.set(session.id, run);
    stats.runsStarted += 1;
    // 先落盘 running 再返回 202：随后任意时刻 SIGKILL 都能在下次启动收敛为 interrupted。
    runStore.put(run);
    service.audit.append('m1.run.started', {
      runId: run.runId,
      startedAt: run.startedAt,
      input,
      wav: run.wav,
      asrMode: body.asr === 'mock' ? 'mock' : 'streaming',
      approval
    }, { sessionId: session.id });

    let backend = null;
    if (backendClient && body.backend !== false) {
      backend = new BackendSync({
        client: backendClient,
        deviceId: String(body.deviceId ?? backendConfig.deviceId ?? 'skydive-m1-server'),
        transcriptMode: body.transcriptMode ?? backendConfig.transcriptMode ?? 'server',
        syncPartials: body.syncPartials === true || backendConfig.syncPartials === true,
        targetDrift: body.targetDrift ?? backendConfig.targetDrift ?? null,
        required: body.backendRequired ?? backendConfig.required !== false
      });
    }
    run.backend = backend;

    const promise = runSession({
      service,
      session,
      pcm: wav.pcm,
      input,
      asrMode: asrConfig.mode,
      asrConfig,
      sampleRate: wav.sampleRate,
      channels: wav.channels,
      frameMs: Number(body.frameMs ?? 20),
      pace: body.pace === 'realtime' ? 'realtime' : 'fast',
      utterance: body.utterance ?? null,
      approval,
      signal: controller.signal,
      runId: run.runId,
      exportDir: body.exportDir ?? options.exportDir ?? resolve('var/exports'),
      writeExport: body.writeExport !== false,
      exportWriter,
      backend,
      audioChunkSeconds: Number(body.audioChunkSeconds ?? backendConfig?.audioChunkSeconds ?? 1),
      onAudio: (state) => {
        run.audioState = state === 'release' ? 'released' : 'open';
      },
      onEvent: (msg) => {
        // 环形保留：长跑里 run.events 只增不删是内存单调增长的主因之一。
        run.events.push(msg);
        run.eventCount += 1;
        if (run.events.length > limits.maxRunEvents) {
          stats.eventsDropped += 1;
          run.events.shift();
          run.eventsTruncated = true;
        }
        broadcast(session.id, { type: 'event', event: msg });
      }
    })
      .then((result) => {
        run.finalized = true;
        // 终结即复位：`aborting` 只表示“已受理、还在收尾”，不能留到终态。
        run.aborting = false;
        run.status = result.status;
        run.result = result;
        run.finishedAt = Date.now();
        run.durationMs = Math.max(0, run.finishedAt - run.startedAt);
        run.audioState = result.audio?.released ? 'released' : run.audioState;
        run.finishSeq = service.audit.list({
          sessionId: run.sessionId,
          types: ['m1.run.finished'],
          limit: 100000
        }).findLast?.((event) => event.data?.runId === run.runId)?.seq ?? null;
        runStore.put(run);
        broadcast(session.id, { type: 'result', result });
        finalizeRun(run);
        return result;
      })
      .catch((err) => {
        run.finalized = true;
        run.aborting = false;
        run.status = 'failed';
        run.result = { status: 'failed', error: { message: err?.message ?? String(err) } };
        run.finishedAt = Date.now();
        run.durationMs = Math.max(0, run.finishedAt - run.startedAt);
        const event = service.audit.append('m1.run.finished', {
          runId: run.runId,
          status: 'failed',
          resultSeq: (session.notifySeq ?? 0) + 1,
          finals: 0,
          final: null,
          actions: [],
          aborted: false,
          abortReason: null,
          error: { message: err?.message ?? String(err) },
          audio: { released: true },
          recoverableResultVersion: 1
        }, { sessionId: run.sessionId, level: 'error' });
        run.finishSeq = event?.seq ?? null;
        runStore.put(run);
        broadcast(session.id, { type: 'result', result: run.result });
        finalizeRun(run);
        return run.result;
      });

    run.promise = promise;
    return { runId: run.runId, sessionId: session.id, status: run.status, input, wav: run.wav };
  }

  function respondConfirmation(body = {}, sessionId = null) {
    let approved = body.approved === true;
    let reason = typeof body.reason === 'string' ? body.reason : null;
    let verdict = null;
    if (typeof body.phrase === 'string') {
      verdict = classifyConfirmation(body.phrase);
      approved = verdict.confirmed;
      reason = reason ?? `phrase:${verdict.reason ?? 'matched'}`;
    }
    const result = service.confirm.respond({
      confirmId: body.confirmId,
      approved,
      reason,
      sessionId
    });
    return { ...result, approved, reason, verdict };
  }

  /**
   * 四条入口（HTTP /confirm、JSON-RPC 单条/batch、WS confirm）共用这一个归属校验：
   * 缺 sessionId、票据不属于该会话一律拒绝；票据不存在时放行给下层报无待确认，
   * 避免用探测区分票据是否存在。
   */
  function authorizeConfirm(confirmId, sessionId) {
    if (typeof confirmId !== 'string' || confirmId.length === 0) {
      return { ok: false, status: 400, error: 'invalid_body' };
    }
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return { ok: false, status: 403, error: 'session_required' };
    }
    const record = service.confirm.pending.get(confirmId);
    if (!record) return { ok: true };
    const owner = record.entry?.sessionId ?? null;
    if (!owner) return { ok: false, status: 403, error: 'session_required' };
    if (owner !== sessionId) return { ok: false, status: 403, error: 'cross_session_denied' };
    return { ok: true };
  }

  const REDACTED_CONFIRM_ID = 'cfm_redacted';

  /** 无 token 时所有 HTTP/SSE 可见输出统一脱敏 confirmId，避免成为代批准票据来源。 */
  function redactConfirmIds(value) {
    if (Array.isArray(value)) return value.map(redactConfirmIds);
    if (value && typeof value === 'object') {
      const out = {};
      for (const [key, val] of Object.entries(value)) {
        out[key] = key === 'confirmId' && typeof val === 'string' ? REDACTED_CONFIRM_ID : redactConfirmIds(val);
      }
      return out;
    }
    return value;
  }

  function redactIfNoToken(value) {
    return token ? value : redactConfirmIds(value);
  }

  function abortResponse(run, outcome, reason) {
    // 先判终态再判在途：终态运行必须回真实 status，且 duplicate/alreadyFinished 都为 true。
    const finished = run.finalized === true || run.status !== 'running';
    const accepted = finished ? false : outcome.accepted === true;
    return {
      ok: true,
      aborted: accepted,
      duplicate: finished ? true : outcome.duplicate === true,
      alreadyFinished: finished || outcome.alreadyFinished === true,
      runId: run.runId,
      sessionId: run.sessionId,
      reason: reason ?? null,
      // 受理 → 运行还在收尾（aborting）；已终结 → 真实终态，便于客户端区分“停晚了”。
      runStatus: finished ? run.status : accepted ? 'aborting' : run.status,
      finalStatus: finished ? run.status : accepted ? null : run.status,
      abortReason: run.abortReason ?? null,
      pending: service.confirm.list({ sessionId: run.sessionId }).length,
      audioReleased: run.audioState !== 'open'
    };
  }

  function abortDenied(error, message) {
    const err = new Error(message);
    err.statusCode = 403;
    err.errorCode = error;
    throw err;
  }

  function authorizeAbortSession(payload, targetSessionId = null) {
    const sessionId = typeof payload.sessionId === 'string' && payload.sessionId.trim() ? payload.sessionId : '';
    if (!sessionId) {
      abortDenied('session_required', 'POST /abort 必须带非空 sessionId；runId 必须与该会话匹配');
    }
    if (targetSessionId && sessionId !== targetSessionId) {
      abortDenied('cross_session_denied', '叫停目标不属于该会话');
    }
    return sessionId;
  }

  function abortRun(body = {}) {
    const payload = body && typeof body === 'object' ? body : {};
    const reason = String(payload.reason ?? 'client_abort');
    const explicitSessionId = authorizeAbortSession(payload);

    // 目标解析顺序：runId → sessionId。runId 只是资源定位符，不能替代 sessionId 归属校验。
    if (typeof payload.runId === 'string' && payload.runId) {
      const run = runs.get(payload.runId);
      if (!run) {
        // 被有界保留淘汰或重启恢复的 run：仍按持久化摘要如实回终态，不能因为
        // “内存里没有”就 404，更不能让调用方误以为还能叫停。终态永不改写。
        const stored = runStore.get(payload.runId);
        const summary = stored ?? runIndex.get(payload.runId);
        if (!summary) {
          const err = new Error(`运行不存在：${payload.runId}`);
          err.statusCode = 404;
          throw err;
        }
        authorizeAbortSession(payload, summary.sessionId);
        return {
          ok: true,
          aborted: false,
          duplicate: true,
          alreadyFinished: true,
          runId: summary.runId,
          sessionId: summary.sessionId,
          reason,
          runStatus: summary.status,
          finalStatus: summary.status,
          abortReason: summary.abortReason ?? null,
          pending: 0,
          audioReleased: true,
          retained: false,
          ...(stored?.recovery ? { recovery: stored.recovery } : {})
        };
      }
      authorizeAbortSession(payload, run.sessionId);
      return abortResponse(run, run.abort(reason), reason);
    }

    {
      const sessionId = explicitSessionId;
      const run = sessionRuns.get(sessionId);
      if (run) {
        authorizeAbortSession(payload, run.sessionId);
        return abortResponse(run, run.abort(reason), reason);
      }
      if (!service.sessions.has(sessionId)) {
        // 重启后旧 VoiceSession 不在内存，但持久化 run 已给出唯一终态；按幂等迟到叫停处理。
        const stored = runStore.latestForSession(sessionId);
        if (stored) {
          authorizeAbortSession(payload, stored.sessionId);
          return {
            ok: true,
            aborted: false,
            duplicate: true,
            alreadyFinished: true,
            runId: stored.runId,
            sessionId: stored.sessionId,
            reason,
            runStatus: stored.status,
            finalStatus: stored.status,
            abortReason: stored.abortReason ?? null,
            pending: 0,
            audioReleased: true,
            retained: false,
            ...(stored.recovery ? { recovery: stored.recovery } : {})
          };
        }
        const err = new Error(`会话不存在：${sessionId}`);
        err.statusCode = 404;
        throw err;
      }
      const session = service.getSession(sessionId);
      // N-2：run 可能已被有界保留淘汰，此时只剩会话。会话已终结就只回真实终态：
      // 不调 session.abort()，否则会把 done 改成 aborted 并补一条 session.aborted 审计。
      if (TERMINAL_SESSION_STATES.has(session.state)) {
        return {
          ok: true,
          aborted: false,
          duplicate: true,
          alreadyFinished: true,
          runId: null,
          sessionId: session.id,
          reason,
          runStatus: session.state,
          finalStatus: session.state,
          abortReason: session.abortResult?.reason ?? null,
          pending: service.confirm.list({ sessionId: session.id }).length,
          audioReleased: true
        };
      }
      const result = session.abort(reason);
      return {
        ok: true,
        aborted: result.aborted === true,
        duplicate: result.duplicate === true,
        alreadyFinished: result.alreadyFinished === true,
        runId: null,
        sessionId: session.id,
        reason,
        runStatus: session.state,
        finalStatus: session.state,
        pending: service.confirm.list({ sessionId: session.id }).length,
        audioReleased: true
      };
    }
  }

  function sessionFor(sessionId) {
    const session = sessionId ? service.sessions.get(sessionId) : null;
    if (!session) {
      const err = new Error(`会话不存在：${sessionId ?? '(空)'}`);
      err.statusCode = 404;
      throw err;
    }
    return session;
  }

  async function route(req, res) {
    // 与 Node 桥接一致：Host/Origin 在任何副作用之前校验。
    if (!hostAllowed(req.headers.host)) {
      sendJson(res, 421, { error: 'invalid_host', hint: '只接受回环 Host 或 WORDSPIRIT_ALLOWED_HOSTS（旧 SKYDIVE_ALLOWED_HOSTS 回退）中的网关' });
      return;
    }
    const origin = String(req.headers.origin ?? '');
    if (origin && !originAllowed(origin)) {
      sendJson(res, 403, { error: 'origin_rejected', hint: '只接受回环来源或 WORDSPIRIT_ALLOWED_ORIGINS（旧 SKYDIVE_ALLOWED_ORIGINS 回退）中的来源' });
      return;
    }

    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    for (const [key, value] of Object.entries(corsHeaders(req))) res.setHeader(key, value);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && !isJsonRequest(req)) {
      sendJson(res, 415, { error: 'unsupported_media_type', hint: '副作用接口只接受 application/json' });
      return;
    }

    const publicPaths = new Set(['/', '/health']);
    if (token && !publicPaths.has(path)) {
      const header = String(req.headers.authorization ?? '');
      const bearer = header.toLowerCase().startsWith('bearer ') ? header.slice(7) : '';
      const alt = req.headers['x-skydive-token'];
      const query = url.searchParams.get('token') ?? '';
      if (![bearer, alt, query].some((candidate) => candidate && safeEqual(candidate, token))) {
        sendJson(res, 401, { error: 'unauthorized', hint: '需要 Authorization: Bearer <token> 或 ?token=' });
        return;
      }
    }

    if (req.method === 'GET' && (path === '/' || path === '/health')) {
      sendJson(res, 200, {
        ok: true,
        name: 'skydive-m1',
        version: '0.1.0',
        mock: { asr: 'mock-asr/wav', llm: 'mock-llm-1', actuator: 'mock' },
        backend: backendClient
          ? {
              enabled: true,
              url: backendConfig.baseUrl,
              mock: true,
              transcriptMode: backendConfig.transcriptMode ?? 'server',
              auth: 'bearer(env)'
            }
          : { enabled: false },
        endpoints: ['POST /listen', 'GET /runs/:runId', 'GET /events', 'POST /confirm', 'POST /abort', 'GET /audit', 'GET /audit/verify', 'GET /export', 'POST /rpc', 'WS /ws'],
        sessions: service.sessions.size,
        runs: runs.size,
        persistence: {
          enabled: runStore.status().enabled,
          durable: runStore.status().durable,
          degraded: runStore.status().readOnly || runStore.status().lastError !== null,
          recoveredRuns: recoveredRuns.length
        },
        recoveredRuns: recoveredRuns.length,
        audit: service.audit.head(),
        auditDegraded: service.audit.isDurable() !== true
      });
      return;
    }

    if (req.method === 'GET' && path === '/metrics') {
      // 只回计数与在跑 run，不再把全部历史 run 序列化（长跑里那是 O(会话数) 的 /metrics）。
      const runList = [...runs.values()];
      const running = runList
        .filter((run) => run.status === 'running')
        .map((run) => ({ runId: run.runId, sessionId: run.sessionId, status: run.status, aborting: run.aborting }));
      sendJson(res, 200, {
        ok: true,
        runs: running,
        runsRunning: running.length,
        runsRetained: runList.length,
        runsTotal: stats.runsStarted,
        runsEvicted: stats.runsEvicted,
        runEventsDropped: stats.eventsDropped,
        runStore: runStore.status(),
        recoveryAuditsPending: runStore.list()
          .filter((stored) => stored.recovery && stored.recovery.audited !== true).length,
        exports: exportWriter ? { ...exportWriter.stats } : null,
        audio: {
          active: runList.filter((run) => run.audioState === 'open').length,
          runs: runList.map((run) => ({ runId: run.runId, state: run.audioState }))
        },
        // R-14：连接上限与拒绝计数，运维侧可直接据此调参或告警。
        connections: {
          shuttingDown: closing,
          ws: {
            active: wsConnections.size,
            limit: limits.maxWsConnections,
            perSessionLimit: limits.maxWsConnectionsPerSession,
            bySession: Object.fromEntries(wsSessionCounts),
            rejectedSession: stats.wsRejectedSession,
            rejectedGlobal: stats.wsRejectedGlobal,
            frameTimeouts: stats.wsFrameTimeouts,
            frameTimeoutMs: limits.wsFrameTimeoutMs,
            closeGraceMs: limits.wsCloseGraceMs
          },
          sse: {
            active: sseStreams.size,
            limit: limits.maxSseConnections,
            perSessionLimit: limits.maxSseConnectionsPerSession,
            bySession: Object.fromEntries(sseSessionCounts),
            rejectedSession: stats.sseRejectedSession,
            rejectedGlobal: stats.sseRejectedGlobal
          },
          sockets: sockets.size
        },
        ...service.metrics()
      });
      return;
    }

    if (req.method === 'POST' && path === '/listen') {
      const body = await readJsonBody(req, MAX_BODY_BYTES);
      if (!body || typeof body !== 'object') {
        sendJson(res, 400, { error: 'invalid_body', hint: '需要 JSON：{"input":"demo.wav","pace":"fast","approval":"approve"}' });
        return;
      }
      const started = startRun(body);
      sendJson(res, 202, { ok: true, ...started, events: `/events?sessionId=${encodeURIComponent(started.sessionId)}` });
      return;
    }

    if (req.method === 'GET' && path.startsWith('/runs/')) {
      const runId = decodeURIComponent(path.slice('/runs/'.length));
      const run = runs.get(runId);
      if (!run) {
        // 优先读持久化记录：重启恢复和被淘汰的 run 都不再因进程内存清空而 404。
        const stored = runStore.get(runId);
        if (stored) {
          const terminal = stored.finalized === true || stored.finishedAt !== null || stored.status !== 'running';
          sendJson(res, 200, redactIfNoToken({
            ok: true,
            runId: stored.runId,
            sessionId: stored.sessionId,
            status: stored.status,
            retained: false,
            persisted: runStore.isDurable(stored.runId),
            aborting: false,
            finalized: terminal,
            audio: {
              source: stored.result?.audio?.source ?? (stored.audioState === 'open' ? 'wav-file' : null),
              state: stored.audioState,
              released: stored.audioState !== 'open'
            },
            createdAt: stored.createdAt,
            updatedAt: stored.updatedAt,
            startedAt: stored.startedAt,
            finishedAt: stored.finishedAt,
            durationMs: stored.durationMs ?? null,
            input: stored.input,
            wav: stored.wav,
            abortReason: stored.abortReason,
            recovery: stored.recovery,
            result: stored.result
          }));
          return;
        }
        // 状态文件未启用/损坏时，仍保留本次进程内的有界淘汰摘要。
        const summary = runIndex.get(runId);
        if (summary) {
          sendJson(res, 200, { ok: true, ...summary, retained: false, persisted: false, result: null });
          return;
        }
        sendJson(res, 404, {
          error: 'run_not_found',
          runId,
          ...(runStore.loadError ? { persistenceDegraded: true } : {})
        });
        return;
      }
      sendJson(res, 200, redactIfNoToken({
        ok: true,
        runId: run.runId,
        sessionId: run.sessionId,
        status: run.status,
        retained: true,
        persisted: runStore.has(run.runId) && runStore.isDurable(run.runId),
        recovered: run.recovered === true || (run.recovery !== null && run.recovery !== undefined),
        interrupted: run.status === 'interrupted',
        aborting: run.aborting === true && run.finalized !== true && run.status === 'running',
        finalized: run.finalized === true,
        audio: { source: run.result?.audio?.source ?? (run.audioState === 'open' ? 'wav-file' : null), state: run.audioState, released: run.audioState !== 'open' },
        createdAt: run.createdAt ?? run.startedAt,
        updatedAt: runStore.get(run.runId)?.updatedAt ?? null,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        durationMs: run.durationMs ?? (run.finishedAt ? run.finishedAt - run.startedAt : null),
        input: run.input,
        wav: run.wav,
        abortReason: run.abortReason,
        recovery: run.recovery ?? null,
        result: run.result
      }));
      return;
    }

    if (req.method === 'GET' && path === '/events') {
      const sessionId = url.searchParams.get('sessionId');
      const session = sessionFor(sessionId);
      const from = Number(url.searchParams.get('from') ?? 0);
      const run = sessionRuns.get(session.id);
      // R-14：SSE 长连接同样要有上限，否则一个客户端开几千条就能把服务端拖死。
      if (sseStreams.size >= limits.maxSseConnections) {
        stats.sseRejectedGlobal += 1;
        sendJson(res, 429, {
          error: 'too_many_connections',
          scope: 'global',
          limit: limits.maxSseConnections,
          active: sseStreams.size,
          hint: 'SSE 全局连接数已达上限，请稍后重试或复用已有连接'
        }, { 'Retry-After': '1' });
        return;
      }
      const sessionSse = sseSessionCounts.get(session.id) ?? 0;
      if (sessionSse >= limits.maxSseConnectionsPerSession) {
        stats.sseRejectedSession += 1;
        sendJson(res, 429, {
          error: 'too_many_connections',
          scope: 'session',
          limit: limits.maxSseConnectionsPerSession,
          active: sessionSse,
          sessionId: session.id,
          hint: '该会话的 SSE 连接数已达上限，请复用一个连接'
        }, { 'Retry-After': '1' });
        return;
      }
      sseStreams.add(res);
      bumpCount(sseSessionCounts, session.id, 1);
      sseHead(res);
      writeSse(res, 'hello', {
        mode: 'session',
        sessionId: session.id,
        state: session.state,
        run: run ? { runId: run.runId, status: run.status } : null
      });
      for (const msg of session.eventsSince(from)) writeSse(res, 'message', redactIfNoToken(msg));
      if (run?.result) writeSse(res, 'result', redactIfNoToken(run.result));
      const unsubscribe = subscribe(session.id, (frame) => {
        if (frame.type === 'event') writeSse(res, 'message', redactIfNoToken(frame.event));
        else if (frame.type === 'result') writeSse(res, 'result', redactIfNoToken(frame.result));
      });
      const ping = setInterval(() => {
        if (!res.writableEnded) res.write(': ping\n\n');
      }, 15000);
      ping.unref?.();
      res.on('close', () => {
        clearInterval(ping);
        unsubscribe();
        sseStreams.delete(res);
        bumpCount(sseSessionCounts, session.id, -1);
      });
      return;
    }

    if (req.method === 'POST' && path === '/confirm') {
      const body = await readJsonBody(req, MAX_BODY_BYTES);
      if (!body || typeof body.confirmId !== 'string') {
        sendJson(res, 400, { error: 'invalid_body', hint: '需要 {"confirmId":"cfm_...","approved":true} 或 {"phrase":"确认"}' });
        return;
      }
      // 确认必须绑定会话：没有 sessionId、会话不匹配一律拒绝，不能只靠 Origin/浏览器语义。
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
      const auth = authorizeConfirm(body.confirmId, sessionId);
      if (!auth.ok) {
        sendJson(res, auth.status, {
          error: auth.error,
          hint: auth.error === 'session_required'
            ? 'POST /confirm 必须带 sessionId；确认只能由发起该会话的客户端应答'
            : auth.error === 'cross_session_denied'
              ? '确认请求不属于该会话'
              : undefined
        });
        return;
      }
      try {
        sendJson(res, 200, { ok: true, ...respondConfirmation(body, sessionId) });
      } catch (err) {
        if (err?.code === -32009) {
          sendJson(res, 403, { error: 'cross_session_denied', message: err.message });
          return;
        }
        sendJson(res, err?.code === -32602 ? 400 : 500, { error: 'confirm_failed', message: err?.message ?? String(err) });
      }
      return;
    }

    if (req.method === 'POST' && path === '/abort') {
      const body = await readJsonBody(req, MAX_BODY_BYTES);
      try {
        sendJson(res, 200, { ...abortRun(body ?? {}) });
      } catch (err) {
        if (err?.errorCode) {
          sendJson(res, err.statusCode ?? 403, { error: err.errorCode, message: err.message });
          return;
        }
        sendJson(res, err.statusCode ?? 500, {
          error: 'abort_failed',
          message: err?.message ?? String(err),
          ...(err?.candidates ? { candidates: err.candidates } : {})
        });
      }
      return;
    }

    if (req.method === 'GET' && path === '/audit') {
      const events = service.audit.list({
        since: Number(url.searchParams.get('since') ?? 0),
        limit: Math.min(10000, Math.max(1, Number(url.searchParams.get('limit') ?? 200))),
        sessionId: url.searchParams.get('sessionId'),
        types: url.searchParams.get('types') ? url.searchParams.get('types').split(',') : null
      });
      // 默认只校验追加段（O(新增字节)，稳态 ~0 ms）；?full=1 走全文件重算。
      const full = url.searchParams.get('full') === '1';
      const fileVerify = auditIndex ? auditIndex.verify({ full }) : (options.auditFile ? verifyAuditFile(options.auditFile) : null);
      sendJson(res, 200, {
        ok: true,
        count: events.length,
        head: service.audit.head(),
        memoryVerify: service.audit.verify(),
        fileVerify,
        confirmIdRedacted: !token,
        events: redactIfNoToken(events)
      });
      return;
    }

    if (req.method === 'GET' && path === '/audit/verify') {
      // 对账入口：保持批次 6 的全量口径（内存链 + 文件链 + 锚点 + 会话收尾），
      // 不走 /audit 的尾部增量路径，避免把“快速路径看不见的旧字节改写”当成通过。
      const memoryVerify = service.audit.verify({ allowEmpty: true, full: true });
      const fileVerify = options.auditFile ? verifyAuditFile(options.auditFile) : null;
      const degraded = service.audit.isDurable() !== true;
      const incomplete = fileVerify ? fileVerify.incomplete === true : false;
      // 落盘不可用、链不完整（头/尾缺失）、有未收尾会话时都不能返回 200。
      const ok = memoryVerify.ok === true
        && (!fileVerify || (fileVerify.ok === true && incomplete === false))
        && degraded === false;
      sendJson(res, ok ? 200 : 409, { ok, degraded, incomplete, memoryVerify, fileVerify });
      return;
    }

    if (req.method === 'GET' && path === '/export') {
      const sessionId = url.searchParams.get('sessionId');
      const session = sessionFor(sessionId);
      const run = sessionRuns.get(session.id) ?? null;
      const payload = redactIfNoToken(buildSessionExport({ service, session, run }));
      const body = `${JSON.stringify(payload, null, 2)}\n`;
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        // 下载文件名保留旧前缀，避免既有自动化按 skydive-<session>.json 查找。
        'Content-Disposition': `attachment; filename="skydive-${session.id}.json"`
      });
      res.end(body);
      return;
    }

    if (req.method === 'POST' && path === '/rpc') {
      const payload = await readJsonBody(req, MAX_BODY_BYTES);
      if (payload === undefined) {
        sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: '空请求体' } });
        return;
      }
      // JSON-RPC 是独立确认入口（单条与 batch）：先走同一归属校验，任一非法整批拒绝，
      // 避免绕过 HTTP /confirm 与 WS confirm 的会话绑定。
      const entries = Array.isArray(payload) ? payload : [payload];
      const confirmCalls = entries.filter((item) => item && item.method === 'confirm.respond');
      for (const item of confirmCalls) {
        const auth = authorizeConfirm(item.params?.confirmId, item.params?.sessionId);
        if (!auth.ok) {
          sendJson(res, auth.status, {
            jsonrpc: '2.0',
            id: item.id ?? null,
            error: {
              code: auth.error === 'cross_session_denied' || auth.error === 'session_required' ? -32009 : -32602,
              message: auth.error,
              data: { hint: 'confirm.respond 必须带本会话的 sessionId；不接受跨会话代批准' }
            }
          });
          return;
        }
      }
      const response = await service.handleMessage(JSON.stringify(payload), makeHttpTransport());
      if (response === null) {
        res.writeHead(204);
        res.end();
        return;
      }
      sendJson(res, 200, redactIfNoToken(response));
      return;
    }

    sendJson(res, 404, { error: 'not_found', path, hint: '见 README「HTTP/WS」' });
  }

  const server = createServer((req, res) => {
    route(req, res).catch((err) => {
      if (!res.writableEnded) {
        sendJson(res, err?.statusCode ?? 500, { error: 'internal_error', message: err?.message ?? String(err) });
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
  // 普通 HTTP / SSE 连接也登记：关闭时若只关了 WS，keep-alive 与半开连接仍会拖住 server.close()。
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  const detachWs = attachWebSocket(server, {
    path: '/ws',
    maxPayload: 8 * 1024 * 1024,
    frameTimeoutMs: limits.wsFrameTimeoutMs,
    closeGraceMs: limits.wsCloseGraceMs,
    authorize: (req, url) => {
      // 关闭中不再接受新升级请求。
      if (closing) return false;
      if (!hostAllowed(req.headers.host)) return false;
      const origin = String(req.headers.origin ?? '');
      if (origin && !originAllowed(origin)) return false;
      if (!token) return true;
      const query = url.searchParams.get('token') ?? '';
      const header = String(req.headers.authorization ?? '');
      const bearer = header.toLowerCase().startsWith('bearer ') ? header.slice(7) : '';
      return [query, bearer].some((candidate) => candidate && safeEqual(candidate, token));
    },
    onConnection: (conn, req, url) => {
      // 单连接异常只影响该连接，不得冒泡成未捕获异常杀进程。
      conn.on('error', () => {});
      conn.on('frameTimeout', () => {
        stats.wsFrameTimeouts += 1;
      });
      if (token) {
        const query = url.searchParams.get('token') ?? '';
        const header = String(req.headers.authorization ?? '');
        const bearer = header.toLowerCase().startsWith('bearer ') ? header.slice(7) : '';
        if (![query, bearer].some((candidate) => candidate && safeEqual(candidate, token))) {
          conn.close(4401, 'unauthorized');
          return;
        }
      }
      // R-14：连接上限先看全局。超限不握手进入业务，发一条 error 后 1013 关闭。
      if (wsConnections.size >= limits.maxWsConnections) {
        stats.wsRejectedGlobal += 1;
        conn.sendJson({
          type: 'error',
          error: 'too_many_connections',
          scope: 'global',
          limit: limits.maxWsConnections,
          hint: 'WS 全局连接数已达上限，请稍后重试或复用已有连接'
        });
        conn.close(1013, 'connection_limit');
        return;
      }
      wsConnections.add(conn);
      const state = { sessionId: null, runId: null, unsubscribe: null, bound: false };
      conn.sendJson({
        type: 'ready',
        server: 'skydive-m1',
        audio: { format: 'pcm16le', sampleRate: 16000, channels: 1, transport: 'http-wav' },
        hints: ['listen', 'confirm', 'abort', 'subscribe']
      });

      function releaseSlot() {
        if (state.bound && state.sessionId) bumpCount(wsSessionCounts, state.sessionId, -1);
        state.bound = false;
      }

      /** 绑定会话；返回 false 表示该会话的 WS 连接数已满。 */
      function bind(sessionId, seen = null) {
        if (!(state.bound && state.sessionId === sessionId)) {
          const active = wsSessionCounts.get(sessionId) ?? 0;
          if (active >= limits.maxWsConnectionsPerSession) return false;
          releaseSlot();
          bumpCount(wsSessionCounts, sessionId, 1);
          state.bound = true;
        }
        state.unsubscribe?.();
        state.sessionId = sessionId;
        state.unsubscribe = subscribe(sessionId, (frame) => {
          if (frame.type === 'event' && seen?.has(frame.event)) return;
          try {
            conn.sendJson(frame.type === 'event' ? { type: 'event', event: frame.event } : { type: 'result', result: frame.result });
          } catch {
            // 连接已断开。
          }
        });
        return true;
      }

      function rejectSessionLimit(sessionId) {
        stats.wsRejectedSession += 1;
        conn.sendJson({
          type: 'error',
          error: 'too_many_connections',
          scope: 'session',
          limit: limits.maxWsConnectionsPerSession,
          sessionId,
          hint: '该会话的 WS 连接数已达上限，请复用一个连接'
        });
        conn.close(1013, 'connection_limit');
      }

      conn.on('message', async (data, isBinary) => {
        if (isBinary) {
          conn.sendJson({ type: 'error', error: 'binary_audio_not_enabled', hint: 'M1 的 WAV 喂入由 POST /listen 或 WS listen 驱动' });
          return;
        }
        let msg;
        try {
          msg = JSON.parse(String(data));
        } catch {
          conn.sendJson({ type: 'error', error: 'parse_error' });
          return;
        }
        try {
          if (msg.type === 'listen') {
            const started = startRun({ ...msg, input: msg.input ?? 'demo.wav' });
            state.runId = started.runId;
            const run = runs.get(started.runId);
            const initial = new Set(run?.events ?? []);
            if (!bind(started.sessionId, initial)) {
              run?.abort('connection_limit');
              rejectSessionLimit(started.sessionId);
              return;
            }
            // 补发启动瞬间已经产生的事件。
            for (const event of initial) conn.sendJson({ type: 'event', event });
            conn.sendJson({ type: 'started', ...started });
            return;
          }
          if (msg.type === 'confirm') {
            if (typeof msg.confirmId !== 'string' || msg.confirmId.length === 0) {
              conn.sendJson({ type: 'error', error: 'invalid_body', code: -32602 });
              return;
            }
            // 与 HTTP /confirm 对齐：消息必须显式携带非空 sessionId，且同时匹配
            // 本连接绑定会话与票据归属。不能省略后回退到 state.sessionId，否则
            // 已绑定连接可绕过“请求参数与连接状态一致”的校验。
            if (typeof msg.sessionId !== 'string' || msg.sessionId.length === 0) {
              conn.sendJson({
                type: 'error',
                error: 'session_required',
                code: -32009,
                message: 'confirm 必须带 sessionId；先在本连接上 listen 或 subscribe 自己的会话'
              });
              return;
            }
            if (!state.sessionId || msg.sessionId !== state.sessionId) {
              conn.sendJson({ type: 'error', error: 'cross_session_denied', code: -32009, message: 'sessionId 与本连接绑定的会话不一致' });
              return;
            }
            const auth = authorizeConfirm(msg.confirmId, msg.sessionId);
            if (!auth.ok) {
              conn.sendJson({
                type: 'error',
                error: auth.error,
                ...(auth.error === 'cross_session_denied' || auth.error === 'session_required' ? { code: -32009 } : {}),
                message: '确认请求不属于本连接绑定的会话或缺少会话'
              });
              return;
            }
            conn.sendJson({ type: 'confirm.ack', ...respondConfirmation(msg, msg.sessionId) });
            return;
          }
          if (msg.type === 'abort') {
            if (typeof msg.sessionId !== 'string' || msg.sessionId.length === 0) {
              conn.sendJson({ type: 'error', error: 'session_required', code: -32009, message: 'abort 必须显式携带非空 sessionId' });
              return;
            }
            if (!state.sessionId || msg.sessionId !== state.sessionId) {
              conn.sendJson({ type: 'error', error: 'cross_session_denied', code: -32009, message: 'sessionId 与本连接绑定的会话不一致' });
              return;
            }
            try {
              conn.sendJson({ type: 'abort.ack', ...abortRun({ sessionId: msg.sessionId, runId: msg.runId ?? state.runId, reason: msg.reason }) });
            } catch (err) {
              conn.sendJson({
                type: 'error',
                error: err?.errorCode ?? 'abort_failed',
                ...(err?.errorCode ? { code: -32009 } : {}),
                message: err?.message ?? String(err)
              });
            }
            return;
          }
          if (msg.type === 'subscribe') {
            const session = sessionFor(msg.sessionId);
            // 未启用 token 时只允许订阅本连接自己创建的会话，避免借 sessionId 旁听他人确认票据。
            if (!token && session.id !== state.sessionId) {
              conn.sendJson({ type: 'error', error: 'cross_session_denied', message: '只能订阅本连接发起的会话' });
              return;
            }
            if (!bind(session.id)) {
              rejectSessionLimit(session.id);
              return;
            }
            for (const event of session.eventsSince(Number(msg.from ?? 0))) conn.sendJson({ type: 'event', event });
            const run = sessionRuns.get(session.id);
            if (run?.result) conn.sendJson({ type: 'result', result: run.result });
            return;
          }
          conn.sendJson({ type: 'error', error: 'unknown_type', type: msg.type });
        } catch (err) {
          conn.sendJson({ type: 'error', error: 'request_failed', message: err?.message ?? String(err) });
        }
      });

      conn.on('close', () => {
        state.unsubscribe?.();
        releaseSlot();
        wsConnections.delete(conn);
        const run = state.runId ? runs.get(state.runId) : state.sessionId ? sessionRuns.get(state.sessionId) : null;
        if (run?.status === 'running') run.abort('ws_disconnected');
      });
    }
  });

  return {
    server,
    service,
    runs,
    get port() {
      const address = server.address();
      return typeof address === 'object' && address ? address.port : null;
    },
    async listen({ port = 4587, host = '127.0.0.1' } = {}) {
      await new Promise((resolveListen, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          resolveListen();
        });
      });
      return this;
    },
    async close() {
      // 幂等：SIGINT/SIGTERM 连续到达、或调用方重复 close 时只收尾一次。
      if (closePromise) return closePromise;
      closing = true;
      closePromise = (async () => {
        // 1) 停止接受新连接：server.close() 立即停止 accept，回调要等连接清空。
        let closed = false;
        const serverClosed = new Promise((resolveClose) => {
          try {
            server.close(() => {
              closed = true;
              resolveClose();
            });
          } catch {
            // 未 listening（例如 listen 失败后清理）时直接算已关闭。
            closed = true;
            resolveClose();
          }
        });
        // 2) 在跑运行走正常叫停路径，避免收尾时留下未终结的 run。
        for (const run of runs.values()) {
          if (run.status === 'running') run.abort('server_close');
        }
        detachWs();
        // 3) 长连接主动收尾：WS 发 close 1001，SSE 结束响应。
        for (const conn of [...wsConnections]) {
          try {
            conn.close(1001, 'server_shutdown');
          } catch {
            // 已断开。
          }
        }
        for (const res of [...sseStreams]) {
          try {
            if (!res.writableEnded) res.end();
          } catch {
            // 已断开。
          }
        }
        // 4) 先给对端一个短窗口完成关闭握手；仍未清空就强制销毁，保证 2 秒硬上限内 resolve。
        if (!closed) await new Promise((resolveWait) => {
          const timer = setTimeout(resolveWait, SHUTDOWN_GRACE_MS);
          serverClosed.then(() => {
            clearTimeout(timer);
            resolveWait();
          });
        });
        if (!closed) {
          for (const conn of [...wsConnections]) {
            try {
              conn.destroy();
            } catch {
              // 已断开。
            }
          }
          for (const res of [...sseStreams]) {
            try {
              res.destroy();
            } catch {
              // 已断开。
            }
          }
          for (const socket of [...sockets]) {
            try {
              socket.destroy();
            } catch {
              // 已断开。
            }
          }
          const remaining = Math.max(0, SHUTDOWN_TIMEOUT_MS - SHUTDOWN_GRACE_MS);
          await new Promise((resolveWait) => {
            const timer = setTimeout(resolveWait, remaining);
            serverClosed.then(() => {
              clearTimeout(timer);
              resolveWait();
            });
          });
        }
        await service.close();
      })();
      return closePromise;
    }
  };
}

export async function startM1Server(options = {}) {
  const server = createM1Server(options);
  await server.listen({ port: options.port ?? 4587, host: options.host ?? '127.0.0.1' });
  return server;
}
