import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { performance } from 'node:perf_hooks';
import { join } from 'node:path';

const ROOT = '/workspace/cursor-swarm-agent-079ibngn/.work/soak-runtime';
const RELEASE = '/workspace/cursor-swarm-agent-079ibngn/.work/skydive-rss-fix/m1';
const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const found = args.find((x) => x.startsWith(`--${name}=`));
  return found ? found.slice(name.length + 3) : fallback;
};
const label = arg('label', 'soak');
const DURATION_SEC = Number(arg('duration', '1800'));
const BASELINE_SEC = Number(arg('baseline', '20'));
const PACE_MS = Number(arg('pace-ms', '0'));
const OUT = join(ROOT, 'evidence', label);
mkdirSync(OUT, { recursive: true });
const seedFrom = arg('seed-from', null);
if (seedFrom) {
  for (const name of ['audit.jsonl', 'audit.jsonl.head', 'runs.json']) {
    const source = join(seedFrom, name);
    if (existsSync(source)) copyFileSync(source, join(OUT, name));
  }
}
const TOKEN = 'soak-token-0.2.0';
const START_WALL = new Date();
const START = performance.now();
const deadline = () => loadStartedAt + DURATION_SEC * 1000;
let loadStartedAt = 0;
let stopping = false;
let server, serverLog = '';
let metricsTimer, auditTimer, healthTimer;
let heapTimer;
const heapSamples = new Map();
const latency = new Map();
const counters = new Map();
const operationLines = [];
const errors = [];
const fullAudits = [];
const sseStreams = new Set();
const wsClients = new Set();
let opSeq = 0;
let auditCursor = 0;

const iso = () => new Date().toISOString();
const elapsed = () => performance.now() - START;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function csvEscape(value) {
  if (value === null || value === undefined) return '';
  const s = String(value);
  return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}
function appendCsv(file, header, row) {
  const values = header.map((key) => csvEscape(row[key]));
  appendFileSync(file, values.join(',') + '\n');
}
const METRIC_HEADER = [
  'ts', 'elapsedSec', 'phase', 'pid', 'serverRssMiB', 'serverVmRSSKiB', 'serverVmSizeMiB',
  'serverCpuPercent', 'serverCpuUserJiffies', 'serverCpuSystemJiffies', 'serverThreads', 'serverFdCount', 'serverSocketFdCount',
  'generatorRssMiB', 'generatorCpuPercent', 'healthStatus', 'metricsLatencyMs',
  'runsRunning', 'runsRetained', 'runsTotal', 'runsEvicted', 'runEventsDropped', 'sessions', 'pendingConfirmations',
  'auditSeq', 'auditLastPersistedSeq', 'auditDegraded', 'auditVerifyOk',
  'wsActive', 'wsRejectedSession', 'wsRejectedGlobal', 'wsFrameTimeouts',
  'sseActive', 'sseRejectedSession', 'sseRejectedGlobal', 'registeredSockets',
  'queueActive', 'queueWaitingConfirmation', 'actionsTotal', 'exportsWritten', 'exportBytes',
  'loadElapsedSec', 'heapUsedMiB', 'heapTotalMiB', 'externalMiB', 'arrayBuffersMiB'
];
const OP_HEADER = ['seq', 'ts', 'elapsedSec', 'worker', 'iteration', 'category', 'status', 'outcome', 'latencyMs', 'bytes', 'sessionId', 'runId', 'detail'];
const opStream = join(OUT, 'operations.jsonl');
const errorStream = join(OUT, 'errors.jsonl');
writeFileSync(opStream, '');
writeFileSync(errorStream, '');
writeFileSync(join(OUT, 'metrics.csv'), METRIC_HEADER.join(',') + '\n');

function recordOp(input) {
  const row = {
    seq: ++opSeq, ts: iso(), elapsedSec: Number((elapsed() / 1000).toFixed(3)),
    worker: input.worker ?? 'main', iteration: input.iteration ?? null,
    category: input.category, status: input.status ?? 'ok', outcome: input.outcome ?? null,
    latencyMs: Number((input.latencyMs ?? 0).toFixed(3)), bytes: input.bytes ?? null,
    sessionId: input.sessionId ?? null, runId: input.runId ?? null,
    detail: input.detail ? String(input.detail).slice(0, 1000) : null
  };
  appendFileSync(opStream, JSON.stringify(row) + '\n');
  const arr = latency.get(row.category) ?? [];
  arr.push(row.latencyMs);
  latency.set(row.category, arr);
  const key = `${row.category}:${row.status}`;
  counters.set(key, (counters.get(key) ?? 0) + 1);
  if (row.status === 'error') {
    errors.push(row);
    appendFileSync(errorStream, JSON.stringify(row) + '\n');
  }
  return row;
}

async function timed(category, worker, iteration, fn, { sessionId, runId } = {}) {
  const started = performance.now();
  try {
    const result = await fn();
    const latencyMs = performance.now() - started;
    recordOp({ category, worker, iteration, latencyMs, status: result?.error ? 'error' : 'ok', outcome: result?.outcome ?? result?.statusCode ?? null, bytes: result?.bytes, sessionId, runId: result?.runId ?? runId, detail: result?.error });
    return result;
  } catch (err) {
    const latencyMs = performance.now() - started;
    recordOp({ category, worker, iteration, latencyMs, status: 'error', outcome: 'exception', sessionId, runId, detail: err?.stack || err?.message || String(err) });
    return { error: err, latencyMs };
  }
}

