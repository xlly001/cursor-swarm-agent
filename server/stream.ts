/**
 * Streaming "commit boundary" service.
 *
 * A producer (AI agent / CLI / SDK) opens `ws://127.0.0.1:4571/stream` and
 * talks in manifest → block → commit steps:
 *
 * - `stream:manifest` declares the block layout, must arrive before any block.
 * - `stream:block` is only buffered into a bounded per-stream map. It is never
 *   broadcast, so an uncommitted block can never reach the page.
 * - `stream:commit` moves one block into the pending queue; only that point
 *   produces `batch` messages for the browsers.
 * - Each committed block is split into batches of `maxOpsPerBatch` ops and
 *   dispatched strictly in commit order (FIFO), so blocks are never reordered.
 * - A block is done when every batch it produced has been acknowledged by
 *   every browser that received it (`client:batch-done`). With no browser
 *   attached the block is finished immediately and the log says so.
 *
 * End-to-end backpressure: browsers report queue depth through
 * `client:progress`; when the deepest browser queue reaches `highWater` the
 * session pauses (edge triggered), when it drops to `lowWater` it resumes.
 * The producer is not trusted: `maxQueuedBlocks` is a hard limit and
 * `queue_full` tears the session down instead of growing memory.
 */
import type { RawData, WebSocket } from 'ws';
import type { SwarmOp } from '../shared/types.ts';
import type {
  ProducerServerMessage,
  StreamAck,
  StreamBlockKind,
  StreamError,
  StreamErrorCode,
  StreamManifestBlock,
} from '../shared/stream-types.ts';
import { normalizeOps, str } from './normalize.ts';

export const STREAM_LIMITS = {
  /** Concurrent producer sessions. */
  maxStreams: 4,
  /** Blocks a single manifest may declare. */
  maxBlocksPerStream: 64,
  /** Ops inside one `stream:block`. */
  maxOpsPerBlock: 32,
  /** Ops inside one broadcast `batch` (animation pacing). */
  maxOpsPerBatch: 4,
  /** Committed-but-undispatched blocks allowed per stream. */
  maxQueuedBlocks: 8,
  /** Browser queue depth that triggers `pause`. */
  highWater: 6,
  /** Browser queue depth that triggers `resume`. */
  lowWater: 2,
} as const;

type Limits = Record<keyof typeof STREAM_LIMITS, number>;

export interface StreamBatchResult {
  batchId: string;
  clients: number;
}

/** Injected by server/index.ts so this module owns no HTTP/WS registry. */
export interface StreamHooks {
  broadcastOps(
    ops: SwarmOp[],
    source: string,
    file: string | undefined,
    extra: { streamId: string; blockId: string; part: number },
  ): StreamBatchResult;
  /** Deepest browser `client:progress.queued`; 0 when no browser is attached. */
  browserQueueDepth(): number;
  notifyViteBatchDone(batchId: string): void;
  log(line: string): void;
  limits?: Partial<Limits>;
}

interface BlockBuffer {
  seq: number;
  digest: string;
  ops: SwarmOp[];
  committed: boolean;
  started: boolean;
  done: boolean;
  batches: number;
}

interface StreamSession {
  streamId: string;
  source: string;
  file?: string;
  socket: WebSocket;
  createdAt: number;
  manifest: Map<string, StreamManifestBlock>;
  blocks: Map<string, BlockBuffer>;
  /** Committed blocks waiting for dispatch, in commit order. */
  pending: string[];
  doneBlocks: Set<string>;
  paused: boolean;
  endRequested: boolean;
  doneSent: boolean;
  ops: number;
  batches: number;
}

interface InflightBatch {
  streamId: string;
  blockId: string;
  remaining: number;
}

export interface StreamStats {
  streamsStarted: number;
  streamsDone: number;
  streamsAborted: number;
  blocksBuffered: number;
  blocksCommitted: number;
  blocksDone: number;
  batchesBroadcast: number;
  acksSent: number;
  pauseCount: number;
  resumeCount: number;
  queueFullCount: number;
  noBrowserBatches: number;
  errors: number;
  lastError?: string;
}

