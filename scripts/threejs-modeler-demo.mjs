#!/usr/bin/env node
/**
 * 3D modeler demo: cursors write a scene-graph "code" panel (DOM rows), the page
 * compiles each row into a Three.js mesh. The swarm pool grows with the live
 * code volume (`rows × 4` lines), so the more code the cursors write, the more
 * cursors join the modeling session.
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
const SERVICE_PORT = 4598;
const PAGE_PORT = 5198;
const API = `http://127.0.0.1:${SERVICE_PORT}`;
const PAGE = `http://127.0.0.1:${PAGE_PORT}/`;
const URL = `${PAGE}?swarmWs=ws://127.0.0.1:${SERVICE_PORT}/ws&lang=zh`;
const FRAMES = path.join(ROOT, 'demo', '_work', 'threejs-modeler-frames');
const GIF = path.join(ROOT, 'docs', 'assets', 'threejs-modeler-demo.gif');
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
    body: JSON.stringify({ ops, source: 'threejs-modeler-demo' }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`apply failed: ${response.status} ${text}`);
  return JSON.parse(text);
}

async function waitIdle(page) {
  await page.waitForFunction(
    () => window.__cursorSwarm?.getState().queue.every((task) => task.status === 'done' || task.status === 'failed'),
    null,
    { timeout: 40_000 },
  );
}

async function encodeGif(dir, out) {
  const files = (await fs.readdir(dir)).filter((file) => file.endsWith('.png')).sort();
  if (!files.length) throw new Error('no frames captured');
  const gif = GIFEncoder();
  for (let index = 0; index < files.length; index += 1) {
    const png = PNG.sync.read(await fs.readFile(path.join(dir, files[index])));
    const palette = quantize(png.data, 256, { format: 'rgb565' });
    const pixels = applyPalette(png.data, palette, 'rgb565');
    const frameOptions = { palette, delay: 160 };
    if (index === 0) frameOptions.repeat = 0;
    gif.writeFrame(pixels, png.width, png.height, frameOptions);
    if ((index + 1) % 25 === 0) console.log(`[modeler] encoded ${index + 1}/${files.length}`);
  }
  gif.finish();
  await fs.writeFile(out, gif.bytes());
  return files.length;
}

function rowHtml({ id, type, x, y, z, scale, rot, color, line }) {
  const label = `${type}  x=${x}  y=${y}  z=${z}`;
  return [
    `<div class="model-row" data-model-id="${id}" data-model="${type}" data-sw-id="row-${id}"`,
    ` style="--x:${x};--y:${y};--z:${z};--scale:${scale};--rot:${rot};--color:${color}">`,
    `<span class="ln">${String(line).padStart(2, '0')}</span>`,
    '<span class="swatch"></span>',
    `<code>${label}</code>`,
    '</div>',
  ].join('');
}

async function createRow(page, spec, waitMs) {
  await apply([
    {
      kind: 'create',
      parentSelector: '#model-tree',
      index: 9999,
      html: rowHtml(spec),
      selector: `[data-sw-id="row-${spec.id}"]`,
    },
  ]);
  await waitIdle(page);
  await sleep(waitMs);
}

async function styleRow(page, id, prop, value, waitMs) {
  await apply([
    {
      kind: 'style',
      selector: `[data-sw-id="row-${id}"]`,
      changes: [{ prop, before: '', after: value }],
    },
  ]);
  await waitIdle(page);
  await sleep(waitMs);
}

async function main() {
  if (!(await reachable(`${API}/health`, 500))) {
    console.log('[modeler] starting service on :4598');
    spawnChild([TSX_CLI, 'server/index.ts'], { SWARM_PORT: String(SERVICE_PORT), SWARM_HOST: '127.0.0.1' });
    if (!(await reachable(`${API}/health`, 20_000))) throw new Error('service did not start on :4598');
  } else {
    console.log('[modeler] reusing service on :4598');
  }

  if (!(await reachable(PAGE, 500))) {
    console.log('[modeler] starting Vite on :5198');
    spawnChild([VITE_CLI, '--config', 'demo/threejs-modeler/vite.config.ts']);
    if (!(await reachable(PAGE, 45_000))) throw new Error('Vite did not start on :5198');
  } else {
    console.log('[modeler] reusing page on :5198');
  }

  await fs.rm(FRAMES, { recursive: true, force: true });
  await fs.mkdir(FRAMES, { recursive: true });

  const browser = await chromium.launch({
    executablePath: EDGE,
    headless: true,
    args: ['--enable-unsafe-swiftshader', '--hide-scrollbars', '--disable-gpu-sandbox'],
  });
  const page = await browser.newPage({ viewport: { width: 960, height: 600 }, deviceScaleFactor: 1 });
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') console.log('[browser]', message.text());
  });

  console.log('[modeler] opening', URL);
  await page.goto(URL, { waitUntil: 'commit', timeout: 20_000 });
  await page.waitForFunction(() => Boolean(window.__cursorSwarm), null, { timeout: 60_000 });
  await page.waitForFunction(() => Boolean(document.querySelector('.cs-hud')), null, { timeout: 30_000 });
  await page.waitForFunction(() => Boolean(window.__threeModeler), null, { timeout: 60_000 });
  await sleep(1200);

  let capturing = true;
  let frame = 0;
  const capture = (async () => {
    while (capturing && frame < 360) {
      frame += 1;
      await page.screenshot({ path: path.join(FRAMES, `frame-${String(frame).padStart(4, '0')}.png`) });
      await sleep(160);
    }
  })();

  console.log('[modeler] title');
  await apply([
    {
      kind: 'text',
      selector: '#model-title',
      text: '3D 建模：代码量决定光标数',
      afterText: '3D 建模：代码量决定光标数',
      beforeText: '3D 建模场景',
    },
  ]);
  await waitIdle(page);
  await sleep(700);

  console.log('[modeler] subtitle');
  await apply([
    {
      kind: 'text',
      selector: '#model-subtitle',
      text: '每一行场景代码由光标写入；代码量越大，参与的光标越多。',
      afterText: '每一行场景代码由光标写入；代码量越大，参与的光标越多。',
      beforeText: '光标编辑场景图代码，页面把它编译成 Three.js 网格。',
    },
  ]);
  await waitIdle(page);
  await sleep(600);

  const first = [
    { id: 'box-1', type: 'box', x: -3, y: 0.7, z: 0, scale: 1, rot: 0, color: '#F24E22', line: 1 },
    { id: 'sphere-1', type: 'sphere', x: -1.2, y: 0.9, z: 0, scale: 1, rot: 0, color: '#0D99FF', line: 2 },
    { id: 'torus-1', type: 'torus', x: 0.8, y: 1.0, z: 0, scale: 1, rot: 0, color: '#A259FF', line: 3 },
    { id: 'cone-1', type: 'cone', x: 2.8, y: 0.9, z: 0, scale: 1, rot: 0, color: '#0ACF83', line: 4 },
    { id: 'box-2', type: 'box', x: 0, y: 0.7, z: 2.2, scale: 1, rot: 0.2, color: '#FFC700', line: 5 },
    { id: 'sphere-2', type: 'sphere', x: -2.2, y: 1.0, z: 2.0, scale: 1, rot: 0, color: '#14AE5C', line: 6 },
  ];
  for (const spec of first) {
    console.log(`[modeler] create ${spec.id}`);
    await createRow(page, spec, 700);
  }

  const second = [
    { id: 'torus-2', type: 'torus', x: 2.1, y: 1.1, z: 2.0, scale: 0.9, rot: 0.4, color: '#FF7262', line: 7 },
    { id: 'cone-2', type: 'cone', x: 3.3, y: 0.9, z: -1.8, scale: 0.8, rot: 0, color: '#1ABCFE', line: 8 },
    { id: 'box-3', type: 'box', x: -3.4, y: 0.6, z: -2.1, scale: 0.9, rot: -0.3, color: '#9747FF', line: 9 },
    { id: 'sphere-3', type: 'sphere', x: 1.3, y: 1.0, z: -2.4, scale: 0.85, rot: 0, color: '#E8467C', line: 10 },
    { id: 'torus-3', type: 'torus', x: -0.5, y: 1.2, z: -2.2, scale: 0.75, rot: 0.8, color: '#00B5CE', line: 11 },
    { id: 'box-4', type: 'box', x: 4.1, y: 0.7, z: 1.2, scale: 1.1, rot: 0.2, color: '#FF8A00', line: 12 },
  ];
  for (const spec of second) {
    console.log(`[modeler] create ${spec.id}`);
    await createRow(page, spec, 350);
  }

  console.log('[modeler] model box-1');
  await styleRow(page, 'box-1', '--x', '1.2', 500);
  await styleRow(page, 'box-1', '--color', '#0D99FF', 500);
  await styleRow(page, 'sphere-1', '--scale', '1.65', 500);
  await styleRow(page, 'torus-1', '--rot', '1.4', 600);

  console.log('[modeler] delete cone-1');
  await apply([{ kind: 'delete', selector: '[data-sw-id="row-cone-1"]', parentSelector: '#model-tree' }]);
  await waitIdle(page);
  await sleep(700);

  console.log('[modeler] caption');
  await apply([
    {
      kind: 'text',
      selector: '#model-caption',
      text: '代码量越大，参与建模的光标越多；每一行都是一次真实的 3D 建模。',
      afterText: '代码量越大，参与建模的光标越多；每一行都是一次真实的 3D 建模。',
      beforeText: '每一行 DOM 都是一条场景代码；光标写完，页面负责生成网格。',
    },
  ]);
  await waitIdle(page);
  await sleep(1400);

  capturing = false;
  await capture;
  await browser.close();
  stopChildren();

  console.log(`[modeler] captured ${frame} frame(s)`);
  const encoded = await encodeGif(FRAMES, GIF);
  const stat = await fs.stat(GIF);
  console.log(`[modeler] GIF ${GIF} · ${encoded} frames · ${(stat.size / 1024 / 1024).toFixed(2)} MB`);
  if (pageErrors.length) console.log(`[modeler] pageerror(s): ${pageErrors.join(' | ')}`);
  console.log('[modeler] done');
}

main().catch((error) => {
  console.error(`[modeler] FAILED: ${error instanceof Error ? error.message : String(error)}`);
  stopChildren();
  process.exit(1);
});
