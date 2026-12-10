#!/usr/bin/env node
/**
 * Three.js × cursor-swarm demo recorder.
 *
 * Starts an isolated service (4592) + Vite page (5192), drives a 20s edit
 * timeline through `POST /apply`, screenshots the page while the virtual
 * cursors work, and converts the frame sequence into `docs/assets/threejs-demo.gif`.
 *
 * What it proves:
 *   - the cursors edit DOM/CSS on the page (title, subtitle, caption);
 *   - the built-in bridge lets a cursor drive the 3D scene itself: it flies onto
 *     the canvas, presses, and the knot spin / camera orbit / material colour
 *     tween frame by frame inside the page's own `set()` callbacks;
 *   - `action: 'call'` hands the scene back (`knot-reset`);
 *   - the renderer is still owned by the page — the bridge only passes values,
 *     it never touches the WebGL context.
 */
import { spawn, spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import pngjs from 'pngjs';
import gifenc from 'gifenc';

const { PNG } = pngjs;
const { GIFEncoder, quantize, applyPalette } = gifenc;

const ROOT = process.cwd();
const SERVICE_PORT = 4592;
const PAGE_PORT = 5192;
const API = `http://127.0.0.1:${SERVICE_PORT}`;
const PAGE = `http://127.0.0.1:${PAGE_PORT}/`;
const URL = `${PAGE}?swarmWs=ws://127.0.0.1:${SERVICE_PORT}/ws&lang=zh&agents=4`;
const FRAMES = path.join(ROOT, 'demo', '_work', 'threejs-frames');
const GIF = path.join(ROOT, 'docs', 'assets', 'threejs-demo.gif');
const EDGE = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft Edge\\Application\\msedge.exe',
].find((candidate) => existsSync(candidate));
const TSX_CLI = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const VITE_CLI = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');

if (!EDGE) throw new Error('Microsoft Edge not found');
if (!existsSync(TSX_CLI) || !existsSync(VITE_CLI)) throw new Error('dependencies missing; run npm install');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function reachable(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return true;
    } catch {
      /* not up yet */
    }
    await sleep(200);
  }
  return false;
}

const children = [];
function spawnChild(args, extraEnv = {}) {
  const child = spawn(process.execPath, args, {
    cwd: ROOT,
    stdio: 'ignore',
    env: { ...process.env, ...extraEnv },
  });
  children.push(child);
  return child;
}

function stopChildren() {
  for (const child of children) {
    if (!child.pid) continue;
    try {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      } else {
        child.kill('SIGTERM');
      }
    } catch {
      /* best effort */
    }
  }
  children.length = 0;
}

async function apply(ops) {
  const response = await fetch(`${API}/apply`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ops, source: 'threejs-demo' }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`apply failed: ${response.status} ${text}`);
  return JSON.parse(text);
}

/** One bridge op, built here so the demo does not depend on the CLI package. */
function bridge({ target, prop, to, from, duration, action, args, selector = 'canvas' }) {
  return {
    kind: 'bridge',
    selector,
    target,
    prop,
    ...(from === undefined ? {} : { from }),
    ...(to === undefined ? {} : { to }),
    ...(duration === undefined ? {} : { duration }),
    ...(action === undefined ? {} : { action }),
    ...(args === undefined ? {} : { args }),
  };
}

async function waitIdle(page) {
  await page.waitForFunction(
    () => window.__cursorSwarm?.getState().queue.every((task) => task.status === 'done' || task.status === 'failed'),
    null,
    { timeout: 40_000 },
  );
}

/**
 * A blank frame is what a headless WebGL capture looks like when the page layer
 * is not composited yet: the dark stage disappears and the shot is almost all
 * paper-white, with only the overlay chrome on top. This page is dark by design,
 * so "most of the frame is bright" is a reliable blank signal here (measured:
 * blanks ~95%, real frames ~2%).
 */
function isBlank(png) {
  const { width, height, data } = png;
  let light = 0;
  let total = 0;
  for (let y = 24; y < height - 24; y += 8) {
    for (let x = 24; x < width - 24; x += 8) {
      const index = (y * width + x) * 4;
      const luma = (data[index] * 0.299 + data[index + 1] * 0.587 + data[index + 2] * 0.114) / 255;
      if (luma > 0.8) light += 1;
      total += 1;
    }
  }
  return light / Math.max(1, total) > 0.6;
}

async function encodeGif(dir, out) {  const files = (await fs.readdir(dir)).filter((file) => file.endsWith('.png')).sort();
  if (!files.length) throw new Error('no frames captured');
  const gif = GIFEncoder();
  for (let index = 0; index < files.length; index += 1) {
    const png = PNG.sync.read(await fs.readFile(path.join(dir, files[index])));
    const palette = quantize(png.data, 256, { format: 'rgb565' });
    const pixels = applyPalette(png.data, palette, 'rgb565');
    const frameOptions = { palette, delay: 160 };
    if (index === 0) frameOptions.repeat = 0;
    gif.writeFrame(pixels, png.width, png.height, frameOptions);
    if ((index + 1) % 20 === 0) console.log(`[threejs] encoded ${index + 1}/${files.length}`);
  }
  gif.finish();
  await fs.writeFile(out, gif.bytes());
  return files.length;
}