const OPEN = 1;

export class StreamService {
  private readonly limits: Limits;
  private readonly sessions = new Map<string, StreamSession>();
  private readonly owners = new Map<string, InflightBatch>();
  private readonly counters: StreamStats = {
    streamsStarted: 0,
    streamsDone: 0,
    streamsAborted: 0,
    blocksBuffered: 0,
    blocksCommitted: 0,
    blocksDone: 0,
    batchesBroadcast: 0,
    acksSent: 0,
    pauseCount: 0,
    resumeCount: 0,
    queueFullCount: 0,
    noBrowserBatches: 0,
    errors: 0,
  };

  constructor(private readonly hooks: StreamHooks) {
    this.limits = { ...STREAM_LIMITS, ...(hooks.limits ?? {}) };
  }

  /** Attach a socket accepted on the `/stream` path. */
  handleConnection(socket: WebSocket): void {
    socket.on('message', (data: RawData) => this.handleMessage(socket, data));
    socket.on('close', () => this.dropSocket(socket, 'socket closed'));
    socket.on('error', () => this.dropSocket(socket, 'socket error'));
  }

  activeStreams(): number {
    return this.sessions.size;
  }

  stats(): StreamStats & { activeStreams: number; limits: Limits } {
    return { ...this.counters, activeStreams: this.sessions.size, limits: this.limits };
  }

  /** Called when a browser reports a batch finished. */
  onClientBatchDone(batchId: string): boolean {
    const owner = this.owners.get(batchId);
    if (!owner) return false;
    owner.remaining -= 1;
    if (owner.remaining > 0) return true;

    this.owners.delete(batchId);
    this.hooks.notifyViteBatchDone(batchId);

    const session = this.sessions.get(owner.streamId);
    if (!session) return true;
    if (!this.hasInflightForBlock(session, owner.blockId)) {
      this.markBlockDone(session, owner.blockId);
    }
    this.pumpAll();
    return true;
  }

  /** Called after a browser reported its queue depth. */
  onClientProgress(): void {
    this.pumpAll();
  }

  /**
   * Called when the browser count changes. If the last browser disconnects we
   * settle the in-flight batches instead of letting a producer wait forever.
   */
  onBrowserCount(count: number): void {
    if (count > 0) return;
    const pending = [...this.owners.keys()];
    for (const batchId of pending) {
      const owner = this.owners.get(batchId);
      if (!owner) continue;
      owner.remaining = 1;
      this.hooks.log(`[stream] browser detached · settle ${batchId} without a page to doctor`);
      this.onClientBatchDone(batchId);
    }
  }

  /* ---------------------------------------------------------------- input */

