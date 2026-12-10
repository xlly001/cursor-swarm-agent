/**
 * Wire types for the streaming "commit boundary" protocol.
 *
 * Producer → service (`ws://127.0.0.1:4571/stream`):
 *   stream:begin → stream:manifest → stream:block … → stream:commit …
 *   → stream:end | stream:abort
 *
 * Service → producer: stream:ack / stream:backpressure / stream:error /
 * stream:done. Browser → service: client:progress / client:batch-done.
 * Service → Vite (role=vite): batch:done.
 *
 * Rules that the server enforces (see server/stream.ts):
 * 1. `stream:manifest` must arrive before any `stream:block`.
 * 2. `stream:block` is only buffered — it is never broadcast.
 * 3. Only `stream:commit` moves a block into the pending queue, and only
 *    committed blocks are split into batches and broadcast.
 * 4. `stream:ack` is emitted once per committed block (duplicates included),
 *    so `N` committed blocks always produce `N` acks.
 *
 * Keep this file dependency-free (types only) so it can be shared by the
 * Node service, the SDK and the browser bundle.
 */
import type { SwarmOp } from './types.ts';

export type StreamBlockKind = 'text' | 'create' | 'style' | 'delete' | 'move' | 'reorder';

export interface StreamBegin {
  type: 'stream:begin';
  streamId: string;
  source: string;
  file?: string;
}

export interface StreamManifestBlock {
  blockId: string;
  kind: StreamBlockKind;
  selector?: string;
  /** May only reference blockIds that appear earlier in the same manifest. */
  deps?: string[];
}

export interface StreamManifest {
  type: 'stream:manifest';
  streamId: string;
  blocks: StreamManifestBlock[];
}

export interface StreamBlock {
  type: 'stream:block';
  streamId: string;
  blockId: string;
  /** Strictly increasing inside one blockId, starting at 1. */
  seq: number;
  /** Complete op list for this block; never send half a JSON payload. */
  ops: SwarmOp[];
}

export interface StreamCommit {
  type: 'stream:commit';
  streamId: string;
  blockId: string;
}

export interface StreamEnd {
  type: 'stream:end';
  streamId: string;
}

export interface StreamAbort {
  type: 'stream:abort';
  streamId: string;
  reason: string;
}

export interface StreamAck {
  type: 'stream:ack';
  streamId: string;
  blockId: string;
  seq: number;
  accepted: boolean;
  /** True when the commit repeated a block that was already committed. */
  duplicate?: boolean;
  /** Committed blocks still waiting to be dispatched, after this ack. */
  queued: number;
}

export type StreamBackpressureAction = 'pause' | 'resume';

export interface StreamBackpressure {
  type: 'stream:backpressure';
  streamId: string;
  action: StreamBackpressureAction;
  queued: number;
  highWater: number;
  lowWater: number;
  retryAfterMs?: number;
}

export type StreamErrorCode =
  | 'bad_message'
  | 'unknown_block'
  | 'duplicate_seq'
  | 'too_many_blocks'
  | 'too_many_ops'
  | 'too_many_streams'
  | 'queue_full'
  | 'stream_not_found';

export interface StreamError {
  type: 'stream:error';
  streamId: string;
  code: StreamErrorCode;
  message: string;
  /** Fatal errors tear the session down; others are informational. */
  fatal?: boolean;
}

export interface StreamDone {
  type: 'stream:done';
  streamId: string;
  /** Blocks that finished dispatching (authored for observability). */
  blocks?: number;
  batches?: number;
  ops?: number;
}

export type ProducerMessage =
  | StreamBegin
  | StreamManifest
  | StreamBlock
  | StreamCommit
  | StreamEnd
  | StreamAbort;

export type ProducerServerMessage = StreamAck | StreamBackpressure | StreamError | StreamDone;

/** Browser → service: queue depth report, used for end-to-end backpressure. */
export interface ClientProgress {
  type: 'client:progress';
  queued: number;
  running: number;
}

/** Browser → service: this batch finished animating. */
export interface ClientBatchDone {
  type: 'client:batch-done';
  batchId: string;
}

/** Service → Vite (`/ws?role=vite`). */
export interface ViteBatchDone {
  type: 'batch:done';
  batchId: string;
}

export type BrowserMessage = ClientProgress | ClientBatchDone;
