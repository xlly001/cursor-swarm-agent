#!/usr/bin/env node
/**
 * Streaming demo CLI.
 *
 *   npx tsx cli/stream.ts --blocks 12 --delay 80 --selector "#hero-title"
 *
 * Sends one manifest, then block + commit per chunk. Prints every ACK as it
 * arrives, plus PAUSE / RESUME when the service applies backpressure.
 */
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { StreamProducer, StreamProtocolError } from '../sdk/stream-producer.ts';
import type { StreamError, StreamBackpressure, StreamManifestBlock } from '../shared/stream-types.ts';

const { values } = parseArgs({
  allowPositionals: false,
  options: {
    blocks: { type: 'string' },
    delay: { type: 'string' },
    selector: { type: 'string', short: 's' },
    prefix: { type: 'string' },
    url: { type: 'string' },
    lang: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});

if (values.help) {
  printUsage();
  process.exit(0);
}

const lang = values.lang === 'en' ? 'en' : 'zh';
const totalBlocks = Math.max(1, Number(values.blocks ?? 12));
const delayMs = Math.max(0, Number(values.delay ?? 80));
const selector = values.selector ?? '#hero-title';
const prefix = values.prefix ?? (lang === 'en' ? 'stream block' : '流式块');
const url = values.url ?? 'ws://127.0.0.1:4571/stream';

const producer = new StreamProducer({
  url,
  onAck: (ack) => {
    console.log(
      `ACK    ${ack.blockId}  seq ${ack.seq}  queued ${ack.queued}${ack.duplicate ? '  (duplicate commit, idempotent)' : ''}`,
    );
  },
  onBackpressure: (pressure: StreamBackpressure) => {
    if (pressure.action === 'pause') {
      console.log(`PAUSE  queued ${pressure.queued}  depth >= ${pressure.highWater}  (stop sending)`);
    } else {
      console.log(`RESUME queued ${pressure.queued}  depth <= ${pressure.lowWater}  (resume sending)`);
    }
  },
  onError: (error: StreamError) => {
    console.error(`ERROR  ${error.code}  ${error.message}${error.fatal ? '  (fatal)' : ''}`);
  },
  onDone: (done) => {
    console.log(`DONE   ${done.streamId}  blocks ${done.blocks ?? 0}  batches ${done.batches ?? 0}  ops ${done.ops ?? 0}`);
  },
});

const streamId = `demo-${Date.now().toString(36)}`;
const manifest: StreamManifestBlock[] = Array.from({ length: totalBlocks }, (_, index) => ({
  blockId: `b${index + 1}`,
  kind: 'text',
  selector,
}));

try {
  await producer.open();
  console.log(`BEGIN  ${streamId}  ${totalBlocks} block(s)  delay ${delayMs}ms  selector ${selector}`);

  producer.begin(streamId, 'cli-stream');
  producer.manifest(streamId, manifest);

  for (let index = 0; index < totalBlocks; index += 1) {
    const blockId = `b${index + 1}`;
    const afterText = `${prefix} ${'x'.repeat(index + 1)}`;
    await producer.block(streamId, blockId, [
      { id: `${streamId}-${blockId}`, kind: 'text', selector, afterText },
    ]);
    await producer.commit(streamId, blockId);
    if (delayMs > 0) await sleep(delayMs);
  }

  await producer.end(streamId);
  producer.close();
} catch (error) {
  if (error instanceof StreamProtocolError) {
    console.error(`[stream] failed · ${error.code} · ${error.message}`);
  } else {
    console.error(`[stream] failed · ${error instanceof Error ? error.message : String(error)}`);
  }
  process.exitCode = 1;
  producer.close();
}

function printUsage(): void {
  console.log(`
cursor-swarm streaming CLI

  npx tsx cli/stream.ts --blocks 12 --delay 80 --selector "#hero-title"
  npx tsx cli/stream.ts --blocks 4 --delay 0 --prefix "stream" --lang en

Options:
  --blocks    number of blocks to stream (default 12)
  --delay     pause between commit batches in ms (default 80)
  --selector  target node selector (default #hero-title)
  --prefix    text prefix typed per block (default 流式块 / "stream block")
  --url       stream endpoint (default ws://127.0.0.1:4571/stream)
  --lang      zh | en, only affects the default text prefix
`);
}
