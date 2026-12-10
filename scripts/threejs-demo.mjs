#!/usr/bin/env node
/**
 * Three.js × cursor-swarm demo recorder.
 *
 * Starts an isolated service (4592) + Vite page (5192), drives a 20s edit
 * timeline through `POST /apply`, screenshots the page while the virtual
 * cursors work, and converts the frame sequence into `docs/assets/threejs-demo.gif`.
 *
 * What it proves (and what it does not):
 *   - the cursors edit DOM/CSS on the page (title, subtitle, panel card, CSS var);
 *   - the Three.js scene keeps its own rAF and reads `--accent` every frame, so
 *     a style op looks like the cursor painting the 3D object;
 *   - the cursors never enter WebGL: editing a mesh/material directly is not a
 *     supported operation (the page would need a DOM control or an HMR edit).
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
const URL = `${PAGE}?swarmWs=ws://127.0.0.1:${SERVICE_PORT}/ws&lang=zh`;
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
  const page = await browser.newPage({ viewport: { width: 960, height: 600 }, deviceScaleFactor: 1 });
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(String(error)));

  console.log('[threejs] opening', URL);
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => Boolean(window.__cursorSwarm), null, { timeout: 30_000 });
  await page.waitForFunction(() => Boolean(document.querySelector('.cs-hud')), null, { timeout: 20_000 });
  await page.waitForFunction(() => Boolean(window.__threeDemo), null, { timeout: 20_000 });
  await sleep(1200);

  let capturing = true;
  let frame = 0;
  const capture = (async () => {
    while (capturing && frame < 320) {
      frame += 1;
      await page.screenshot({ path: path.join(FRAMES, `frame-${String(frame).padStart(4, '0')}.png`) });
      await sleep(160);
    }
  })();

  const title = 'THREE.JS × 光标群';
  const subtitle = '光标改 DOM，WebGL 实时换色';
  const caption = '子 agent 的边界：DOM 可编辑，3D 场景持续渲染';

  console.log('[threejs] 1/5 title');
  await apply([{ kind: 'text', selector: '#three-title', text: title, afterText: title, beforeText: '三维工作台' }]);
  await waitIdle(page);
  await sleep(900);

  console.log('[threejs] 2/5 subtitle');
  await apply([
    {
      kind: 'text',
      selector: '#three-subtitle',
      text: subtitle,
      afterText: subtitle,
      beforeText: '光标在 DOM 上编辑，场景在 WebGL 里实时渲染。',
    },
  ]);
  await waitIdle(page);
  await sleep(900);

  console.log('[threejs] 3/5 CSS variable → orange');
  await apply([
    {
      kind: 'style',
      selector: '#three-root',
      changes: [{ prop: '--accent', before: '#0D99FF', after: '#F24E22' }],
    },
  ]);
  await waitIdle(page);
  await sleep(1800);

  console.log('[threejs] 4/5 create an agent card');
  const cardHtml = [
    '<div class="three-card" data-sw-id="three-card">',
    '<div class="three-card-kicker">AGENT NOTE</div>',
    '<h3>光标插入的 DOM 卡片</h3>',
    '<p>它没有碰 WebGL；Three.js 仍在自己的 rAF 里旋转。</p>',
    '</div>',
  ].join('');
  await apply([
    {
      kind: 'create',
      parentSelector: '#three-panel',
      index: 9999,
      html: cardHtml,
      selector: '[data-sw-id="three-card"]',
    },
  ]);
  await waitIdle(page);
  await sleep(1800);

  console.log('[threejs] 5/5 CSS variable → green + caption');
  await apply([
    {
      kind: 'style',
      selector: '#three-root',
      changes: [{ prop: '--accent', before: '#F24E22', after: '#0ACF83' }],
    },
  ]);
  await waitIdle(page);
  await sleep(900);
  await apply([
    {
      kind: 'text',
      selector: '#three-caption',
      text: caption,
      afterText: caption,
      beforeText: '拖动光标改的是 DOM，旋转的是 Three.js。',
    },
  ]);
  await waitIdle(page);
  await sleep(1500);

  capturing = false;
  await capture;
  await browser.close();
  stopChildren();

  console.log(`[threejs] captured ${frame} frame(s)`);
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