async function main() {
  if (!(await reachable(`${API}/health`, 500))) {
    console.log('[threejs] starting service on :4592');
    spawnChild([TSX_CLI, 'server/index.ts'], { SWARM_PORT: String(SERVICE_PORT), SWARM_HOST: '127.0.0.1' });
    if (!(await reachable(`${API}/health`, 20_000))) throw new Error('service did not start on :4592');
  } else {
    console.log('[threejs] reusing service on :4592');
  }

  if (!(await reachable(PAGE, 500))) {
    console.log('[threejs] starting Vite on :5192');
    spawnChild([VITE_CLI, '--config', 'demo/threejs/vite.config.ts']);
    if (!(await reachable(PAGE, 45_000))) throw new Error('Vite did not start on :5192');
  } else {
    console.log('[threejs] reusing page on :5192');
  }

  await fs.rm(FRAMES, { recursive: true, force: true });
  await fs.mkdir(FRAMES, { recursive: true });

  const browser = await chromium.launch({
    executablePath: EDGE,
    headless: true,
    args: ['--enable-unsafe-swiftshader', '--hide-scrollbars', '--disable-gpu-sandbox'],
  });
  const page = await browser.newPage({ viewport: { width: 800, height: 500 }, deviceScaleFactor: 1 });
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(String(error)));

  console.log('[threejs] opening', URL);
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => Boolean(window.__cursorSwarm), null, { timeout: 30_000 });
  await page.waitForFunction(() => Boolean(document.querySelector('.cs-hud')), null, { timeout: 20_000 });
  await page.waitForFunction(() => Boolean(window.__threeDemo), null, { timeout: 20_000 });
  // From here on a reload means the frame sequence is no longer one timeline:
  // record it (plus real console errors) and fail at the end instead of shipping
  // a gif with a white gap.
  const navigations = [];
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) navigations.push(`nav ${frame.url()}`);
  });
  page.on('console', (message) => {
    if (message.type() === 'error' && !/Failed to load resource/i.test(message.text())) {
      navigations.push(`console ${message.text()}`);
    }
  });
  await sleep(1200);

  let capturing = true;
  let frame = 0;
  let skipped = 0;
  const shoot = async (file) => {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      // WebGL under SwiftShader composites a frame late, so force a fresh frame
      // before the shutter, then verify the pixels instead of trusting it.
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(0)))),
      );
      const buffer = await page.screenshot();
      if (!isBlank(PNG.sync.read(buffer))) {
        await fs.writeFile(file, buffer);
        return true;
      }
      await sleep(140);
    }
    return false;
  };
  const capture = (async () => {
    while (capturing && frame < 320) {
      const file = path.join(FRAMES, `frame-${String(frame + 1).padStart(4, '0')}.png`);
      if (await shoot(file)) frame += 1;
      else skipped += 1;
      await sleep(60);
    }
  })();

  const title = 'THREE.JS × 光标群';
  const subtitle = '光标飞进画布，直接拧 Three.js';
  const caption = '内置桥：光标改的是属性，渲染器还是页面的';

  await page.waitForFunction(() => window.cursorSwarmBridge?.has('knot-spin') === true, null, {
    timeout: 20_000,
  });

  // Three batches of three concurrent units each. A strict one-op-at-a-time
  // timeline leaves every other cursor parked, which is what "idle cursors"
  // looked like: overlapping independent layers keeps all four working.
  console.log('[threejs] 1/4 title + subtitle + spin + material');
  await apply([
    { kind: 'text', selector: '#three-title', text: title, afterText: title, beforeText: '三维工作台' },
    {
      kind: 'text',
      selector: '#three-subtitle',
      text: subtitle,
      afterText: subtitle,
      beforeText: '光标在 DOM 上编辑，场景在 WebGL 里实时渲染。',
    },
    bridge({ target: 'knot-spin', prop: 'spin', to: 540, duration: 1800 }),
    bridge({ target: 'knot-color', prop: 'color', to: '#f472b6', duration: 1500 }),
  ]);
  await waitIdle(page);
  await sleep(350);

  console.log('[threejs] 2/4 orbit + spinX + caption + material');
  await apply([
    bridge({ target: 'orbit', prop: 'orbit', to: 48, duration: 1600 }),
    bridge({ target: 'knot-spin', prop: 'spinX', to: 38, duration: 1500 }),
    {
      kind: 'text',
      selector: '#three-caption',
      text: caption,
      afterText: caption,
      beforeText: '拖动光标改的是 DOM，旋转的是 Three.js。',
    },
    bridge({ target: 'knot-color', prop: 'color', to: '#7dd3fc', duration: 1200 }),
  ]);
  await waitIdle(page);
  await sleep(900);

  console.log('[threejs] 3/4 call reset()');
  await apply([bridge({ target: 'knot-reset', prop: 'reset', action: 'call', args: [] })]);
  await waitIdle(page);
  await sleep(400);

  console.log('[threejs] 4/4 material → #0acf83 + orbit back');
  await apply([
    bridge({ target: 'knot-color', prop: 'color', to: '#0acf83', duration: 900 }),
    bridge({ target: 'orbit', prop: 'orbit', to: -18, duration: 1400 }),
  ]);
  await waitIdle(page);
  await sleep(1200);

  capturing = false;
  await capture;
  await browser.close();
  stopChildren();

  console.log(`[threejs] captured ${frame} frame(s)${skipped ? ` · ${skipped} blank capture(s) dropped` : ''}`);
  if (navigations.length) {
    throw new Error(`page navigated or errored during capture (blank frames): ${navigations.join(' | ')}`);
  }
  const encoded = await encodeGif(FRAMES, GIF);
  const stat = await fs.stat(GIF);
  console.log(`[threejs] GIF ${GIF} · ${encoded} frames · ${(stat.size / 1024 / 1024).toFixed(2)} MB`);
  if (pageErrors.length) console.log(`[threejs] pageerror(s): ${pageErrors.join(' | ')}`);
  console.log('[threejs] done');
}

main().catch((error) => {
  console.error(`[threejs] FAILED: ${error instanceof Error ? error.message : String(error)}`);
  stopChildren();
  process.exit(1);
});
