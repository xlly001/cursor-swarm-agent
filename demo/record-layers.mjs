#!/usr/bin/env node
/**
 * Records `docs/assets/demo.gif` — the README hero.
 *
 * The old GIF came from `demo/_work/record-demo.mjs`, which fired four ops at
 * three cursors, so the clip showed a couple of cursors working while the rest
 * of the pool drifted. This recorder instead runs the same waves the CLI's
 * `demo --loop` posts: wave 0 adds a card, then every wave rewrites all eleven
 * text nodes and six style targets, so each layer of the page is being edited
 * by its own cursor for the whole clip.
 *
 *   node demo/record-layers.mjs [--seconds=22] [--fps=10] [--width=420]
 *
 * Frames are screenshotted straight out of the page (no video round-trip) and
 * palette-encoded with gifenc, so the result is reproducible on any machine
 * that has Edge + `npm install` done.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import pngjs from 'pngjs';
import gifenc from 'gifenc';
import { demoCardCopyPayload, demoDelay, demoPayload, demoWavePayload } from '../cli/ops.mjs';

const { PNG } = pngjs;
const { GIFEncoder, quantize, applyPalette } = gifenc;

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const arg = (name, fallback) => {
  const hit = process.argv.find((value) => value.startsWith(`--${name}=`));
  return hit ? Number(hit.slice(name.length + 3)) : fallback;
};
const SECONDS = arg('seconds', 22);
const FPS = arg('fps', 8);
const WIDTH = arg('width', 400);
const AGENTS = arg('agents', 12);
const VIEWPORT = { width: 640, height: 1138 };
const PORT = 4572;
const BASE = `http://127.0.0.1:${PORT}`;
const SHOTS = path.join(ROOT, 'build-tmp', 'record-frames');
const OUT = path.join(ROOT, 'docs', 'assets', 'demo.gif');

const EDGE_CANDIDATES = [
  process.env.EDGE_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/usr/bin/microsoft-edge',
].filter(Boolean);
const EDGE = EDGE_CANDIDATES.find((file) => existsSync(file));
if (!EDGE) throw new Error('Edge not found — set EDGE_PATH');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

rmSync(SHOTS, { recursive: true, force: true });
mkdirSync(SHOTS, { recursive: true });

const server = spawn(process.execPath, ['dist/server.mjs'], {
  cwd: ROOT,
  env: { ...process.env, SWARM_PORT: String(PORT), SWARM_HOST: '127.0.0.1' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
server.stdout.on('data', () => {});
server.stderr.on('data', (chunk) => process.stderr.write(`[server] ${String(chunk).slice(0, 200)}`));

for (let i = 0; i < 60; i += 1) {
  try {
    if ((await fetch(`${BASE}/health`)).ok) break;
  } catch {
    /* not up yet */
  }
  await sleep(250);
}

const browser = await chromium.launch({
  executablePath: EDGE,
  headless: true,
  args: ['--force-device-scale-factor=1', '--hide-scrollbars'],
});
const page = await browser.newPage({ viewport: VIEWPORT, deviceScaleFactor: 1 });
// `?agents=` pins the pool to the number of layers this page can edit at once,
// so no cursor is left drifting with nothing to do while the clip runs.
await page.goto(`${BASE}/?agents=${AGENTS}`, { waitUntil: 'load' });
await page.waitForFunction(() => window.__cursorSwarm?.getState().connected === true, null, { timeout: 20000 });
// Let the intro formation play out before the first wave, so frame 0 is not a
// half-drawn overlay.
await sleep(1800);

const apply = async (payload) => {
  const res = await fetch(`${BASE}/apply`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...payload, source: 'demo-recording' }),
  });
  if (!res.ok) throw new Error(`apply ${res.status}`);
};

/* Waves are posted from a timer so the page keeps its queue full while the
   screenshot loop below runs at a fixed cadence. A new wave waits for the pool
   to settle: two waves rewriting the same selector at once put two typing
   mirrors on one line, which reads as corrupted copy on screen. */