async function freePort() {
  return new Promise((resolvePromise, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolvePromise(p)); });
  });
}
async function waitFor(fn, { timeoutMs = 15000, intervalMs = 100, label: text = 'condition' } = {}) {
  const started = performance.now();
  let lastError;
  while (performance.now() - started < timeoutMs) {
    try { const v = await fn(); if (v) return v; } catch (e) { lastError = e; }
    await sleep(intervalMs);
  }
  throw new Error(`waitFor timeout: ${text}; ${lastError?.message ?? ''}`);
}
async function api(path, { method = 'GET', body, timeoutMs = 30000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`HTTP timeout ${timeoutMs}ms`)), timeoutMs);
  try {
    const res = await fetch(server.base + path, {
      method,
      signal: controller.signal,
      headers: { authorization: `Bearer ${TOKEN}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, headers: res.headers, text, json, bytes: Buffer.byteLength(text) };
  } finally { clearTimeout(timer); }
}

async function startHeapSampler(child, port) {
  let ws;
  let nextId = 1;
  const pending = new Map();
  try {
    const list = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
    const target = list.find((item) => item.type === 'node');
    if (!target?.webSocketDebuggerUrl) throw new Error('no node inspector target');
    ws = new WebSocket(target.webSocketDebuggerUrl);
    ws.addEventListener('message', (event) => {
      let msg;
      try { msg = JSON.parse(String(event.data)); } catch { return; }
      const waiter = pending.get(msg.id);
      if (!waiter) return;
      pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(msg.error.message));
      else waiter.resolve(msg.result);
    });
    await new Promise((resolvePromise, reject) => {
      ws.addEventListener('open', resolvePromise, { once: true });
      ws.addEventListener('error', () => reject(new Error('inspector ws error')), { once: true });
    });
    server.heapWs = ws;
    server.heapEval = (expression = 'JSON.stringify(process.memoryUsage())') => new Promise((resolvePromise, reject) => {
      const id = nextId++;
      pending.set(id, { resolve: resolvePromise, reject });
      ws.send(JSON.stringify({
        id,
        method: 'Runtime.evaluate',
        params: { expression, returnByValue: true }
      }));
    });
    server.heapCommand = (method, params = {}) => new Promise((resolvePromise, reject) => {
      const id = nextId++;
      pending.set(id, { resolve: resolvePromise, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  } catch (err) {
    server.heapError = err.message;
    try { ws?.close(); } catch {}
  }
}

async function sampleHeap() {
  if (!server?.heapEval || stopping) return;
  const key = Math.round(elapsed() / 1000);
  try {
    const result = await server.heapEval();
    const value = JSON.parse(result.result.value);
    heapSamples.set(key, { at: iso(), elapsedSec: elapsed() / 1000, ...value });
    appendFileSync(join(OUT, 'heap-memory.jsonl'), `${JSON.stringify({ at: iso(), elapsedSec: elapsed() / 1000, ...value })}\n`);
  } catch (err) {
    server.heapError = err.message;
  }
}

async function startServer() {
  const port = await freePort();
  const inspectPort = await freePort();
  const auditFile = join(OUT, 'audit.jsonl');
  const exportDir = join(OUT, 'exports');
  const argv = [`--inspect=127.0.0.1:${inspectPort}`, 'bin/wordspirit.mjs', 'serve', '--host', '127.0.0.1', '--port', String(port), '--audit-file', auditFile, '--export-dir', exportDir, '--token', TOKEN, '--confirm-timeout', '20000', '--action-latency', '25'];
  const child = spawn(process.execPath, argv, { cwd: RELEASE, env: { ...process.env, NODE_NO_WARNINGS: '1' } });
  server = { child, port, inspectPort, base: `http://127.0.0.1:${port}`, auditFile, exportDir, exitPromise: null, exit: null };
  server.exitPromise = new Promise((resolveExit) => child.once('exit', (code, signal) => {
    server.exit = { code, signal };
    resolveExit(server.exit);
  }));
  child.stdout.on('data', (d) => { serverLog += d.toString(); });
  child.stderr.on('data', (d) => { serverLog += d.toString(); });
  await waitFor(async () => {
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}: ${serverLog}`);
    return (await api('/health')).status === 200;
  }, { label: 'server health' });
  await startHeapSampler(child, inspectPort);
  writeFileSync(join(OUT, 'server-meta.json'), JSON.stringify({ pid: child.pid, port, inspectPort, argv, cwd: RELEASE, startedAt: iso(), durationSec: DURATION_SEC, baselineSec: BASELINE_SEC, heapSamplerError: server.heapError ?? null }, null, 2) + '\n');
}

function readProc(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
    // After comm: field 3 is fields[0]; utime=14 -> index 11, stime=15 -> 12, threads=20 -> 17.
    const utime = Number(fields[11]);
    const stime = Number(fields[12]);
    const threads = Number(fields[17]);
    const status = readFileSync(`/proc/${pid}/status`, 'utf8');
    const vmRss = Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1] ?? 0);
    const vmSize = Number(status.match(/^VmSize:\s+(\d+)/m)?.[1] ?? 0);
    let fds = [];
    try { fds = readdirSync(`/proc/${pid}/fd`); } catch {}
    let sockets = 0;
    for (const fd of fds) {
      try { if (readlinkSync(`/proc/${pid}/fd/${fd}`).startsWith('socket:[')) sockets++; } catch {}
    }
    return { utime, stime, threads, vmRssKiB: vmRss, vmSizeKiB: vmSize, fdCount: fds.length, socketFdCount: sockets };
  } catch (err) { return { gone: true, error: err.message }; }
}
let lastServerProc = null, lastGeneratorProc = null, lastCpuAt = 0;
const CLK_TCK = Number(readFileSync('/proc/self/stat', 'utf8').match(/\)\s/) ? 100 : 100);
function cpuPercent(prev, curr, wallMs) {
  if (!prev || !curr || wallMs <= 0) return 0;
  return ((curr.utime + curr.stime) - (prev.utime + prev.stime)) / CLK_TCK / (wallMs / 1000) * 100;
}
async function sample(phase) {
  if (!server) return;
  const now = performance.now();
  const proc = readProc(server.child.pid);
  const self = readProc(process.pid);
  const cpu = cpuPercent(lastServerProc, proc, now - lastCpuAt);
  const genCpu = cpuPercent(lastGeneratorProc, self, now - lastCpuAt);
  lastServerProc = proc; lastGeneratorProc = self; lastCpuAt = now;
  let healthStatus = null, metrics = null, metricsLatency = null;
  const started = performance.now();
  try {
    const health = await api('/health', { timeoutMs: 5000 });
    healthStatus = health.status;
    recordOp({ category: 'http_health', worker: 'sampler', latencyMs: performance.now() - started, status: health.status === 200 && health.json?.ok ? 'ok' : 'error', outcome: health.status, bytes: health.bytes });
  } catch (err) {
    recordOp({ category: 'http_health', worker: 'sampler', latencyMs: performance.now() - started, status: 'error', outcome: 'exception', detail: err.message });
  }
  const metricsStarted = performance.now();
  try {
    const res = await api('/metrics', { timeoutMs: 10000 });
    metricsLatency = performance.now() - metricsStarted;
    if (res.status === 200) metrics = res.json;
    recordOp({ category: 'http_metrics', worker: 'sampler', latencyMs: metricsLatency, status: res.status === 200 ? 'ok' : 'error', outcome: res.status, bytes: res.bytes });
  } catch (err) {
    metricsLatency = performance.now() - metricsStarted;
    recordOp({ category: 'http_metrics', worker: 'sampler', latencyMs: metricsLatency, status: 'error', outcome: 'exception', detail: err.message });
  }
  const auditHead = metrics?.audit ?? {};
  const loadElapsedSec = loadStartedAt ? Math.max(0, (performance.now() - loadStartedAt) / 1000) : 0;
  let heap = null;
  let nearestDistance = Infinity;
  for (const sample of heapSamples.values()) {
    const distance = Math.abs(sample.elapsedSec - elapsed() / 1000);
    if (distance < nearestDistance) { nearestDistance = distance; heap = sample; }
  }
  const row = {
    ts: iso(), elapsedSec: Number((elapsed() / 1000).toFixed(2)), phase, pid: server.child.pid,
    serverRssMiB: proc.vmRssKiB ? (proc.vmRssKiB / 1024).toFixed(2) : '', serverVmRSSKiB: proc.vmRssKiB,
    serverVmSizeMiB: proc.vmSizeKiB ? (proc.vmSizeKiB / 1024).toFixed(2) : '',
    serverCpuPercent: cpu.toFixed(2), serverCpuUserJiffies: proc.utime, serverCpuSystemJiffies: proc.stime,
    serverThreads: proc.threads, serverFdCount: proc.fdCount, serverSocketFdCount: proc.socketFdCount,
    generatorRssMiB: self.vmRssKiB ? (self.vmRssKiB / 1024).toFixed(2) : '', generatorCpuPercent: genCpu.toFixed(2),
    healthStatus, metricsLatencyMs: metricsLatency?.toFixed(2),
    runsRunning: metrics?.runsRunning, runsRetained: metrics?.runsRetained, runsTotal: metrics?.runsTotal,
    runsEvicted: metrics?.runsEvicted, runEventsDropped: metrics?.runEventsDropped, sessions: metrics?.sessions,
    pendingConfirmations: metrics?.pendingConfirmations, auditSeq: auditHead.seq ?? auditHead.lastSeq,
    auditLastPersistedSeq: auditHead.lastPersistedSeq, auditDegraded: metrics?.auditDegraded,
    auditVerifyOk: metrics?.auditVerify?.ok,
    wsActive: metrics?.connections?.ws?.active, wsRejectedSession: metrics?.connections?.ws?.rejectedSession,
    wsRejectedGlobal: metrics?.connections?.ws?.rejectedGlobal, wsFrameTimeouts: metrics?.connections?.ws?.frameTimeouts,
    sseActive: metrics?.connections?.sse?.active, sseRejectedSession: metrics?.connections?.sse?.rejectedSession,
    sseRejectedGlobal: metrics?.connections?.sse?.rejectedGlobal, registeredSockets: metrics?.connections?.sockets,
    queueActive: metrics?.queue?.running, queueWaitingConfirmation: metrics?.queue?.counts?.waiting_confirmation,
    actionsTotal: metrics?.queue?.total ?? metrics?.queue?.actions,
    exportsWritten: metrics?.exports?.written ?? metrics?.exports?.count, exportBytes: null,
    loadElapsedSec: loadElapsedSec.toFixed(2),
    heapUsedMiB: heap ? (heap.heapUsed / 1048576).toFixed(2) : '',
    heapTotalMiB: heap ? (heap.heapTotal / 1048576).toFixed(2) : '',
    externalMiB: heap ? (heap.external / 1048576).toFixed(2) : '',
    arrayBuffersMiB: heap ? (heap.arrayBuffers / 1048576).toFixed(2) : ''
  };
  appendCsv(join(OUT, 'metrics.csv'), METRIC_HEADER, row);
  writeFileSync(join(OUT, 'metrics-latest.json'), JSON.stringify({ sampledAt: iso(), proc, cpuPercent: cpu, healthStatus, metrics }, null, 2) + '\n');
  return row;
}

class SseConsumer {
  constructor(sid, worker, iteration) {
    this.sid = sid; this.worker = worker; this.iteration = iteration;
    this.events = []; this.waiters = []; this.controller = new AbortController(); this.done = false;
    this.started = performance.now(); this.bytes = 0;
    this.ready = this.#open();
    sseStreams.add(this);
  }
  async #open() {
    const res = await fetch(`${server.base}/events?sessionId=${encodeURIComponent(this.sid)}`, { headers: { authorization: `Bearer ${TOKEN}` }, signal: this.controller.signal });
    if (res.status !== 200) throw new Error(`SSE status ${res.status}: ${await res.text()}`);
    const reader = res.body.getReader();
    this.reader = reader;
    let buf = '';
    const loop = async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          this.bytes += value?.length ?? 0;
          buf += Buffer.from(value).toString('utf8');
          let idx;
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, idx); buf = buf.slice(idx + 2);
            let event = 'message', data = '';
            for (const line of block.split('\n')) {
              if (line.startsWith('event:')) event = line.slice(6).trim();
              else if (line.startsWith('data:')) data += line.slice(5).trim();
            }
            if (!data) continue;
            let parsed; try { parsed = JSON.parse(data); } catch { continue; }
            const item = { event, data: parsed, at: performance.now() };
            this.events.push(item);
            this.#notify(item);
          }
        }
      } catch (err) {
        if (!this.controller.signal.aborted) this.error = err;
      } finally { this.done = true; this.#notify(null); }
    };
    this.loop = loop();
    await this.waitFor((x) => x.event === 'hello', 5000);
    recordOp({ category: 'sse_connect', worker: this.worker, iteration: this.iteration, latencyMs: performance.now() - this.started, status: 'ok', outcome: 200, sessionId: this.sid });
  }
  #notify(item) {
    const left = [];
    for (const w of this.waiters) {
      if (!item || w.predicate(item)) { clearTimeout(w.timer); w.resolve(item); }
      else left.push(w);
    }
    this.waiters = left;
  }
  waitFor(predicate, timeoutMs = 20000) {
    const found = this.events.find(predicate);
    if (found) return Promise.resolve(found);
    return new Promise((resolvePromise, reject) => {
      const w = { predicate, resolve: resolvePromise, reject };
      w.timer = setTimeout(() => { this.waiters = this.waiters.filter((x) => x !== w); reject(new Error(`SSE wait timeout; events=${this.events.length}`)); }, timeoutMs);
      this.waiters.push(w);
    });
  }
  async close() {
    try { await this.reader?.cancel(); } catch {}
    try { this.controller.abort(); } catch {}
    sseStreams.delete(this);
  }
}

async function startRun(worker, iteration, { ws = null, approval = 'approve', abortAfterMs = null } = {}) {
  const input = join(RELEASE, 'demo.wav');
  const body = { input, pace: 'fast', approval, utterance: '删除下载目录里的演示文件', confirmTimeoutMs: 20000 };
  const started = performance.now();
  if (!ws) {
    const res = await api('/listen', { method: 'POST', body, timeoutMs: 10000 });
    const ok = res.status === 202 && res.json?.runId && res.json?.sessionId;
    recordOp({ category: 'http_listen', worker, iteration, latencyMs: performance.now() - started, status: ok ? 'ok' : 'error', outcome: res.status, bytes: res.bytes, detail: ok ? null : res.text.slice(0, 1000) });
    if (!ok) throw new Error(`listen failed ${res.status}: ${res.text}`);
    return { runId: res.json.runId, sessionId: res.json.sessionId, startedAt: started };
  }
  const runId = await ws.requestStarted({ type: 'listen', ...body }, 10000);
  recordOp({ category: 'ws_listen_started', worker, iteration, latencyMs: performance.now() - started, status: 'ok', outcome: 'started', bytes: null, sessionId: runId.sessionId, runId: runId.runId });
  return { ...runId, startedAt: started };
}

async function pollRun(runId, worker, iteration, sessionId) {
  const started = performance.now();
  const res = await api(`/runs/${encodeURIComponent(runId)}`, { timeoutMs: 10000 });
  const ok = res.status === 200 && res.json?.ok;
  recordOp({ category: 'http_run_poll', worker, iteration, latencyMs: performance.now() - started, status: ok ? 'ok' : 'error', outcome: res.status, bytes: res.bytes, runId, sessionId, detail: ok ? null : res.text.slice(0, 500) });
  if (!ok) throw new Error(`poll failed ${res.status}`);
  return res.json;
}

async function confirmHttp(run, cfm, worker, iteration, approved) {
  const started = performance.now();
  const res = await api('/confirm', { method: 'POST', body: { confirmId: cfm, sessionId: run.sessionId, approved, reason: `soak_${approved ? 'approve' : 'deny'}` }, timeoutMs: 10000 });
  const ok = res.status === 200 && res.json?.ok;
  recordOp({ category: 'http_confirm', worker, iteration, latencyMs: performance.now() - started, status: ok ? 'ok' : 'error', outcome: res.status, sessionId: run.sessionId, runId: run.runId, detail: ok ? `approved=${approved}` : res.text.slice(0, 800) });
  if (!ok) throw new Error(`confirm failed ${res.status}: ${res.text}`);
}

async function abortHttp(run, worker, iteration) {
  const started = performance.now();
  const res = await api('/abort', { method: 'POST', body: { sessionId: run.sessionId, reason: 'soak_abort' }, timeoutMs: 10000 });
  const ok = res.status === 200 && res.json?.ok;
  recordOp({ category: 'http_abort', worker, iteration, latencyMs: performance.now() - started, status: ok ? 'ok' : 'error', outcome: res.status, sessionId: run.sessionId, runId: run.runId, detail: ok ? `accepted=${res.json.aborted}` : res.text.slice(0, 800) });
  if (!ok) throw new Error(`abort failed ${res.status}`);
}

function finishE2e(run, worker, iteration, final, expected, transport) {
  const status = final?.status;
  const expectedStatuses = Array.isArray(expected) ? expected : expected === 'aborted' ? ['aborted', 'done'] : ['done'];
  const ok = expectedStatuses.includes(status);
  recordOp({ category: `run_e2e_${transport}`, worker, iteration, latencyMs: performance.now() - run.startedAt, status: ok ? 'ok' : 'error', outcome: status, sessionId: run.sessionId, runId: run.runId, detail: `expected=${expectedStatuses.join('|')}` });
  return ok;
}

async function httpRun(worker, iteration) {
  const wantAbort = iteration % 7 === 6;
  const wantPending = !wantAbort && iteration % 2 === 1;
  const run = await startRun(worker, iteration, { approval: wantPending ? 'pending' : 'approve' });
  const sse = new SseConsumer(run.sessionId, worker, iteration);
  try {
    await sse.ready;
    if (wantAbort) {
      await sleep(15 + (iteration % 20));
      await abortHttp(run, worker, iteration);
    } else if (wantPending) {
      const req = await sse.waitFor((x) => x.event === 'message' && x.data?.method === 'confirm.request', 15000);
      const cfm = req.data.params.confirmId;
      await confirmHttp(run, cfm, worker, iteration, iteration % 4 === 1);
    }
    const resultEvent = await sse.waitFor((x) => x.event === 'result', 20000).catch(() => null);
    let final = resultEvent?.data?.result ?? resultEvent?.data;
    const pollStarted = performance.now();
    let polls = 0;
    while (performance.now() - pollStarted < 20000) {
      const snapshot = await pollRun(run.runId, worker, iteration, run.sessionId);
      polls++;
      if (snapshot.finalized || ['done', 'aborted', 'failed', 'error'].includes(snapshot.status)) { final = snapshot.result ?? { status: snapshot.status }; break; }
      await sleep(100);
    }
    const approved = iteration % 4 === 1;
    finishE2e(run, worker, iteration, final, wantAbort ? 'aborted' : wantPending && !approved ? ['denied', 'done'] : 'done', 'http');
    if (iteration % 4 === 0) {
      const started = performance.now();
      const res = await api(`/export?sessionId=${encodeURIComponent(run.sessionId)}`, { timeoutMs: 15000 });
      const ok = res.status === 200 && res.json?.sessionId === run.sessionId;
      recordOp({ category: 'http_export', worker, iteration, latencyMs: performance.now() - started, status: ok ? 'ok' : 'error', outcome: res.status, bytes: res.bytes, sessionId: run.sessionId, runId: run.runId, detail: ok ? null : res.text.slice(0, 500) });
    }
    if (iteration % 3 === 0) {
      const started = performance.now();
      const payload = [
        { jsonrpc: '2.0', id: 'a', method: 'metrics.get', params: {} },
        { jsonrpc: '2.0', id: 'b', method: 'session.get', params: { sessionId: run.sessionId } },
        { jsonrpc: '2.0', id: 'c', method: 'confirm.pending', params: { sessionId: run.sessionId } }
      ];
      const res = await api('/rpc', { method: 'POST', body: payload, timeoutMs: 15000 });
      const ok = res.status === 200 && Array.isArray(res.json) && res.json.length === 3 && res.json.every((x) => !x.error);
      recordOp({ category: 'http_rpc_batch', worker, iteration, latencyMs: performance.now() - started, status: ok ? 'ok' : 'error', outcome: res.status, bytes: res.bytes, sessionId: run.sessionId, runId: run.runId, detail: ok ? null : res.text.slice(0, 800) });
    }
  } finally { await sse.close(); }
}

class WsWorker {
  constructor(name) { this.name = name; this.ws = null; this.queue = []; this.history = []; this.sent = []; this.serverRequests = new Map(); this.closed = false; }
  send(value) {
    this.sent.push({ at: performance.now(), value });
    if (this.sent.length > 100) this.sent.shift();
    this.ws.send(typeof value === 'string' ? value : JSON.stringify(value));
  }
  async connect(iteration) {
    const started = performance.now();
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws?token=${encodeURIComponent(TOKEN)}`);
    this.ws = ws;
    ws.addEventListener('message', (ev) => this.#message(ev));
    ws.addEventListener('close', (ev) => {
      recordOp({ category: 'ws_close', worker: this.name, iteration, status: ev.code === 1000 || ev.code === 1001 ? 'ok' : 'error', outcome: ev.code, detail: ev.reason });
      for (const w of this.queue.splice(0)) w.reject(new Error(`WS closed ${ev.code}`));
    });
    ws.addEventListener('error', (ev) => recordOp({ category: 'ws_socket_error', worker: this.name, iteration, status: 'error', outcome: 'error', detail: ev.message ?? 'websocket error' }));
    await new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => reject(new Error('WS open timeout')), 5000);
      ws.addEventListener('open', () => { clearTimeout(timer); resolvePromise(); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('WS open error')); }, { once: true });
    });
    await this.wait((m) => m.type === 'ready', 5000);
    wsClients.add(ws);
    recordOp({ category: 'ws_connect', worker: this.name, iteration, latencyMs: performance.now() - started, status: 'ok', outcome: 101 });
  }
  #message(ev) {
    let msg; try { msg = JSON.parse(String(ev.data)); } catch { return; }
    this.history.push({ msg, at: performance.now() });
    if (this.history.length > 5000) this.history.shift();
    if (msg.type === 'error') {
      const recentStarted = this.history.filter((x) => x.msg.type === 'started').slice(-2).map((x) => ({ sessionId: x.msg.sessionId, runId: x.msg.runId, at: x.at }));
      recordOp({ category: 'ws_protocol_error_frame', worker: this.name, iteration: this.iteration, sessionId: this.currentSessionId, runId: this.currentRunId, status: 'error', outcome: msg.error, detail: JSON.stringify({ msg, currentSessionId: this.currentSessionId, currentRunId: this.currentRunId, recentStarted, recentSent: this.sent.slice(-5), recentMessages: this.history.slice(-12).map((x) => ({ at: x.at, type: x.msg.type, method: x.msg.event?.method, sessionId: x.msg.sessionId ?? x.msg.event?.params?.sessionId, confirmId: x.msg.confirmId ?? x.msg.event?.params?.confirmId })) }).slice(0, 6000) });
    }
    const left = [];
    for (const w of this.queue) {
      if (w.predicate(msg)) { clearTimeout(w.timer); w.resolve(msg); }
      else left.push(w);
    }
    this.queue = left;
  }
  wait(predicate, timeoutMs = 20000, since = 0) {
    const previous = this.history.find((x) => x.at >= since && predicate(x.msg));
    if (previous) return Promise.resolve(previous.msg);
    return new Promise((resolvePromise, reject) => {
      const w = { predicate, resolve: resolvePromise, reject };
      w.timer = setTimeout(() => { this.queue = this.queue.filter((x) => x !== w); reject(new Error('WS message wait timeout')); }, timeoutMs);
      this.queue.push(w);
    });
  }
  requestStarted(body, timeoutMs) {
    const since = performance.now();
    const waiter = this.wait((m) => m.type === 'started', timeoutMs, since);
    this.send(body);
    return waiter.then((m) => ({ runId: m.runId, sessionId: m.sessionId }));
  }
  async close() {
    this.closed = true;
    try { this.ws?.close(1000, 'soak done'); } catch {}
    wsClients.delete(this.ws);
  }
}

