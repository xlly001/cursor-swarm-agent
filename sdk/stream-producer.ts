/**
 * Producer SDK for the streaming commit-boundary protocol.
 *
 * Usage:
 *   const producer = new StreamProducer();
 *   await producer.open();
 *   producer.begin(streamId, 'cli-stream');
 *   producer.manifest(streamId, blocks);
 *   await producer.block(streamId, 'b1', [op]);   // buffered, never broadcast
 *   await producer.commit(streamId, 'b1');        // resolves on stream:ack
 *   await producer.end(streamId);                 // resolves on stream:done
 *
 * Backpressure: on `stream:backpressure pause` the SDK stops sending block /
 * commit until `resume` arrives. It never silently retries: an ACK timeout
 * (5s) or an END timeout (30s) rejects the promise so the caller fails fast.
 * There is deliberately no auto-reconnect.
 */
import { WebSocket } from 'ws';
import type { SwarmOp } from '../shared/types.ts';
import type {
  StreamAck,
  StreamBackpressure,
  StreamDone,
  StreamError,
  StreamErrorCode,
  StreamManifestBlock,
  ProducerMessage,
} from '../shared/stream-types.ts';

export class StreamProtocolError extends Error {
  readonly code: StreamErrorCode | 'ack_timeout' | 'end_timeout' | 'socket_closed';

  constructor(code: StreamProtocolError['code'], message: string) {
    super(message);
    this.name = 'StreamProtocolError';
    this.code = code;
  }
}

/**
 * Raw op shape accepted by the producer. `id` / `order` / `deps` are optional
 * here: the service normalises them (server/normalize.ts) before buffering.
 */
export type StreamOpInput = { kind: string } & Record<string, unknown>;

export interface StreamProducerOptions {
  url?: string;
  /** Default 5000ms, applies to each commit acknowledgement. */
  ackTimeoutMs?: number;
  /** Default 30000ms, applies to `end()`. */
  endTimeoutMs?: number;
  /** How many commits may be un-acknowledged at once. Default 4. */
  maxUnacked?: number;
  onBackpressure?: (message: StreamBackpressure) => void;
  onAck?: (message: StreamAck) => void;
  onError?: (message: StreamError) => void;
  onDone?: (message: StreamDone) => void;
}

