import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { buildOpsFromSource } from '../shared/source-model.ts';
import type { BatchMessage, SwarmOp } from '../shared/types.ts';
import { normalizeOps, str } from './normalize.ts';
import { StreamService } from './stream.ts';

const PORT = Number(process.env.SWARM_PORT || 4571);
const HOST = process.env.SWARM_HOST || '127.0.0.1';

/**
 * The playground is served by the service itself, so anyone who installs the
 * package has a page to animate without touching their own project. Paths are
 * resolved from two layouts: the published bundle (`dist/server.mjs` next to
 * `dist/overlay.js`, `../static`) and the repo running under `tsx`
 * (`server/index.ts` next to `../static`, `../dist/overlay.js`).
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLAYGROUND_FILE = [path.resolve(HERE, '../static/playground.html'), path.resolve(HERE, 'static/playground.html')].find(
  (candidate) => existsSync(candidate),
);
const OVERLAY_FILE = [path.resolve(HERE, 'overlay.js'), path.resolve(HERE, '../dist/overlay.js')].find((candidate) =>
  existsSync(candidate),
);
const startedAt = Date.now();

/** Extra batch identity used by the streaming service; absent for HTTP batches. */
type BatchExtra = { streamId?: string; blockId?: string; part?: number };

let batchSeq = 0;
let batchCount = 0;
let lastBatch: (BatchMessage & { clients: number }) | null = null;
/**
 * One service feeds every attached page, so `lastBatch` alone cannot answer
 * "did *my* file ship?" — a neighbour's batch can land right behind it.
 * Keep a short history callers can search by file/source.
 */
const RECENT_BATCHES_MAX = 12;
const recentBatches: Array<{ batchId: string; file?: string; source: string; createdAt: number; ops: number }> = [];

function recordBatch(batch: BatchMessage & { clients: number }): void {
  recentBatches.unshift({
    batchId: batch.batchId,
    file: batch.file,
    source: batch.source,
    createdAt: batch.createdAt,
    ops: batch.ops.length,
  });
  if (recentBatches.length > RECENT_BATCHES_MAX) recentBatches.pop();
}

const server = createServer((req, res) => {
  void handleRequest(req, res);
});

/**
 * One port, two surfaces, routed by hand on `upgrade`:
 * - `/ws`      pages (default role=browser) and the Vite plugin (role=vite)
 * - `/stream`  streaming producers (AI agent / CLI / SDK)
 */
const browserWss = new WebSocketServer({ noServer: true });
const streamWss = new WebSocketServer({ noServer: true });

/** Browsers replay ops; the Vite plugin only waits for their `batch:done`. */
const browserClients = new Set<WebSocket>();
const viteClients = new Set<WebSocket>();
/**
 * Which Vite app a browser page belongs to. A real project runs next to the
 * demo and next to other fixtures, all against this one service; without this
 * an edit in one app would replay onto every other page (and a `#hero-title`
 * from one page would fail on the next).
 */
const pageOf = new Map<WebSocket, string>();

interface PendingBatch {
  expected: Set<WebSocket>;
  reported: Set<WebSocket>;
  timer: ReturnType<typeof setTimeout>;
}
const pendingBatches = new Map<string, PendingBatch>();

/** Latest `client:progress` per browser; feeds the streaming backpressure. */
const socketProgress = new WeakMap<WebSocket, { queued: number; running: number; at: number }>();

const streamService = new StreamService({
  broadcastOps,
  browserQueueDepth,
  notifyViteBatchDone,
  log: (line) => console.log(line),
});

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || `${HOST}:${PORT}`}`);
  if (url.pathname === '/ws') {
    browserWss.handleUpgrade(req, socket, head, (ws) => browserWss.emit('connection', ws, req));
    return;
  }
  if (url.pathname === '/stream') {
    streamWss.handleUpgrade(req, socket, head, (ws) => streamWss.emit('connection', ws, req));
    return;
  }
  socket.destroy();
});

browserWss.on('connection', (socket, request) => {
  const query = new URL(request.url || '/', `http://${HOST}:${PORT}`).searchParams;
  const isVite = query.get('role') === 'vite';
  const page = query.get('page') || undefined;
  (isVite ? viteClients : browserClients).add(socket);
  if (!isVite && page) pageOf.set(socket, page);

  socket.send(
    JSON.stringify({
      type: 'hello',
      role: isVite ? 'vite' : 'browser',
      serverTime: Date.now(),
      cursorCount: 3,
      clients: browserClients.size,
    }),
  );
  console.log(
    `[cursor-swarm] ${isVite ? 'vite plugin' : 'browser'} attached · ${browserClients.size} browser(s)`,
  );

  socket.on('message', (data) => handlePageMessage(socket, String(data)));

  socket.on('close', () => {
    socketProgress.delete(socket);
    browserClients.delete(socket);
    viteClients.delete(socket);
    pageOf.delete(socket);
    // A closed browser can never report; treat it as finished so the plugin's
    // HMR gate is not held hostage by a page that was closed mid-animation.
    for (const [batchId, pending] of pendingBatches) {
      if (!pending.expected.delete(socket)) continue;
      if (pending.reported.size >= pending.expected.size) completeBatch(batchId);
    }
    streamService.onBrowserCount(browserClients.size);
    console.log(`[cursor-swarm] client detached · ${browserClients.size} browser(s)`);
  });
});