async function wsRun(worker, iteration) {
  if (!worker.ws || worker.ws.readyState !== 1) await worker.connect(iteration);
  const wantAbort = iteration % 8 === 7;
  const wantPending = !wantAbort && iteration % 2 === 0;
  const run = await startRun(worker.name, iteration, { ws: worker, approval: wantPending ? 'pending' : 'approve' });
  worker.iteration = iteration;
  worker.lastStartedAt = run.startedAt;
  worker.currentSessionId = run.sessionId;
  worker.currentRunId = run.runId;
  worker.nextRpcApproval = iteration % 4 === 0;
  if (wantAbort) {
    const started = performance.now();
    const ackP = worker.wait((m) => m.type === 'abort.ack' && m.sessionId === run.sessionId, 5000);
    worker.ws.send(JSON.stringify({ type: 'abort', sessionId: run.sessionId, reason: 'soak_ws_abort' }));
    const ack = await ackP;
    recordOp({ category: 'ws_abort_ack', worker: worker.name, iteration, latencyMs: performance.now() - started, status: ack.abort?.ok !== false ? 'ok' : 'error', outcome: 'abort.ack', sessionId: run.sessionId, runId: run.runId });
  } else if (wantPending) {
    const req = await worker.wait((m) => m.type === 'event' && m.event?.method === 'confirm.request' && m.event?.params?.confirmId, 15000, run.startedAt);
    const cfm = req.event.params.confirmId;
    const started = performance.now();
    const approved = iteration % 4 === 0;
    const ackP = worker.wait((m) => m.type === 'confirm.ack' && (m.confirmId === cfm || m.action?.confirmId === cfm), 10000, performance.now());
    worker.ws.send(JSON.stringify({ type: 'confirm', confirmId: cfm, sessionId: run.sessionId, approved, reason: 'soak_ws' }));
    const ack = await ackP;
    recordOp({ category: 'ws_confirm_ack', worker: worker.name, iteration, latencyMs: performance.now() - started, status: ack.ok !== false && ack.error === undefined ? 'ok' : 'error', outcome: 'confirm.ack', sessionId: run.sessionId, runId: run.runId, detail: `approved=${approved};confirmId=${cfm}` });
  }
  const result = await worker.wait((m) => m.type === 'result' && (!m.result?.sessionId || m.result.sessionId === run.sessionId), 20000, run.startedAt);
  const approved = iteration % 4 === 0;
  finishE2e(run, worker.name, iteration, result.result, wantAbort ? 'aborted' : wantPending && !approved ? ['denied', 'done'] : 'done', 'ws');
}