type AckWaiter = {
  resolve: (ack: StreamAck) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

type DoneWaiter = {
  resolve: (done: StreamDone) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

type ResolveWaiter = {
  resolve: () => void;
  reject: (error: Error) => void;
};

export class StreamProducer {
  private ws: WebSocket | null = null;
  private readonly url: string;
  private readonly ackTimeoutMs: number;
  private readonly endTimeoutMs: number;
  private readonly maxUnacked: number;
  private readonly options: StreamProducerOptions;

  private paused = false;
  private unacked = 0;
  private closedError: Error | null = null;

  private readonly resumeWaiters: ResolveWaiter[] = [];
  private readonly slotWaiters: ResolveWaiter[] = [];
  private readonly ackWaiters = new Map<string, AckWaiter[]>();
  private readonly doneWaiters: DoneWaiter[] = [];
  private readonly seqByBlock = new Map<string, number>();

  constructor(options: StreamProducerOptions = {}) {
    this.options = options;
    this.url = options.url ?? 'ws://127.0.0.1:4571/stream';
    this.ackTimeoutMs = options.ackTimeoutMs ?? 5000;
    this.endTimeoutMs = options.endTimeoutMs ?? 30000;
    this.maxUnacked = options.maxUnacked ?? 4;
  }

  open(): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(this.url);
      this.ws = socket;
      socket.once('open', () => resolve());
      socket.once('error', (error) => reject(error instanceof Error ? error : new Error(String(error))));
      socket.on('message', (data) => this.handleMessage(String(data)));
      socket.on('error', (error) => this.failAll(toError(error)));
      socket.on('close', () => this.failAll(new StreamProtocolError('socket_closed', 'stream socket closed')));
    });
  }

  get isPaused(): boolean {
    return this.paused;
  }

  begin(streamId: string, source: string, file?: string): void {
    this.send({ type: 'stream:begin', streamId, source, file } satisfies ProducerMessage);
  }

  manifest(streamId: string, blocks: StreamManifestBlock[]): void {
    this.send({ type: 'stream:manifest', streamId, blocks } satisfies ProducerMessage);
  }

  /** Buffers one block on the service. Never broadcast before a commit. */
  async block(streamId: string, blockId: string, ops: StreamOpInput[]): Promise<void> {
    await this.waitForResume();
    const key = `${streamId}/${blockId}`;
    const seq = (this.seqByBlock.get(key) ?? 0) + 1;
    this.seqByBlock.set(key, seq);
    this.send({
      type: 'stream:block',
      streamId,
      blockId,
      seq,
      ops: ops as unknown as SwarmOp[],
    } satisfies ProducerMessage);
  }

  /** Commits one buffered block and resolves on its `stream:ack`. */
  async commit(streamId: string, blockId: string): Promise<StreamAck> {
    await this.waitForResume();
    await this.acquireSlot();
    return this.sendAndWaitAck(streamId, blockId);
  }

  /** Ends the stream and resolves when the service reports `stream:done`. */
  end(streamId: string): Promise<StreamDone> {
    this.send({ type: 'stream:end', streamId } satisfies ProducerMessage);
    return new Promise<StreamDone>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new StreamProtocolError('end_timeout', `stream:done not received within ${this.endTimeoutMs}ms`));
      }, this.endTimeoutMs);
      timer.unref?.();
      this.doneWaiters.push({
        resolve: (done) => {
          clearTimeout(timer);
          resolve(done);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
        timer,
      });
    });
  }

  abort(streamId: string, reason: string): void {
    this.send({ type: 'stream:abort', streamId, reason } satisfies ProducerMessage);
  }

  close(): void {
    this.ws?.close();
    this.ws = null;
  }

  /* -------------------------------------------------------------- internals */

  private sendAndWaitAck(streamId: string, blockId: string): Promise<StreamAck> {
    return new Promise<StreamAck>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.removeAckWaiter(blockId, waiter);
        reject(new StreamProtocolError('ack_timeout', `stream:ack for ${blockId} not received within ${this.ackTimeoutMs}ms`));
      }, this.ackTimeoutMs);
      timer.unref?.();
      const waiter: AckWaiter = {
        resolve: (ack) => {
          clearTimeout(timer);
          resolve(ack);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
        timer,
      };
      const queue = this.ackWaiters.get(blockId) ?? [];
      queue.push(waiter);
      this.ackWaiters.set(blockId, queue);
      try {
        this.send({ type: 'stream:commit', streamId, blockId } satisfies ProducerMessage);
      } catch (error) {
        this.removeAckWaiter(blockId, waiter);
        waiter.reject(toError(error));
      }
    });
  }

  private removeAckWaiter(blockId: string, waiter: AckWaiter): void {
    const queue = this.ackWaiters.get(blockId);
    if (!queue) return;
    const index = queue.indexOf(waiter);
    if (index >= 0) queue.splice(index, 1);
    if (!queue.length) this.ackWaiters.delete(blockId);
  }

  private handleMessage(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;
    const message = parsed as { type?: unknown };

    if (message.type === 'stream:ack') {
      const ack = parsed as StreamAck;
      this.unacked = Math.max(0, this.unacked - 1);
      const queue = this.ackWaiters.get(ack.blockId);
      const waiter = queue?.shift();
      if (queue && !queue.length) this.ackWaiters.delete(ack.blockId);
      waiter?.resolve(ack);
      this.flushSlots();
      this.options.onAck?.(ack);
      return;
    }

    if (message.type === 'stream:backpressure') {
      const pressure = parsed as StreamBackpressure;
      if (pressure.action === 'pause') {
        this.paused = true;
      } else {
        this.paused = false;
        this.flushResume();
      }
      this.options.onBackpressure?.(pressure);
      return;
    }

    if (message.type === 'stream:error') {
      const error = parsed as StreamError;
      this.options.onError?.(error);
      this.failAll(new StreamProtocolError(error.code, error.message));
      return;
    }

    if (message.type === 'stream:done') {
      const done = parsed as StreamDone;
      const waiters = this.doneWaiters.splice(0, this.doneWaiters.length);
      for (const waiter of waiters) waiter.resolve(done);
      this.options.onDone?.(done);
    }
  }

  private async waitForResume(): Promise<void> {
    if (this.closedError) throw this.closedError;
    if (!this.paused) return;
    await new Promise<void>((resolve, reject) => {
      this.resumeWaiters.push({ resolve, reject });
    });
  }

  private flushResume(): void {
    const waiters = this.resumeWaiters.splice(0, this.resumeWaiters.length);
    for (const waiter of waiters) waiter.resolve();
  }

  private async acquireSlot(): Promise<void> {
    if (this.closedError) throw this.closedError;
    if (this.unacked < this.maxUnacked) {
      this.unacked += 1;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      this.slotWaiters.push({ resolve, reject });
    });
  }

  private flushSlots(): void {
    while (this.unacked < this.maxUnacked && this.slotWaiters.length) {
      const waiter = this.slotWaiters.shift();
      if (!waiter) break;
      this.unacked += 1;
      waiter.resolve();
    }
  }

  private failAll(error: Error): void {
    if (!this.closedError) this.closedError = error;
    for (const queue of this.ackWaiters.values()) {
      for (const waiter of queue.splice(0, queue.length)) waiter.reject(error);
    }
    this.ackWaiters.clear();
    for (const waiter of this.doneWaiters.splice(0, this.doneWaiters.length)) waiter.reject(error);
    for (const waiter of this.resumeWaiters.splice(0, this.resumeWaiters.length)) waiter.reject(error);
    for (const waiter of this.slotWaiters.splice(0, this.slotWaiters.length)) waiter.reject(error);
    this.unacked = 0;
  }

  private send(message: ProducerMessage): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new StreamProtocolError('socket_closed', 'stream socket is not open');
    }
    this.ws.send(JSON.stringify(message));
  }
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
