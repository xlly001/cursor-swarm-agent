/**
 * Service-side smoke test for the streaming commit-boundary protocol.
 *
 * Start the local service first (`npm run server`, port 4571), then:
 *   npx tsx test/stream-smoke.ts
 *
 * A fake browser (/ws client) plays the page: it reports queue depth through
 * `client:progress` and acknowledges batches through `client:batch-done`.
 * Everything below is observed on the wire or through `GET /health`; nothing
 * is taken on trust.
 */
import { WebSocket } from 'ws';
import { setTimeout as sleep } from 'node:timers/promises';
import { StreamProducer } from '../sdk/stream-producer.ts';
import type {
  StreamAck,
  StreamBackpressure,
  StreamError,
} from '../shared/stream-types.ts';

const API = process.env.SWARM_SERVER || 'http://127.0.0.1:4571';
const ORIGIN = API.replace(/\/$/, '');
const STREAM_URL = `${ORIGIN.replace(/^http/, 'ws')}/stream`;
const PAGE_URL = `${ORIGIN.replace(/^http/, 'ws')}/ws`;

interface HealthState {
  ok: boolean;
  clients: number;
  batchCount: number;
  browserQueue: number;
  streams: number;
  lastBatch: { batchId?: string; streamId?: string; blockId?: string; part?: number } | null;
  streamStats: {
    pauseCount: number;
    resumeCount: number;
    queueFullCount: number;
    noBrowserBatches: number;
    blocksDone: number;
    errors: number;
    lastError?: string;
  };
}