async function auditLoop() {
  let tailIter = 0, fullIter = 0;
  const tail = async () => {
    if (stopping) return;
    const started = performance.now();
    try {
      const res = await api(`/audit?since=${auditCursor}&limit=1000`, { timeoutMs: 15000 });
      const fv = res.json?.fileVerify;
      if (res.json?.head?.seq) auditCursor = Math.max(auditCursor, res.json.head.seq);
      const ok = res.status === 200 && res.json?.ok === true && res.json?.memoryVerify?.ok === true && (!fv || fv.ok === true);
      recordOp({ category: 'http_audit_tail', worker: 'audit', iteration: ++tailIter, latencyMs: performance.now() - started, status: ok ? 'ok' : 'error', outcome: res.status, bytes: res.bytes, detail: ok ? null : res.text.slice(0, 800) });
    } catch (err) { recordOp({ category: 'http_audit_tail', worker: 'audit', iteration: ++tailIter, latencyMs: performance.now() - started, status: 'error', outcome: 'exception', detail: err.message }); }
  };
  const full = async () => {
    if (stopping) return;
    const started = performance.now();
    try {
      const res = await api('/audit/verify', { timeoutMs: 30000 });
      const row = { at: iso(), elapsedSec: elapsed() / 1000, status: res.status, latencyMs: performance.now() - started, body: res.json };
      fullAudits.push(row);
      appendFileSync(join(OUT, 'audit-full-verify.jsonl'), JSON.stringify(row) + '\n');
      const chainOk = res.status === 200 || (res.status === 409 && res.json?.ok === false && res.json?.memoryVerify?.ok === true && res.json?.fileVerify?.ok === true && res.json?.fileVerify?.complete === true && res.json?.degraded === false);
      const fullySettled = res.status === 200 && res.json?.ok === true;
      row.chainOk = chainOk;
      row.fullySettled = fullySettled;
      appendFileSync(join(OUT, 'audit-full-chain.jsonl'), JSON.stringify(row) + '\n');
      recordOp({ category: 'http_audit_full', worker: 'audit', iteration: ++fullIter, latencyMs: row.latencyMs, status: chainOk ? 'ok' : 'error', outcome: fullySettled ? '200_settled' : res.status === 409 && chainOk ? '409_unfinished_sessions_chain_ok' : res.status, bytes: res.bytes, detail: chainOk ? `seq=${res.json.fileVerify.lastSeq};fullySettled=${fullySettled}` : res.text.slice(0, 1200) });
    } catch (err) { recordOp({ category: 'http_audit_full', worker: 'audit', iteration: ++fullIter, latencyMs: performance.now() - started, status: 'error', outcome: 'exception', detail: err.message }); }
  };
  await waitFor(() => {
    const file = join(OUT, 'audit.jsonl');
    try { return readFileSync(file, 'utf8').trim().length > 0; } catch { return false; }
  }, { timeoutMs: 30000, label: 'first audit event' });
  await full();
  let fullStopped = false;
  const fullLoop = async () => {
    while (!stopping && !fullStopped) {
      await sleep(60000);
      if (stopping || fullStopped) break;
      await full();
    }
  };
  auditTimer = setInterval(() => { void tail(); }, 10000);
  void fullLoop();
  return { tail, full, stop: () => { fullStopped = true; clearInterval(auditTimer); } };
}

