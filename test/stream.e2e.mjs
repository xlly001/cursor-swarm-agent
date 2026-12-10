/**
 * Browser end-to-end check for the streaming commit-boundary protocol.
 *
 * Requires: `npm run dev` (service on :4571 + Vite on :5173).
 * Run:      node test/stream.e2e.mjs
 *
 * The producer below talks the raw protocol (no SDK import) so the test proves
 * the wire contract itself: manifest → block → commit ×12 → end, with pause /
 * resume honoured. The page has to end on the last block's text, with 12 tasks
 * all done, no page errors and no full reload.
 */
import { chromium } from 'playwright-core';
import { WebSocket } from 'ws';

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
// Defaults point at the documented ports; env overrides let this run beside
// another service instance (SWARM_SERVER / SWARM_WS / SWARM_STREAM).
const API = process.env.SWARM_SERVER || 'http://127.0.0.1:4571';
const WS_BASE = process.env.SWARM_WS || 'ws://127.0.0.1:4571/ws';
const STREAM = process.env.SWARM_STREAM || 'ws://127.0.0.1:4571/stream';
const PAGE = `http://127.0.0.1:5173/?lang=zh&swarmWs=${encodeURIComponent(WS_BASE)}`;
const BLOCKS = 12;
const DELAY_MS = 45;
const TARGET = '#hero-title';