streamWss.on('connection', (socket) => {
  console.log('[cursor-swarm] stream producer attached');
  socket.on('close', () => console.log('[cursor-swarm] stream producer detached'));
  streamService.handleConnection(socket);
});

/** All browsers finished a batch: tell the Vite plugin it may hot-update now. */
function completeBatch(batchId: string): void {
  const pending = pendingBatches.get(batchId);
  if (!pending) return;
  clearTimeout(pending.timer);
  pendingBatches.delete(batchId);
  const payload = JSON.stringify({ type: 'batch:done', batchId, createdAt: Date.now() });
  for (const client of viteClients) {
    if (client.readyState === WebSocket.OPEN) client.send(payload);
  }
}

/** Fallback: never hold a batch open longer than the plugin's own timeout. */
function trackBatch(batchId: string, expected: Set<WebSocket>): void {
  if (!expected.size) return;
  const timer = setTimeout(() => completeBatch(batchId), 20_000);
  timer.unref?.();
  pendingBatches.set(batchId, { expected: new Set(expected), reported: new Set(), timer });
}

/**
 * Page → service traffic: batch receipts feed the Vite HMR gate, queue depth
 * reports feed the streaming backpressure (and both feed the stream service).
 */
function handlePageMessage(socket: WebSocket, raw: string): void {
  let message: Record<string, unknown>;
  try {
    message = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return;
  }

  if (message.type === 'client:progress') {
    const queued =
      typeof message.queued === 'number' && Number.isFinite(message.queued)
        ? Math.max(0, Math.trunc(message.queued))
        : 0;
    const running =
      typeof message.running === 'number' && Number.isFinite(message.running)
        ? Math.max(0, Math.trunc(message.running))
        : 0;
    socketProgress.set(socket, { queued, running, at: Date.now() });
    streamService.onClientProgress();
    return;
  }

  if (message.type !== 'client:batch-done') return;
  const batchId = typeof message.batchId === 'string' ? message.batchId : '';
  if (!batchId) return;

  const pending = pendingBatches.get(batchId);
  if (pending && pending.expected.has(socket)) {
    pending.reported.add(socket);
    if (pending.reported.size >= pending.expected.size) completeBatch(batchId);
  }
  streamService.onClientBatchDone(batchId);
}

/** Deepest browser queue; 0 when no page is attached. */
function browserQueueDepth(): number {
  let depth = 0;
  for (const client of browserClients) {
    const progress = socketProgress.get(client);
    if (progress && progress.queued > depth) depth = progress.queued;
  }
  return depth;
}

/** Tell the Vite plugin a stream batch is fully animated. */
function notifyViteBatchDone(batchId: string): void {
  const payload = JSON.stringify({ type: 'batch:done', batchId, createdAt: Date.now() });
  for (const client of viteClients) {
    if (client.readyState === WebSocket.OPEN) client.send(payload);
  }
}

server.listen(PORT, HOST, () => {
  console.log('');
  console.log('  cursor-swarm local service');
  console.log(`  HTTP  http://${HOST}:${PORT}`);
  console.log(`  WS    ws://${HOST}:${PORT}/ws`);
  if (PLAYGROUND_FILE) console.log(`  Page  http://${HOST}:${PORT}/  (playground · open this in a browser)`);
  console.log('');
});