async function httpWorker(id) {
  let iteration = 0;
  while (!stopping && performance.now() < deadline()) {
    const my = ++iteration;
    try { await httpRun(`http-${id}`, my); }
    catch (err) { recordOp({ category: 'http_iteration', worker: `http-${id}`, iteration: my, status: 'error', outcome: 'exception', latencyMs: 0, detail: err.stack || err.message }); }
    await sleep(150 + (my % 5) * 50 + PACE_MS);
  }
}
async function wsLoop(worker) {
  let iteration = 0;
  while (!stopping && performance.now() < deadline()) {
    const my = ++iteration;
    try { await wsRun(worker, my); }
    catch (err) {
      recordOp({ category: 'ws_iteration', worker: worker.name, iteration: my, status: 'error', outcome: 'exception', latencyMs: 0, detail: err.stack || err.message });
      try { worker.ws?.close(); } catch {}
      await sleep(500);
    }
    await sleep(250 + (my % 4) * 100 + PACE_MS);
  }
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const index = Math.min(sorted.length - 1, Math.ceil(p / 100 * sorted.length) - 1);
  return sorted[Math.max(0, index)];
}
function writeLatencyReport() {
  const header = ['category', 'count', 'errorCount', 'p50Ms', 'p95Ms', 'p99Ms', 'maxMs', 'meanMs'];
  const rows = [];
  for (const [category, values] of [...latency.entries()].sort()) {
    const sorted = [...values].sort((a, b) => a - b);
    const errorCount = (counters.get(`${category}:error`) ?? 0);
    const row = {
      category, count: values.length, errorCount,
      p50Ms: percentile(sorted, 50)?.toFixed(3), p95Ms: percentile(sorted, 95)?.toFixed(3),
      p99Ms: percentile(sorted, 99)?.toFixed(3), maxMs: sorted.at(-1)?.toFixed(3),
      meanMs: (values.reduce((a, b) => a + b, 0) / values.length).toFixed(3)
    };
    rows.push(row);
  }
  writeFileSync(join(OUT, 'latency.csv'), header.join(',') + '\n' + rows.map((r) => header.map((h) => csvEscape(r[h])).join(',')).join('\n') + '\n');
  return rows;
}