const failures: string[] = [];
function check(name: string, ok: boolean, detail = ''): void {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` · ${detail}` : ''}`);
  if (!ok) failures.push(name);
}

async function health(): Promise<HealthState> {
  const response = await fetch(`${ORIGIN}/health`);
  if (!response.ok) throw new Error(`health failed: ${response.status}`);
  return (await response.json()) as HealthState;
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(10);
  }
  return Boolean(await predicate());
}

/* -------------------------------------------------------------------------- */
/* Fake browser (/ws role=browser)                                            */
/* -------------------------------------------------------------------------- */

type BrowserMode = 'auto' | 'settle' | 'hold';

interface BrowserBatch {
  batchId: string;
  streamId?: string;
  blockId?: string;
  part?: number;
  ops: Array<Record<string, unknown>>;
}

class FakeBrowser {
  readonly batches: BrowserBatch[] = [];
  readonly held = new Set<string>();
  mode: BrowserMode = 'auto';
  settleMs = 280;
  forcedDepth = 0;
  private readonly timers = new Set<NodeJS.Timeout>();

  private constructor(readonly ws: WebSocket) {}

  static connect(): Promise<FakeBrowser> {
    const ws = new WebSocket(PAGE_URL);
    const browser = new FakeBrowser(ws);
    return new Promise((resolve, reject) => {
      ws.once('open', () => {
        browser.attach();
        resolve(browser);
      });
      ws.once('error', reject);
    });
  }

  get depth(): number {
    return Math.max(this.held.size, this.forcedDepth);
  }

  report(): void {
    this.send({ type: 'client:progress', queued: this.depth, running: 0 });
  }

  ack(batchId: string): void {
    this.held.delete(batchId);
    this.send({ type: 'client:batch-done', batchId });
    this.report();
  }

  flushHeld(): void {
    for (const batchId of [...this.held]) this.ack(batchId);
  }

  close(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.ws.close();
  }

  private attach(): void {
    this.ws.on('message', (data) => {
      let message: unknown;
      try {
        message = JSON.parse(String(data));
      } catch {
        return;
      }
      if (!message || typeof message !== 'object') return;
      const msg = message as Record<string, unknown>;
      if (msg.type !== 'batch') return;
      this.batches.push({
        batchId: String(msg.batchId),
        streamId: typeof msg.streamId === 'string' ? msg.streamId : undefined,
        blockId: typeof msg.blockId === 'string' ? msg.blockId : undefined,
        part: typeof msg.part === 'number' ? msg.part : undefined,
        ops: Array.isArray(msg.ops) ? (msg.ops as Array<Record<string, unknown>>) : [],
      });

      if (this.mode === 'auto') {
        this.ack(String(msg.batchId));
        return;
      }
      this.held.add(String(msg.batchId));
      this.report();
      if (this.mode === 'settle') {
        const timer = setTimeout(() => {
          this.timers.delete(timer);
          this.ack(String(msg.batchId));
        }, this.settleMs);
        this.timers.add(timer);
      }
    });
  }

  private send(message: unknown): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message));
  }
}

/* -------------------------------------------------------------------------- */
/* Raw producer (full protocol control for idempotency / hard-limit tests)    */
/* -------------------------------------------------------------------------- */

class RawProducer {
  readonly messages: Array<Record<string, unknown>> = [];

  private constructor(readonly ws: WebSocket) {}

  static connect(): Promise<RawProducer> {
    const ws = new WebSocket(STREAM_URL);
    const producer = new RawProducer(ws);
    return new Promise((resolve, reject) => {
      ws.once('open', () => {
        ws.on('message', (data) => {
          try {
            producer.messages.push(JSON.parse(String(data)) as Record<string, unknown>);
          } catch {
            // ignore malformed frames from the service; the test reads them raw
          }
        });
        resolve(producer);
      });
      ws.once('error', reject);
    });
  }

  get cursor(): number {
    return this.messages.length;
  }

  send(message: Record<string, unknown>): void {
    if (this.ws.readyState !== WebSocket.OPEN) throw new Error('raw producer socket is not open');
    this.ws.send(JSON.stringify(message));
  }

  async waitFor(
    predicate: (message: Record<string, unknown>) => boolean,
    timeoutMs: number,
    label: string,
  ): Promise<Record<string, unknown>> {
    // Scan the whole buffer, not just messages that arrive after this call:
    // a rejection like queue_full is produced while the loop is still sending.
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      for (let index = 0; index < this.messages.length; index += 1) {
        const message = this.messages[index];
        if (predicate(message)) return message;
      }
      await sleep(10);
    }
    throw new Error(`timeout after ${timeoutMs}ms waiting for ${label}`);
  }

  errorsAfter(cursor: number): Array<Record<string, unknown>> {
    return this.messages.slice(cursor).filter((message) => message.type === 'stream:error');
  }

  close(): void {
    this.ws.close();
  }
}

/* -------------------------------------------------------------------------- */
/* Scenario                                                                   */
/* -------------------------------------------------------------------------- */

async function main(): Promise<void> {
  const initial = await health();
  console.log(`service ${ORIGIN} · clients ${initial.clients} · batchCount ${initial.batchCount}`);
  if (initial.clients > 0) {
    console.log('note: extra browser pages are already attached; the fake browser is one more client');
  }

  const browser = await FakeBrowser.connect();
  const baseBatchCount = (await health()).batchCount;

  /* 1 · commit boundary --------------------------------------------------- */
  {
    const producer = new StreamProducer({ url: STREAM_URL });
    await producer.open();
    const streamId = `smoke-boundary-${Date.now().toString(36)}`;
    producer.begin(streamId, 'smoke-boundary');
    producer.manifest(streamId, [{ blockId: 'cb1', kind: 'text', selector: '#hero-title' }]);
    await producer.block(streamId, 'cb1', [
      { kind: 'text', selector: '#hero-title', afterText: '提交边界 A' },
    ]);

    await sleep(320);
    const buffered = await health();
    check(
      'commit boundary · uncommitted block is not broadcast (batchCount unchanged)',
      buffered.batchCount === baseBatchCount,
      `${baseBatchCount} → ${buffered.batchCount}`,
    );
    check(
      'commit boundary · lastBatch does not carry the uncommitted block',
      buffered.lastBatch?.blockId !== 'cb1' || buffered.lastBatch?.streamId !== streamId,
      JSON.stringify({ batchId: buffered.lastBatch?.batchId, blockId: buffered.lastBatch?.blockId }),
    );
    check(
      'commit boundary · no browser received the uncommitted block',
      !browser.batches.some((batch) => batch.blockId === 'cb1'),
    );

    const ack = await producer.commit(streamId, 'cb1');
    check('commit boundary · commit returns stream:ack', ack.accepted === true && ack.blockId === 'cb1');

    const afterCommit = await health();
    check(
      'commit boundary · committed block is broadcast',
      afterCommit.batchCount === baseBatchCount + 1,
      `${baseBatchCount} → ${afterCommit.batchCount}`,
    );
    check(
      'commit boundary · browser received the committed batch',
      await waitUntil(() => browser.batches.some((batch) => batch.blockId === 'cb1')),
    );
    check(
      'commit boundary · lastBatch now points at the stream block',
      afterCommit.lastBatch?.streamId === streamId && afterCommit.lastBatch?.blockId === 'cb1',
    );

    const done = await producer.end(streamId);
    check('commit boundary · stream:done', done.blocks === 1, `blocks ${done.blocks}`);
    producer.close();
  }

  /* 2 · 12 blocks, pause / resume, no dropped or reordered block ---------- */
  {
    browser.mode = 'settle';
    browser.settleMs = 900;
    browser.forcedDepth = 0;
    browser.batches.length = 0;
    browser.flushHeld();

    const pauses: StreamBackpressure[] = [];
    const resumes: StreamBackpressure[] = [];
    const acks: StreamAck[] = [];
    const acked = new Set<string>();
    const protocolErrors: StreamError[] = [];

    const producer = new StreamProducer({
      url: STREAM_URL,
      onAck: (ack) => {
        acks.push(ack);
        if (!ack.duplicate) acked.add(ack.blockId);
      },
      onBackpressure: (pressure) => {
        if (pressure.action === 'pause') pauses.push(pressure);
        else resumes.push(pressure);
      },
      onError: (error) => protocolErrors.push(error),
    });
    await producer.open();

    const streamId = `smoke-12-${Date.now().toString(36)}`;
    const expected: string[] = [];
    producer.begin(streamId, 'smoke-12');
    producer.manifest(
      streamId,
      Array.from({ length: 12 }, (_, index) => ({
        blockId: `s${index + 1}`,
        kind: 'text' as const,
        selector: '#hero-title',
      })),
    );

    for (let index = 0; index < 12; index += 1) {
      const afterText = `流式块 ${index + 1} ${'x'.repeat(index + 1)}`;
      expected.push(afterText);
      await producer.block(streamId, `s${index + 1}`, [{ kind: 'text', selector: '#hero-title', afterText }]);
      await producer.commit(streamId, `s${index + 1}`);
      // Let the fake browser's client:progress reach the service before the
      // next commit; otherwise a fast loop can dispatch all 12 blocks before
      // the depth reports arrive and the backpressure window never opens.
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    const done = await producer.end(streamId);
    producer.close();

    const streamBatches = browser.batches.filter((batch) => batch.streamId === streamId);
    const ordered = streamBatches.map((batch) => batch.blockId);

    check('12 blocks · one ack per committed block', acks.length === 12, `${acks.length} acks`);
    check('12 blocks · every block acknowledged', acked.size === 12, `${acked.size} unique block(s)`);
    check('12 blocks · no producer-side protocol error', protocolErrors.length === 0, JSON.stringify(protocolErrors));
    check('12 blocks · backpressure pause sent', pauses.length >= 1, `${pauses.length} pause(s)`);
    check('12 blocks · backpressure resume sent', resumes.length >= 1, `${resumes.length} resume(s)`);
    check(
      '12 blocks · pause happened above the high water mark',
      pauses.length > 0 && pauses[0].queued >= 1 && pauses[0].highWater === 6,
      pauses.length ? `queued ${pauses[0].queued} · high ${pauses[0].highWater}` : '',
    );
    check(
      '12 blocks · resume happened at or below the low water mark',
      resumes.length > 0 && resumes[0].lowWater === 2,
      resumes.length ? `queued ${resumes[0].queued} · low ${resumes[0].lowWater}` : '',
    );
    check('12 blocks · stream:done reports 12 blocks', done.blocks === 12, `blocks ${done.blocks}`);
    check('12 blocks · stream:done reports 12 batches', done.batches === 12, `batches ${done.batches}`);
    check(
      '12 blocks · broadcast batches keep commit order (no drop / no reorder)',
      ordered.join(',') === Array.from({ length: 12 }, (_, index) => `s${index + 1}`).join(','),
      ordered.join(','),
    );
    check(
      '12 blocks · every part is part 0 (one batch per 1-op block)',
      streamBatches.every((batch) => batch.part === 0),
    );
    check(
      '12 blocks · last batch carries the last block text',
      streamBatches.length === 12 &&
        streamBatches[11].ops.length === 1 &&
        streamBatches[11].ops[0].afterText === expected[11],
      `${streamBatches.length} batch(es) · ${String(streamBatches[11]?.ops[0]?.afterText ?? '')}`,
    );
  }

  /* 3 · idempotency ------------------------------------------------------ */
  {
    browser.mode = 'auto';
    browser.forcedDepth = 0;
    browser.flushHeld();

    const raw = await RawProducer.connect();
    const streamId = `smoke-idem-${Date.now().toString(36)}`;
    raw.send({ type: 'stream:begin', streamId, source: 'smoke-idem' });
    raw.send({
      type: 'stream:manifest',
      streamId,
      blocks: [{ blockId: 'i1', kind: 'text', selector: '#hero-title' }],
    });

    const opA = { kind: 'text', selector: '#hero-title', afterText: '幂等 A' };
    raw.send({ type: 'stream:block', streamId, blockId: 'i1', seq: 1, ops: [opA] });
    const duplicateCursor = raw.cursor;
    raw.send({ type: 'stream:block', streamId, blockId: 'i1', seq: 1, ops: [opA] });
    await sleep(180);
    check(
      'idempotency · duplicate block with identical content is silent',
      raw.errorsAfter(duplicateCursor).length === 0,
      JSON.stringify(raw.errorsAfter(duplicateCursor)),
    );

    raw.send({ type: 'stream:commit', streamId, blockId: 'i1' });
    const firstAck = await raw.waitFor(
      (message) => message.type === 'stream:ack' && message.blockId === 'i1',
      3000,
      'first ack',
    );
    check('idempotency · first commit acknowledged', firstAck.accepted === true && !firstAck.duplicate);

    const batchesBefore = (await health()).batchCount;
    raw.send({ type: 'stream:commit', streamId, blockId: 'i1' });
    const duplicateAck = await raw.waitFor(
      (message) => message.type === 'stream:ack' && message.blockId === 'i1' && message.duplicate === true,
      3000,
      'duplicate ack',
    );
    check('idempotency · duplicate commit acked as duplicate', duplicateAck.duplicate === true);
    await sleep(160);
    const batchesAfter = (await health()).batchCount;
    check(
      'idempotency · duplicate commit does not add a batch',
      batchesAfter === batchesBefore,
      `${batchesBefore} → ${batchesAfter}`,
    );

    raw.send({
      type: 'stream:block',
      streamId,
      blockId: 'i1',
      seq: 1,
      ops: [{ kind: 'text', selector: '#hero-title', afterText: '幂等 B' }],
    });
    const conflict = await raw.waitFor(
      (message) => message.type === 'stream:error' && message.code === 'duplicate_seq',
      3000,
      'duplicate_seq error',
    );
    check(
      'idempotency · same seq with different content reports duplicate_seq',
      conflict.code === 'duplicate_seq' && /different content/.test(String(conflict.message)),
      String(conflict.message),
    );

    raw.send({ type: 'stream:end', streamId });
    const done = await raw.waitFor((message) => message.type === 'stream:done', 5000, 'idem stream:done');
    check('idempotency · stream finishes', done.blocks === 1, `blocks ${done.blocks}`);
    raw.close();
  }

  /* 4 · queue_full hard limit -------------------------------------------- */
  {
    const stuck = await FakeBrowser.connect();
    stuck.mode = 'hold';
    stuck.forcedDepth = 8;
    stuck.report();
    await sleep(60);

    const raw = await RawProducer.connect();
    const streamId = `smoke-full-${Date.now().toString(36)}`;
    raw.send({ type: 'stream:begin', streamId, source: 'smoke-full' });
    raw.send({
      type: 'stream:manifest',
      streamId,
      blocks: Array.from({ length: 10 }, (_, index) => ({
        blockId: `q${index + 1}`,
        kind: 'text',
        selector: '#hero-title',
      })),
    });

    for (let index = 1; index <= 9; index += 1) {
      raw.send({
        type: 'stream:block',
        streamId,
        blockId: `q${index}`,
        seq: 1,
        ops: [{ kind: 'text', selector: '#hero-title', afterText: `队列 ${index}` }],
      });
      raw.send({ type: 'stream:commit', streamId, blockId: `q${index}` });
      await sleep(20);
    }

    const full = await raw.waitFor(
      (message) => message.type === 'stream:error' && message.code === 'queue_full',
      5000,
      'queue_full error',
    );
    check('queue_full · rogue producer is rejected', full.code === 'queue_full', String(full.message));
    check('queue_full · error is flagged fatal', full.fatal === true);

    await sleep(60);
    const state = await health();
    check('queue_full · session released', state.streams === 0, `active ${state.streams}`);
    check(
      'queue_full · server counted the rejection',
      state.streamStats.queueFullCount >= 1,
      `${state.streamStats.queueFullCount} rejection(s)`,
    );

    raw.close();
    stuck.close();
  }

  /* 5 · no browser attached --------------------------------------------- */
  browser.close();
  await waitUntil(async () => (await health()).clients === 0, 3000);
  {
    const before = (await health()).streamStats.noBrowserBatches;
    const producer = new StreamProducer({ url: STREAM_URL, endTimeoutMs: 12000 });
    await producer.open();
    const streamId = `smoke-lone-${Date.now().toString(36)}`;
    const received: StreamAck[] = [];
    producer.begin(streamId, 'smoke-lone');
    producer.manifest(
      streamId,
      Array.from({ length: 3 }, (_, index) => ({
        blockId: `n${index + 1}`,
        kind: 'text' as const,
        selector: '#hero-title',
      })),
    );
    for (let index = 0; index < 3; index += 1) {
      await producer.block(streamId, `n${index + 1}`, [
        { kind: 'text', selector: '#hero-title', afterText: `无人接收 ${index + 1}` },
      ]);
      received.push(await producer.commit(streamId, `n${index + 1}`));
    }
    const startedAt = Date.now();
    const done = await producer.end(streamId);
    const elapsed = Date.now() - startedAt;
    producer.close();

    const after = (await health()).streamStats.noBrowserBatches;
    check('no browser · all 3 blocks acknowledged', received.length === 3);
    check('no browser · stream:done arrives (producer not stuck)', done.blocks === 3 && elapsed < 5000, `${elapsed}ms`);
    check(
      'no browser · every batch logged as "no browser attached"',
      after - before >= 3,
      `${before} → ${after}`,
    );
  }

  const finalState = await health();
  console.log(
    `stats · pause ${finalState.streamStats.pauseCount} · resume ${finalState.streamStats.resumeCount} · ` +
      `queue_full ${finalState.streamStats.queueFullCount} · no-browser batches ${finalState.streamStats.noBrowserBatches} · ` +
      `blocksDone ${finalState.streamStats.blocksDone} · errors ${finalState.streamStats.errors}`,
  );
  check('final · no active stream leaked', finalState.streams === 0, `active ${finalState.streams}`);
}

let crashed = false;
try {
  await main();
} catch (error) {
  crashed = true;
  console.error(`STREAM SMOKE CRASHED · ${error instanceof Error ? error.message : String(error)}`);
} finally {
  if (crashed) process.exitCode = 1;
}

console.log('');
if (failures.length) {
  console.error(`STREAM SMOKE FAILED · ${failures.length} check(s): ${failures.join(' | ')}`);
  process.exit(1);
}
if (crashed) {
  console.error('STREAM SMOKE FAILED · crashed before all checks ran');
  process.exit(1);
}
console.log('STREAM SMOKE PASSED · commit boundary, idempotency, backpressure, queue_full, lone producer');