server.on('error', (error) => {
  console.error(`[cursor-swarm] service error: ${String(error)}`);
  process.exitCode = 1;
});

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  setCors(res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204).end();
    return;
  }

  const url = new URL(req.url || '/', `http://${req.headers.host || `${HOST}:${PORT}`}`);

  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/playground' || url.pathname === '/playground.html')) {
      await sendAsset(
        res,
        PLAYGROUND_FILE,
        'text/html; charset=utf-8',
        'playground page not found. Reinstall the package, or run "npm run build".',
      );
      return;
    }

    if (req.method === 'GET' && (url.pathname === '/overlay.js' || url.pathname === '/client.js')) {
      await sendAsset(
        res,
        OVERLAY_FILE,
        'text/javascript; charset=utf-8',
        'overlay bundle not found. Run "npm run build" once, then reload this page.',
      );
      return;
    }

    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/api/state')) {
      sendJson(res, 200, {
        ok: true,
        port: PORT,
        clients: browserClients.size,
        uptimeMs: Date.now() - startedAt,
        lastBatch,
        // Provenance for clients sharing the service: search this, not `lastBatch`.
        recentBatches,
        batchCount,
        browserQueue: browserQueueDepth(),
        streams: streamService.activeStreams(),
        streamStats: streamService.stats(),
      });
      return;
    }

    if (req.method === 'POST' && (url.pathname === '/apply' || url.pathname === '/op')) {
      const body = await readJson(req);
      if (url.pathname === '/op') body.ops = [body];
      const source = str(body.source) || 'api';
      const file = str(body.file);
      let rawOps: unknown = body.ops;

      if (!Array.isArray(rawOps) && typeof body.before === 'string' && typeof body.after === 'string' && file) {
        rawOps = buildOpsFromSource(file, body.before, body.after, source);
      }

      const ops = normalizeOps(rawOps, source, file);
      sendJson(res, 200, broadcast(ops, source, file));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/vite-ops') {
      const body = await readJson(req);
      const file = str(body.file);
      const page = str(body.page) || undefined;
      const ops = normalizeOps(body.ops, 'vite', file);
      sendJson(res, 200, broadcast(ops, 'vite', file, page));
      return;
    }

    sendJson(res, 404, { ok: false, error: 'not found' });
  } catch (error) {
    sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * Sends one batch to every browser. Stream batches carry their own
 * `streamId`/`blockId`/`part` identity and are acknowledged per batch by the
 * stream service (server/stream.ts owns that bookkeeping); HTTP batches keep
 * the original `batch:<n>` ids and the Vite gate.
 */
function broadcastOps(
  ops: SwarmOp[],
  source: string,
  file: string | undefined,
  extra?: BatchExtra,
  page?: string,
) {
  const batch: BatchMessage & { clients: number } = {
    type: 'batch',
    batchId: extra ? `${extra.streamId}:${extra.blockId}:${extra.part}` : `batch-${++batchSeq}`,
    createdAt: Date.now(),
    source,
    file,
    ops,
    streamId: extra?.streamId,
    blockId: extra?.blockId,
    part: extra?.part,
    clients: 0,
  };

  const payload = JSON.stringify(batch);
  const expected = new Set<WebSocket>();
  for (const client of browserClients) {
    // A page-scoped batch never leaves the app that produced it; `/apply`
    // (no page) intentionally still reaches every attached page.
    if (page && pageOf.get(client) !== page) continue;
    if (client.readyState === WebSocket.OPEN) {
      client.send(payload);
      expected.add(client);
      batch.clients++;
    }
  }
  lastBatch = batch;
  batchCount += 1;
  recordBatch(batch);
  if (ops.length && !extra) trackBatch(batch.batchId, expected);

  const where = file ? ` · ${file}` : '';
  console.log(
    `[cursor-swarm] ${batch.batchId}${where} · ${ops.length} op(s) · ${
      batch.clients ? `${batch.clients} browser(s)` : 'no browser attached'
    }`,
  );

  return {
    ok: true,
    batchId: batch.batchId,
    ops: ops.length,
    clients: batch.clients,
    broadcast: batch.clients > 0,
  };
}

/** HTTP entry point used by POST /apply and POST /vite-ops. */
function broadcast(ops: SwarmOp[], source: string, file?: string, page?: string) {
  return broadcastOps(ops, source, file, undefined, page);
}

function setCors(res: ServerResponse): void {
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-methods', 'GET,POST,OPTIONS');
  res.setHeader('access-control-allow-headers', 'content-type');
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

/** Static delivery for the two files the service owns: the page and the overlay. */
async function sendAsset(
  res: ServerResponse,
  file: string | undefined,
  contentType: string,
  missing: string,
): Promise<void> {
  if (!file) {
    res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(missing);
    return;
  }
  try {
    const body = await readFile(file);
    res.writeHead(200, {
      'content-type': contentType,
      'cache-control': 'no-store',
      'content-length': String(body.byteLength),
    });
    res.end(body);
  } catch (error) {
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(`cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) {
        reject(new Error('payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
      } catch (error) {
        reject(new Error(`invalid JSON: ${String(error)}`));
      }
    });
    req.on('error', reject);
  });
}

function shutdown(signal: string): void {
  console.log(`[cursor-swarm] ${signal} · closing service`);
  for (const client of browserWss.clients) client.close();
  for (const client of streamWss.clients) client.close();
  browserWss.close();
  streamWss.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