async function stopServer() {
  if (!server || server.exit) return server?.exit;
  const started = performance.now();
  if (server.heapEval) {
    try {
      await Promise.race([
        server.heapEval('process._debugEnd?.()'),
        sleep(1000)
      ]);
    } catch {}
  }
  try { server.heapWs?.close(); } catch {}
  server.child.kill('SIGTERM');
  const exit = await Promise.race([server.exitPromise, sleep(7000).then(() => null)]);
  if (!exit) server.child.kill('SIGKILL');
  const finalExit = exit ?? await server.exitPromise;
  writeFileSync(join(OUT, 'server.stdout-stderr.log'), serverLog);
  appendFileSync(join(OUT, 'server-exit.json'), JSON.stringify({ ...finalExit, elapsedMs: performance.now() - started, at: iso() }, null, 2) + '\n');
  return finalExit;
}

let auditController;
try {
  await startServer();
  await sample('startup');
  console.log(`[${iso()}] baseline ${BASELINE_SEC}s`);
  await sleep(BASELINE_SEC * 1000);
  const baseline = await sample('baseline');
  writeFileSync(join(OUT, 'baseline.json'), JSON.stringify(baseline, null, 2) + '\n');
  loadStartedAt = performance.now();
  writeFileSync(join(OUT, 'load-started.json'), JSON.stringify({ at: iso(), monotonicMs: loadStartedAt, plannedDurationSec: DURATION_SEC }, null, 2) + '\n');
  console.log(`[${iso()}] load start duration=${DURATION_SEC}s`);
  const httpWork = [1, 2, 3].map((id) => httpWorker(id));
  const wsWorkers = [new WsWorker('ws-1'), new WsWorker('ws-2')];
  const wsWork = wsWorkers.map((w) => wsLoop(w));
  auditController = await auditLoop();
  metricsTimer = setInterval(() => { void sample('load'); }, 5000);
  void sampleHeap();
  heapTimer = setInterval(() => { void sampleHeap(); }, 5000);
  const profileSec = Number(arg('allocation-profile-sec', '0'));
  if (profileSec > 0 && server.heapCommand) {
    await server.heapCommand('HeapProfiler.startSampling', {
      samplingInterval: 32768,
      includeObjectsCollectedByMajorGC: true,
      includeObjectsCollectedByMinorGC: true
    });
    console.log(`[${iso()}] allocation sampling started for ${profileSec}s`);
    await sleep(profileSec * 1000);
    const profile = await server.heapCommand('HeapProfiler.stopSampling');
    writeFileSync(join(OUT, 'allocation.heapprofile'), JSON.stringify(profile.profile));
    console.log(`[${iso()}] allocation profile saved`);
  }
  // Wait for the deadline; workers stop taking new iterations themselves.
  await sleep(Math.max(0, DURATION_SEC * 1000 - profileSec * 1000));
  stopping = true;
  clearInterval(metricsTimer);
  auditController.stop();
  writeFileSync(join(OUT, 'load-ended.json'), JSON.stringify({ at: iso(), elapsedSec: elapsed() / 1000, operations: opSeq, errors: errors.length }, null, 2) + '\n');
  console.log(`[${iso()}] load stopped; draining in-flight operations`);
  await Promise.race([Promise.all([...httpWork, ...wsWork]), sleep(90000)]);
  for (const w of wsWorkers) await w.close();
  for (const s of [...sseStreams]) await s.close();
  // Explicitly stop any leftovers. 404 is expected if every run already finished.
  const cleanup = await api('/abort', { method: 'POST', body: { all: true, reason: 'soak_cleanup' }, timeoutMs: 15000 });
  writeFileSync(join(OUT, 'cleanup-abort.json'), JSON.stringify({ status: cleanup.status, body: cleanup.json }, null, 2) + '\n');
  await waitFor(async () => {
    const m = (await api('/metrics', { timeoutMs: 10000 })).json;
    return m?.runsRunning === 0 && m?.connections?.ws?.active === 0 && m?.connections?.sse?.active === 0;
  }, { timeoutMs: 60000, label: 'drain runs and connections' }).catch((err) => recordOp({ category: 'drain', worker: 'main', status: 'error', outcome: 'timeout', latencyMs: 0, detail: err.message }));
  await sleep(15000);
  const postDrain = await sample('post-drain');
  const finalAuditStarted = performance.now();
  const finalAudit = await api('/audit/verify?full=1', { timeoutMs: 120000 });
  const finalAuditRow = { at: iso(), status: finalAudit.status, latencyMs: performance.now() - finalAuditStarted, body: finalAudit.json };
  writeFileSync(join(OUT, 'final-audit-verify.json'), JSON.stringify(finalAuditRow, null, 2) + '\n');
  recordOp({ category: 'http_audit_full', worker: 'final', iteration: 999, latencyMs: finalAuditRow.latencyMs, status: finalAudit.status === 200 && finalAudit.json?.ok ? 'ok' : 'error', outcome: finalAudit.status, bytes: finalAudit.bytes, detail: 'final' });
  const finalMetrics = await api('/metrics', { timeoutMs: 15000 });
  writeFileSync(join(OUT, 'final-metrics.json'), JSON.stringify(finalMetrics.json, null, 2) + '\n');
  const exit = await stopServer();
  const latencyRows = writeLatencyReport();
  const summary = {
    label, startedAt: START_WALL.toISOString(), endedAt: iso(), plannedDurationSec: DURATION_SEC,
    actualLoadSeconds: (performance.now() - loadStartedAt) / 1000,
    operations: opSeq, errors: errors.length, errorRatePercent: opSeq ? errors.length / opSeq * 100 : 0,
    serverExit: exit, baseline, postDrain, finalAudit: finalAuditRow, latency: latencyRows,
    fullAuditCount: fullAudits.length, fullAuditFailures: fullAudits.filter((x) => x.status !== 200 || !x.body?.ok).length,
    counters: Object.fromEntries(counters)
  };
  writeFileSync(join(OUT, 'run-summary.json'), JSON.stringify(summary, null, 2) + '\n');
  console.log(JSON.stringify({ status: 'done', operations: opSeq, errors: errors.length, errorRate: summary.errorRatePercent, exit, auditStatus: finalAudit.status, out: OUT }, null, 2));
} catch (err) {
  console.error(err.stack || err);
  writeFileSync(join(OUT, 'fatal-error.json'), JSON.stringify({ at: iso(), error: err.stack || err.message }, null, 2) + '\n');
  process.exitCode = 1;
} finally {
  clearInterval(metricsTimer);
  clearInterval(heapTimer);
  try { server?.heapWs?.close(); } catch {}
  if (auditController) auditController.stop();
  for (const s of sseStreams) await s.close();
  for (const ws of wsClients) { try { ws.close(); } catch {} }
  await stopServer();
  writeFileSync(join(OUT, 'server.stdout-stderr.log'), serverLog);
  writeLatencyReport();
}