  private handleMessage(socket: WebSocket, data: RawData): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(String(data));
    } catch {
      this.sendError(socket, '', 'bad_message', 'invalid JSON payload', true);
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      this.sendError(socket, '', 'bad_message', 'message must be a JSON object', true);
      return;
    }

    const msg = parsed as Record<string, unknown>;
    const type = str(msg.type) || '';
    const streamId = str(msg.streamId) || '';

    switch (type) {
      case 'stream:begin':
        this.onBegin(socket, streamId, msg);
        return;
      case 'stream:manifest':
        this.onManifest(socket, streamId, msg);
        return;
      case 'stream:block':
        this.onBlock(socket, streamId, msg);
        return;
      case 'stream:commit':
        this.onCommit(socket, streamId, msg);
        return;
      case 'stream:end':
        this.onEnd(socket, streamId);
        return;
      case 'stream:abort':
        this.onAbort(socket, streamId, msg);
        return;
      default:
        this.sendError(socket, streamId, 'bad_message', `unknown message type: ${type || '(empty)'}`, false);
    }
  }

  private onBegin(socket: WebSocket, streamId: string, msg: Record<string, unknown>): void {
    if (!streamId) {
      this.sendError(socket, '', 'bad_message', 'stream:begin needs a streamId', true);
      return;
    }
    if (this.sessions.has(streamId)) {
      this.sendError(socket, streamId, 'bad_message', `streamId already active: ${streamId}`, true);
      return;
    }
    if (this.sessions.size >= this.limits.maxStreams) {
      this.sendError(
        socket,
        streamId,
        'too_many_streams',
        `only ${this.limits.maxStreams} streams can be active at once`,
        true,
      );
      return;
    }

    const session: StreamSession = {
      streamId,
      source: str(msg.source) || 'stream',
      file: str(msg.file),
      socket,
      createdAt: Date.now(),
      manifest: new Map(),
      blocks: new Map(),
      pending: [],
      doneBlocks: new Set(),
      paused: false,
      endRequested: false,
      doneSent: false,
      ops: 0,
      batches: 0,
    };
    this.sessions.set(streamId, session);
    this.counters.streamsStarted += 1;
    this.hooks.log(
      `[stream] begin ${streamId} · ${session.source}${session.file ? ` · ${session.file}` : ''} · ${
        this.sessions.size
      }/${this.limits.maxStreams} active`,
    );
  }

  private onManifest(socket: WebSocket, streamId: string, msg: Record<string, unknown>): void {
    const session = this.require(streamId, socket);
    if (!session) return;
    if (session.manifest.size) {
      this.sendError(socket, streamId, 'bad_message', 'manifest already received', false);
      return;
    }

    const rawBlocks = msg.blocks;
    if (!Array.isArray(rawBlocks) || rawBlocks.length === 0) {
      this.sendError(socket, streamId, 'bad_message', 'stream:manifest needs a non-empty blocks array', true);
      return;
    }
    if (rawBlocks.length > this.limits.maxBlocksPerStream) {
      this.sendError(
        socket,
        streamId,
        'too_many_blocks',
        `manifest has ${rawBlocks.length} blocks, the limit is ${this.limits.maxBlocksPerStream}`,
        true,
      );
      this.dropSession(session, 'too_many_blocks');
      return;
    }

    const known = new Set<string>();
    for (const raw of rawBlocks) {
      if (!raw || typeof raw !== 'object') {
        this.sendError(socket, streamId, 'bad_message', 'manifest block must be an object', true);
        this.dropSession(session, 'bad_message');
        return;
      }
      const entry = raw as Record<string, unknown>;
      const blockId = str(entry.blockId);
      if (!blockId) {
        this.sendError(socket, streamId, 'bad_message', 'manifest block without blockId', true);
        this.dropSession(session, 'bad_message');
        return;
      }
      if (known.has(blockId)) {
        this.sendError(socket, streamId, 'bad_message', `duplicate blockId in manifest: ${blockId}`, true);
        this.dropSession(session, 'bad_message');
        return;
      }
      const deps = Array.isArray(entry.deps)
        ? entry.deps.filter((dep): dep is string => typeof dep === 'string')
        : [];
      for (const dep of deps) {
        if (!known.has(dep)) {
          this.sendError(
            socket,
            streamId,
            'bad_message',
            `dep ${dep} of ${blockId} must appear earlier in the manifest`,
            true,
          );
          this.dropSession(session, 'bad_message');
          return;
        }
      }
      const kind = (str(entry.kind) || 'text') as StreamBlockKind;
      session.manifest.set(blockId, { blockId, kind, selector: str(entry.selector), deps });
      known.add(blockId);
    }

    this.hooks.log(`[stream] manifest ${streamId} · ${rawBlocks.length} block(s)`);
  }

  private onBlock(socket: WebSocket, streamId: string, msg: Record<string, unknown>): void {
    const session = this.require(streamId, socket);
    if (!session) return;

    const blockId = str(msg.blockId);
    if (!blockId) {
      this.sendError(socket, streamId, 'bad_message', 'stream:block needs a blockId', true);
      return;
    }
    if (!session.manifest.has(blockId)) {
      this.sendError(socket, streamId, 'unknown_block', `block ${blockId} is not in the manifest`, false);
      return;
    }

    const seq = typeof msg.seq === 'number' && Number.isFinite(msg.seq) ? Math.floor(msg.seq) : 0;
    if (seq < 1) {
      this.sendError(socket, streamId, 'bad_message', `block ${blockId} needs seq >= 1`, false);
      return;
    }

    const rawOps = msg.ops;
    if (!Array.isArray(rawOps) || rawOps.length === 0) {
      this.sendError(socket, streamId, 'bad_message', `block ${blockId} needs a non-empty ops array`, false);
      return;
    }
    if (rawOps.length > this.limits.maxOpsPerBlock) {
      this.sendError(
        socket,
        streamId,
        'too_many_ops',
        `block ${blockId} has ${rawOps.length} ops, the limit is ${this.limits.maxOpsPerBlock}`,
        false,
      );
      return;
    }

    const normalized = normalizeOps(rawOps, session.source, session.file);
    if (normalized.length !== rawOps.length) {
      this.sendError(
        socket,
        streamId,
        'bad_message',
        `normalize dropped ${rawOps.length - normalized.length} op(s) of block ${blockId}`,
        false,
      );
      return;
    }
    const digest = JSON.stringify(normalized);

    const existing = session.blocks.get(blockId);
    if (!existing) {
      session.blocks.set(blockId, {
        seq,
        digest,
        ops: normalized,
        committed: false,
        started: false,
        done: false,
        batches: 0,
      });
      this.counters.blocksBuffered += 1;
      this.hooks.log(`[stream] buffer ${streamId} · ${blockId} · seq ${seq} · ${normalized.length} op(s)`);
      return;
    }

    if (seq === existing.seq) {
      if (existing.digest === digest) {
        this.hooks.log(`[stream] buffer ${streamId} · ${blockId} · duplicate block ignored (idempotent)`);
        return;
      }
      this.sendError(
        socket,
        streamId,
        'duplicate_seq',
        `block ${blockId} seq ${seq} already carries different content`,
        false,
      );
      return;
    }
    if (seq < existing.seq) {
      this.sendError(
        socket,
        streamId,
        'duplicate_seq',
        `block ${blockId} seq ${seq} is older than seq ${existing.seq}`,
        false,
      );
      return;
    }
    if (existing.committed) {
      this.sendError(socket, streamId, 'duplicate_seq', `block ${blockId} is already committed`, false);
      return;
    }

    existing.seq = seq;
    existing.digest = digest;
    existing.ops = normalized;
    this.hooks.log(`[stream] buffer ${streamId} · ${blockId} · seq ${seq} rebuffered before commit`);
  }

  private onCommit(socket: WebSocket, streamId: string, msg: Record<string, unknown>): void {
    const session = this.require(streamId, socket);
    if (!session) return;

    const blockId = str(msg.blockId);
    if (!blockId) {
      this.sendError(socket, streamId, 'bad_message', 'stream:commit needs a blockId', true);
      return;
    }
    const buffer = session.blocks.get(blockId);
    if (!buffer) {
      this.sendError(socket, streamId, 'unknown_block', `block ${blockId} was never buffered`, false);
      return;
    }

    if (buffer.committed) {
      this.hooks.log(`[stream] commit ${streamId} · ${blockId} · duplicate commit (idempotent)`);
      this.sendAck(session, blockId, buffer.seq, true);
      this.pumpAll();
      return;
    }

    if (session.pending.length >= this.limits.maxQueuedBlocks) {
      this.counters.queueFullCount += 1;
      this.sendError(
        socket,
        streamId,
        'queue_full',
        `pending queue is full (${session.pending.length}/${this.limits.maxQueuedBlocks})`,
        true,
      );
      this.dropSession(session, 'queue_full');
      return;
    }

    buffer.committed = true;
    session.pending.push(blockId);
    this.counters.blocksCommitted += 1;
    this.hooks.log(`[stream] commit ${streamId} · ${blockId} · queued ${session.pending.length}`);
    this.sendAck(session, blockId, buffer.seq, false);
    this.pumpAll();
  }

  private onEnd(socket: WebSocket, streamId: string): void {
    const session = this.require(streamId, socket);
    if (!session) return;
    session.endRequested = true;
    this.hooks.log(`[stream] end requested ${streamId}`);
    this.pumpAll();
  }

  private onAbort(socket: WebSocket, streamId: string, msg: Record<string, unknown>): void {
    const session = this.require(streamId, socket);
    if (!session) return;
    const reason = str(msg.reason) || 'aborted by producer';
    this.hooks.log(`[stream] abort ${streamId} · ${reason}`);
    this.counters.streamsAborted += 1;
    session.pending = [];
    this.dropSession(session, `abort: ${reason}`);
  }

  /* ------------------------------------------------------------- dispatch */

  private pumpAll(): void {
    const sessions = [...this.sessions.values()].sort((a, b) => a.createdAt - b.createdAt);
    for (const session of sessions) this.pump(session);
    this.maybeResume();
    for (const session of sessions) this.finishIfComplete(session);
  }

  private pump(session: StreamSession): void {
    if (session.paused) return;

    while (session.pending.length) {
      const blockId = session.pending[0];
      const buffer = session.blocks.get(blockId);
      // Defensive: only committed blocks may ever be broadcast.
      if (!buffer || !buffer.committed) break;

      const deps = session.manifest.get(blockId)?.deps ?? [];
      if (deps.some((dep) => !session.doneBlocks.has(dep))) break;

      const depth = this.hooks.browserQueueDepth();
      if (depth >= this.limits.highWater) {
        this.pause(session, depth);
        return;
      }

      session.pending.shift();
      this.dispatch(session, blockId, buffer);
    }
  }

  private dispatch(session: StreamSession, blockId: string, buffer: BlockBuffer): void {
    const parts = splitOps(buffer.ops, this.limits.maxOpsPerBatch);
    buffer.started = true;
    buffer.batches = parts.length;

    for (let part = 0; part < parts.length; part += 1) {
      const result = this.hooks.broadcastOps(parts[part], session.source, session.file, {
        streamId: session.streamId,
        blockId,
        part,
      });
      this.counters.batchesBroadcast += 1;
      session.batches += 1;
      session.ops += parts[part].length;

      if (result.clients > 0) {
        this.owners.set(result.batchId, {
          streamId: session.streamId,
          blockId,
          remaining: result.clients,
        });
      } else {
        this.counters.noBrowserBatches += 1;
        this.hooks.notifyViteBatchDone(result.batchId);
        this.hooks.log(
          `[stream] no browser attached · ${result.batchId} · ${parts[part].length} op(s) · block finished`,
        );
      }
    }

    if (!this.hasInflightForBlock(session, blockId)) {
      this.markBlockDone(session, blockId);
    }
  }

  private markBlockDone(session: StreamSession, blockId: string): void {
    if (session.doneBlocks.has(blockId)) return;
    const buffer = session.blocks.get(blockId);
    if (buffer) buffer.done = true;
    session.doneBlocks.add(blockId);
    this.counters.blocksDone += 1;
    this.hooks.log(`[stream] block done ${session.streamId} · ${blockId}`);
    this.finishIfComplete(session);
  }

  private finishIfComplete(session: StreamSession): void {
    if (!session.endRequested || session.doneSent) return;

    if (session.pending.length) {
      const headId = session.pending[0];
      const deps = session.manifest.get(headId)?.deps ?? [];
      const unresolved = deps.filter((dep) => !session.doneBlocks.has(dep));
      if (unresolved.length) {
        this.sendError(
          session.socket,
          session.streamId,
          'bad_message',
          `deps never committed before end: ${unresolved.join(', ')}`,
          false,
        );
        session.pending = [];
      } else {
        return;
      }
    }
    if (this.hasInflight(session)) return;

    session.doneSent = true;
    const done: ProducerServerMessage = {
      type: 'stream:done',
      streamId: session.streamId,
      blocks: session.doneBlocks.size,
      batches: session.batches,
      ops: session.ops,
    };
    this.send(session.socket, done);
    this.counters.streamsDone += 1;
    this.hooks.log(
      `[stream] done ${session.streamId} · ${session.doneBlocks.size} block(s) · ${session.batches} batch(es) · ${session.ops} op(s)`,
    );
    this.sessions.delete(session.streamId);
    this.dropOwners(session.streamId);
  }

  /* ----------------------------------------------------------- backpressure */

  private pause(session: StreamSession, depth: number): void {
    if (session.paused) return;
    session.paused = true;
    this.counters.pauseCount += 1;
    const message: ProducerServerMessage = {
      type: 'stream:backpressure',
      streamId: session.streamId,
      action: 'pause',
      queued: session.pending.length,
      highWater: this.limits.highWater,
      lowWater: this.limits.lowWater,
      retryAfterMs: 120,
    };
    this.send(session.socket, message);
    this.hooks.log(
      `[stream] backpressure pause ${session.streamId} · queued ${session.pending.length} · depth ${depth} >= ${this.limits.highWater}`,
    );
  }

  private maybeResume(): void {
    if (!this.sessions.size) return;
    const depth = this.hooks.browserQueueDepth();
    if (depth > this.limits.lowWater) return;
    for (const session of this.sessions.values()) {
      if (!session.paused) continue;
      session.paused = false;
      this.counters.resumeCount += 1;
      const message: ProducerServerMessage = {
        type: 'stream:backpressure',
        streamId: session.streamId,
        action: 'resume',
        queued: session.pending.length,
        highWater: this.limits.highWater,
        lowWater: this.limits.lowWater,
      };
      this.send(session.socket, message);
      this.hooks.log(
        `[stream] backpressure resume ${session.streamId} · queued ${session.pending.length} · depth ${depth} <= ${this.limits.lowWater}`,
      );
      this.pump(session);
    }
  }

  /* --------------------------------------------------------------- helpers */

  private require(streamId: string, socket: WebSocket): StreamSession | null {
    const session = this.sessions.get(streamId);
    if (session) return session;
    this.sendError(socket, streamId, 'stream_not_found', `no active stream: ${streamId || '(empty)'}`, false);
    return null;
  }

  private hasInflightForBlock(session: StreamSession, blockId: string): boolean {
    for (const owner of this.owners.values()) {
      if (owner.streamId === session.streamId && owner.blockId === blockId) return true;
    }
    return false;
  }

  private hasInflight(session: StreamSession): boolean {
    for (const owner of this.owners.values()) {
      if (owner.streamId === session.streamId) return true;
    }
    return false;
  }

  private sendAck(session: StreamSession, blockId: string, seq: number, duplicate: boolean): void {
    const ack: StreamAck = {
      type: 'stream:ack',
      streamId: session.streamId,
      blockId,
      seq,
      accepted: true,
      duplicate: duplicate || undefined,
      queued: session.pending.length,
    };
    this.counters.acksSent += 1;
    this.send(session.socket, ack);
  }

  private sendError(
    socket: WebSocket,
    streamId: string,
    code: StreamErrorCode,
    message: string,
    fatal: boolean,
  ): void {
    const error: StreamError = { type: 'stream:error', streamId, code, message, fatal };
    this.counters.errors += 1;
    this.counters.lastError = `${code}: ${message}`;
    this.hooks.log(`[stream] error ${code} · ${streamId || '(no stream)'} · ${message}`);
    this.send(socket, error);
  }

  private dropSession(session: StreamSession, reason: string): void {
    if (!this.sessions.has(session.streamId)) return;
    this.sessions.delete(session.streamId);
    this.dropOwners(session.streamId);
    this.hooks.log(`[stream] drop ${session.streamId} · ${reason}`);
  }

  private dropOwners(streamId: string): void {
    for (const [batchId, owner] of [...this.owners]) {
      if (owner.streamId === streamId) this.owners.delete(batchId);
    }
  }

  private dropSocket(socket: WebSocket, reason: string): void {
    for (const session of [...this.sessions.values()]) {
      if (session.socket === socket) this.dropSession(session, reason);
    }
  }

  private send(socket: WebSocket, message: ProducerServerMessage): void {
    if (socket.readyState !== OPEN) return;
    socket.send(JSON.stringify(message));
  }
}

export function splitOps(ops: SwarmOp[], size: number): SwarmOp[][] {
  const out: SwarmOp[][] = [];
  for (let i = 0; i < ops.length; i += size) out.push(ops.slice(i, i + size));
  return out;
}