let waveIndex = 0;
let stopped = false;
const counters = () =>
  page.evaluate(() => {
    const st = window.__cursorSwarm?.getState?.();
    const queue = Array.isArray(st?.queue) ? st.queue : [];
    const pending = queue.filter((task) => task.status === 'queued' || task.status === 'running').length;
    return { done: st?.controls?.doneCount ?? 0, pending };
  });
const settled = async (expected, timeoutMs) => {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await counters();
    if (last && last.done >= expected && last.pending === 0) return true;
    await sleep(150);
  }
  console.log(`[settle] timeout · ${JSON.stringify(last)} (expected ${expected} done)`);
  return false;
};
const waveTimer = (async () => {
  while (!stopped) {
    const before = (await counters())?.done ?? 0;
    const payload =
      waveIndex === 0 ? demoPayload('zh') : demoWavePayload('zh', waveIndex, { bridge: true });
    await apply(payload);
    console.log(`[wave ${waveIndex}] ${payload.ops.length} ops`);
    if (waveIndex === 0) {
      // The created card is an empty shell; typing its two lines is its own
      // batch, so no text appears without a cursor on it.
      await sleep(420);
      const cardCopy = demoCardCopyPayload('zh');
      await apply(cardCopy);
      console.log(`[wave 0 copy] ${cardCopy.ops.length} ops`);
    }
    waveIndex += 1;
    // Tail overlap: the next wave is posted while the last couple of units of
    // this one are still landing, so no cursor ever parks waiting for work —
    // and no selector is typed twice at once, because its lock is already free.
    const deadline = Date.now() + 9000;
    while (Date.now() < deadline) {
      const now = await counters();
      if (now && now.pending <= 2) break;
      await sleep(120);
    }
    await sleep(140);
  }
})();

const startedAt = Date.now();
const frames = [];
let shot = 0;
while ((Date.now() - startedAt) / 1000 < SECONDS) {
  const file = path.join(SHOTS, `frame-${String(shot).padStart(4, '0')}.png`);
  await page.screenshot({ path: file });
  frames.push(file);
  shot += 1;
  const next = startedAt + (shot * 1000) / FPS;
  const wait = next - Date.now();
  if (wait > 0) await sleep(wait);
}

stopped = true;
await waveTimer.catch(() => {});
await browser.close();
server.kill('SIGTERM');

/* ---------------------------------------------------------------- encode */

const gif = GIFEncoder();
let written = 0;
for (const file of frames) {
  const png = PNG.sync.read(await (await import('node:fs/promises')).readFile(file));
  const height = Math.round((png.height / png.width) * WIDTH);
  const scaled = Buffer.alloc(WIDTH * height * 4);
  const sx = png.width / WIDTH;
  const sy = png.height / height;
  for (let y = 0; y < height; y += 1) {
    const srcY = Math.min(png.height - 1, Math.floor(y * sy));
    for (let x = 0; x < WIDTH; x += 1) {
      const srcX = Math.min(png.width - 1, Math.floor(x * sx));
      const src = (png.width * srcY + srcX) << 2;
      const dst = (WIDTH * y + x) << 2;
      scaled[dst] = png.data[src];
      scaled[dst + 1] = png.data[src + 1];
      scaled[dst + 2] = png.data[src + 2];
      scaled[dst + 3] = 255;
    }
  }
  const palette = quantize(scaled, 96, { format: 'rgb565' });
  const pixels = applyPalette(scaled, palette, 'rgb565');
  const options = { palette, delay: Math.round(1000 / FPS) };
  if (written === 0) options.repeat = 0;
  gif.writeFrame(pixels, WIDTH, height, options);
  written += 1;
}
gif.finish();
const bytes = gif.bytes();
writeFileSync(OUT, bytes);

const digest = createHash('sha1').update(bytes).digest('hex').slice(0, 8);
console.log(`[gif] ${written} frames · ${WIDTH}px · ${(bytes.length / 1024 / 1024).toFixed(2)} MB · sha1:${digest} · ${OUT}`);