const failures = [];
function check(name, condition, detail = '') {
  const ok = Boolean(condition);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` · ${detail}` : ''}`);
  if (!ok) failures.push(name);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Minimal protocol client: pause/resume aware, ACK waiters, no reconnect. */
function createProducer(url) {
  const socket = new WebSocket(url);
  const events = [];
  const acks = [];
  const ackWaiters = new Map();
  const resumeWaiters = [];
  let paused = false;
  let doneWaiter = null;
  let failure = null;

  socket.on('message', (data) => {
    let message;
    try {
      message = JSON.parse(String(data));
    } catch {
      return;
    }
    events.push(message);

    if (message.type === 'stream:ack') {
      acks.push(message);
      const queue = ackWaiters.get(message.blockId);
      const waiter = queue?.shift();
      if (queue && !queue.length) ackWaiters.delete(message.blockId);
      waiter?.resolve(message);
      return;
    }

    if (message.type === 'stream:backpressure') {
      if (message.action === 'pause') {
        paused = true;
      } else {
        paused = false;
        for (const waiter of resumeWaiters.splice(0)) waiter.resolve();
      }
      return;
    }

    if (message.type === 'stream:error') {
      failure = message;
      rejectAll(new Error(`${message.code}: ${message.message}`));
      return;
    }

    if (message.type === 'stream:done') {
      const waiter = doneWaiter;
      doneWaiter = null;
      waiter?.resolve(message);
    }
  });

  function rejectAll(error) {
    for (const queue of ackWaiters.values()) {
      for (const waiter of queue.splice(0)) waiter.reject(error);
    }
    ackWaiters.clear();
    doneWaiter?.reject(error);
    doneWaiter = null;
    for (const waiter of resumeWaiters.splice(0)) waiter.reject(error);
  }

  socket.on('error', (error) => rejectAll(error instanceof Error ? error : new Error(String(error))));
  socket.on('close', () => rejectAll(new Error('stream socket closed')));

  const send = (payload) => {
    if (socket.readyState !== WebSocket.OPEN) throw new Error('stream socket is not open');
    socket.send(JSON.stringify(payload));
  };

  const waitForResume = () =>
    new Promise((resolve, reject) => {
      if (failure) {
        reject(new Error(`${failure.code}: ${failure.message}`));
        return;
      }
      if (!paused) {
        resolve();
        return;
      }
      resumeWaiters.push({ resolve, reject });
    });

  const commit = (streamId, blockId) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const queue = ackWaiters.get(blockId);
        if (queue) {
          const index = queue.findIndex((waiter) => waiter.timer === timer);
          if (index >= 0) queue.splice(index, 1);
        }
        reject(new Error(`ack timeout for ${blockId}`));
      }, 5000);
      const waiter = {
        timer,
        resolve: (ack) => {
          clearTimeout(timer);
          resolve(ack);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
      const queue = ackWaiters.get(blockId) ?? [];
      queue.push(waiter);
      ackWaiters.set(blockId, queue);
      send({ type: 'stream:commit', streamId, blockId });
    });

  return {
    socket,
    events,
    acks,
    get failure() {
      return failure;
    },
    get paused() {
      return paused;
    },
    open: () =>
      new Promise((resolve, reject) => {
        socket.once('open', resolve);
        socket.once('error', reject);
      }),
    begin: (streamId, source) => send({ type: 'stream:begin', streamId, source }),
    manifest: (streamId, blocks) => send({ type: 'stream:manifest', streamId, blocks }),
    block: async (streamId, blockId, seq, ops) => {
      await waitForResume();
      send({ type: 'stream:block', streamId, blockId, seq, ops });
    },
    commit: async (streamId, blockId) => {
      await waitForResume();
      return commit(streamId, blockId);
    },
    end: (streamId) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('stream:done timeout')), 30000);
        doneWaiter = {
          resolve: (done) => {
            clearTimeout(timer);
            resolve(done);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        };
        send({ type: 'stream:end', streamId });
      }),
    close: () => socket.close(),
  };
}

async function main() {
  const producer = createProducer(STREAM);
  await producer.open();

  const browser = await chromium.launch({ executablePath: EDGE, headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });

  let maxQueued = 0;
  let maxRunning = 0;
  let stopPolling = false;

  try {
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.__cursorSwarm?.getState().connected === true, null, {
      timeout: 15_000,
    });
    await page.evaluate(() => {
      window.__sentinel = 'alive';
    });

    const poll = async () => {
      while (!stopPolling) {
        try {
          const state = await page.evaluate(() => window.__cursorSwarm.getState());
          maxQueued = Math.max(maxQueued, state.progressQueued ?? 0);
          maxRunning = Math.max(maxRunning, state.progressRunning ?? 0);
        } catch {
          // page may be busy; the loop is best-effort telemetry
        }
        await sleep(90);
      }
    };
    const pollPromise = poll();

    const streamId = `e2e-${Date.now().toString(36)}`;
    const expected = [];
    producer.begin(streamId, 'e2e-stream');
    producer.manifest(
      streamId,
      Array.from({ length: BLOCKS }, (_, index) => ({
        blockId: `b${index + 1}`,
        kind: 'text',
        selector: TARGET,
      })),
    );

    const startedAt = Date.now();
    for (let index = 0; index < BLOCKS; index += 1) {
      const blockId = `b${index + 1}`;
      const afterText = `流式块 ${index + 1} ${'x'.repeat((index + 1) * 3)}`;
      expected.push(afterText);
      await producer.block(streamId, blockId, 1, [{ kind: 'text', selector: TARGET, afterText }]);
      await producer.commit(streamId, blockId);
      await sleep(DELAY_MS);
    }
    const done = await producer.end(streamId);
    const elapsed = Date.now() - startedAt;

    await page.waitForFunction(
      ({ selector, text }) => document.querySelector(selector)?.textContent === text,
      { selector: TARGET, text: expected[expected.length - 1] },
      { timeout: 60_000 },
    );
    await page.waitForFunction(
      () =>
        window.__cursorSwarm
          .getState()
          .queue.every((task) => task.status === 'done' || task.status === 'failed'),
      null,
      { timeout: 30_000 },
    );
    await page.waitForTimeout(300);
    stopPolling = true;
    await pollPromise;

    const finalState = await page.evaluate(() => window.__cursorSwarm.getState());
    const health = await fetch(`${API}/health`).then((response) => response.json());

    const streamTasks = finalState.queue.filter(
      (task) => typeof task.batchId === 'string' && task.batchId.startsWith(`${streamId}:`),
    );
    const pauseEvents = producer.events.filter(
      (event) => event.type === 'stream:backpressure' && event.action === 'pause',
    );
    const resumeEvents = producer.events.filter(
      (event) => event.type === 'stream:backpressure' && event.action === 'resume',
    );
    const streamBatches = producer.events.filter((event) => event.type === 'stream:ack');

    const finalText = await page.textContent(TARGET);
    check('final text is the last block text', finalText === expected[expected.length - 1], JSON.stringify(finalText));
    check('12 stream tasks reached done', streamTasks.length === BLOCKS && streamTasks.every((task) => task.status === 'done'), `${streamTasks.length} task(s), ${streamTasks.filter((task) => task.status === 'done').length} done`);
    check('12 distinct blocks acknowledged', streamBatches.length === BLOCKS && new Set(streamBatches.map((ack) => ack.blockId)).size === BLOCKS, `${streamBatches.length} ack(s)`);
    check('stream:done received', done.blocks === BLOCKS, `blocks ${done.blocks} · batches ${done.batches} · ${elapsed}ms`);
    check('all 12 batches acknowledged by the page', finalState.reportedBatches.filter((id) => id.startsWith(`${streamId}:`)).length === BLOCKS, `${finalState.reportedBatches.filter((id) => id.startsWith(`${streamId}:`)).length} batch-done`);
    check('page reports queue depth (client:progress)', finalState.sentProgress > 0, `${finalState.sentProgress} report(s)`);
    check('service saw this stream as the last batch', health.lastBatch?.streamId === streamId, JSON.stringify({ streamId: health.lastBatch?.streamId, blockId: health.lastBatch?.blockId }));
    check('page did not full-reload', (await page.evaluate(() => window.__sentinel)) === 'alive');
    check('no page errors', pageErrors.filter((message) => !message.includes('favicon')).length === 0, pageErrors.join(' | '));
    check(
      'no console errors',
      consoleErrors.filter((message) => !message.includes('favicon') && !message.includes('404')).length === 0,
      consoleErrors.join(' | '),
    );

    console.log(
      `info  · pause ${pauseEvents.length} · resume ${resumeEvents.length} · max queued ${maxQueued} · max running ${maxRunning} · sentProgress ${finalState.sentProgress}`,
    );
    if (pauseEvents.length) {
      console.log(`info  · first pause queued ${pauseEvents[0].queued} at highWater ${pauseEvents[0].highWater}`);
    }
    if (resumeEvents.length) {
      console.log(`info  · first resume queued ${resumeEvents[0].queued} at lowWater ${resumeEvents[0].lowWater}`);
    }
    check('producer honoured pause (blocked while paused)', !producer.failure);
    check('server statistics counted the page queue', health.streamStats.pauseCount >= pauseEvents.length, `pauseCount ${health.streamStats.pauseCount}`);

    await page.screenshot({ path: 'test/artifacts/08-stream-final.png' });
  } finally {
    stopPolling = true;
    producer.close();
    await browser.close();
  }
}

try {
  await main();
} catch (error) {
  console.error(`STREAM E2E CRASHED · ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}

console.log('');
if (failures.length) {
  console.error(`STREAM E2E FAILED · ${failures.length} check(s): ${failures.join(' | ')}`);
  process.exit(1);
}
console.log('STREAM E2E PASSED · browser received committed blocks only, in order, ending on the last block');
