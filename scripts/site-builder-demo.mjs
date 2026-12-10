#!/usr/bin/env node
/**
 * High-quality "live site building" screen recording.
 *
 * The page starts with an empty artboard. Cursor-swarm creates the nav, hero,
 * logos, feature cards, CTA and footer as real DOM; the page mirrors each
 * mutation into a live code panel and exposes the line count to the swarm pool.
 *
 * Records a 1280x720 WebM with Playwright's video recorder (real browser
 * frames, not a screenshot slideshow), plus a final poster PNG.
 */
import { spawn, spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { existsSync } from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const SERVICE_PORT = 4599;
const PAGE_PORT = 5199;
const API = `http://127.0.0.1:${SERVICE_PORT}`;
const PAGE = `http://127.0.0.1:${PAGE_PORT}/`;
const URL = `${PAGE}?swarmWs=ws://127.0.0.1:${SERVICE_PORT}/ws&lang=zh`;
const VIDEO_DIR = path.join(ROOT, 'demo', '_work', 'site-builder-video');
const VIDEO_OUT = path.join(ROOT, 'docs', 'assets', 'site-builder-demo.webm');
const POSTER_OUT = path.join(ROOT, 'docs', 'assets', 'site-builder-poster.png');
const EDGE = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft Edge\\Application\\msedge.exe',
].find((candidate) => existsSync(candidate));
const TSX_CLI = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const VITE_CLI = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');

process.env.PLAYWRIGHT_BROWSERS_PATH = path.join(ROOT, 'demo', '_work', 'pw-browsers');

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
    body: JSON.stringify({ ops, source: 'site-builder-demo' }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`apply failed: ${response.status} ${text}`);
  return JSON.parse(text);
}

async function waitIdle(page) {
  await page.waitForFunction(
    () => window.__cursorSwarm?.getState().queue.every((task) => task.status === 'done' || task.status === 'failed'),
    null,
    { timeout: 50_000 },
  );
}

const nav = `
<nav class="sb-section sb-nav" data-code="sb-nav" data-sw-id="sb-nav">
  <a class="sb-logo"><span class="sb-logo__mark"></span>NOVA</a>
  <div class="sb-links"><a>Product</a><a>Work</a><a>Pricing</a></div>
  <a class="sb-nav-cta">Start free</a>
</nav>`;

const hero = `
<section class="sb-section sb-hero" data-code="sb-hero" data-sw-id="sb-hero">
  <div class="sb-copy">
    <span class="sb-eyebrow">LIVE BUILD</span>
    <h1 id="sb-hero-title" data-sw-id="sb-hero-title">你的下一个网站</h1>
    <p id="sb-hero-sub" data-sw-id="sb-hero-sub">从一条指令开始，光标把它变成真实页面。</p>
    <div class="sb-actions">
      <a class="sb-btn">看实时演示</a>
      <a class="sb-btn sb-btn--ghost">读文档</a>
    </div>
  </div>
  <div class="sb-visual">
    <span class="sb-float sb-float--a">8-48 agents</span>
    <span class="sb-float sb-float--b">real DOM</span>
  </div>
</section>`;

const logos = `
<div class="sb-section sb-logos" data-code="sb-logos" data-sw-id="sb-logos">
  <span>TRUSTED BY BUILDERS</span><span>NORTHWIND</span><span>ACME</span><span>LUMEN</span><span>ORBIT</span>
</div>`;

const features = `
<section class="sb-section sb-features" data-code="sb-features" data-sw-id="sb-features">
  <article class="sb-card"><span class="sb-card__icon">01</span><h3>实时编辑</h3><p>文字逐字键入，结构变化带描边和 FLIP 补位。</p></article>
  <article class="sb-card"><span class="sb-card__icon">02</span><h3>群体光标</h3><p>8-48 个光标按积压和代码量自动伸缩。</p></article>
  <article class="sb-card"><span class="sb-card__icon">03</span><h3>可验证</h3><p>25 套回归、真实 DOM 断言，不是 PPT。</p></article>
</section>`;

const cta = `
<section class="sb-section sb-cta" data-code="sb-cta" data-sw-id="sb-cta">
  <div><h2>把“看起来改了”变成“真的改了”</h2><p>本地服务 + MCP + DSH 插件，接进你现有的 AI 工作流。</p></div>
  <a class="sb-btn">开始构建</a>
</section>`;

const footer = `
<footer class="sb-section sb-footer" data-code="sb-footer" data-sw-id="sb-footer">
  <span>NOVA / built live by cursor-swarm</span><span>25/25 tests green</span>
</footer>`;

async function create(page, html, selector, waitMs = 700) {
  await apply([{ kind: 'create', parentSelector: '#artboard', index: 9999, html, selector }]);
  await waitIdle(page);
  await sleep(waitMs);
}

async function main() {
  if (!(await reachable(`${API}/health`, 500))) {
    console.log('[site] starting service on :4599');
    spawnChild([TSX_CLI, 'server/index.ts'], { SWARM_PORT: String(SERVICE_PORT), SWARM_HOST: '127.0.0.1' });
    if (!(await reachable(`${API}/health`, 20_000))) throw new Error('service did not start on :4599');
  } else {
    console.log('[site] reusing service on :4599');
  }

  if (!(await reachable(PAGE, 500))) {
    console.log('[site] starting Vite on :5199');
    spawnChild([VITE_CLI, '--config', 'demo/site-builder/vite.config.ts']);
    if (!(await reachable(PAGE, 45_000))) throw new Error('Vite did not start on :5199');
  } else {
    console.log('[site] reusing page on :5199');
  }

  await fs.rm(VIDEO_DIR, { recursive: true, force: true });
  await fs.mkdir(VIDEO_DIR, { recursive: true });

  // Import after PLAYWRIGHT_BROWSERS_PATH is set: Playwright resolves its
  // bundled ffmpeg when the module loads, not when the browser launches.
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({
    executablePath: EDGE,
    headless: true,
    args: ['--enable-unsafe-swiftshader', '--hide-scrollbars', '--disable-gpu-sandbox'],
  });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    deviceScaleFactor: 1,
    recordVideo: { dir: VIDEO_DIR, size: { width: 1280, height: 720 } },
  });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') console.log('[browser]', message.text());
  });

  console.log('[site] opening', URL);
  await page.goto(URL, { waitUntil: 'commit', timeout: 20_000 });
  await page.waitForFunction(() => Boolean(window.__cursorSwarm), null, { timeout: 60_000 });
  await page.waitForFunction(() => Boolean(document.querySelector('.cs-hud')), null, { timeout: 30_000 });
  await page.waitForFunction(() => Boolean(window.__siteBuilder), null, { timeout: 60_000 });
  await sleep(1600);

  console.log('[site] nav');
  await create(page, nav, '[data-sw-id="sb-nav"]', 600);

  console.log('[site] hero');
  await create(page, hero, '[data-sw-id="sb-hero"]', 600);

  console.log('[site] hero headline');
  await apply([
    {
      kind: 'text',
      selector: '#sb-hero-title',
      text: '让 AI 在你的网页上动手',
      afterText: '让 AI 在你的网页上动手',
      beforeText: '你的下一个网站',
    },
  ]);
  await waitIdle(page);
  await sleep(500);

  console.log('[site] hero subline');
  await apply([
    {
      kind: 'text',
      selector: '#sb-hero-sub',
      text: '光标在真实 DOM 上打字、画框、插入卡片；改完就是页面新的状态。',
      afterText: '光标在真实 DOM 上打字、画框、插入卡片；改完就是页面新的状态。',
      beforeText: '从一条指令开始，光标把它变成真实页面。',
    },
  ]);
  await waitIdle(page);
  await sleep(500);

  console.log('[site] logos');
  await create(page, logos, '[data-sw-id="sb-logos"]', 500);

  console.log('[site] features');
  await create(page, features, '[data-sw-id="sb-features"]', 600);

  console.log('[site] accent color');
  await apply([
    { kind: 'style', selector: '#artboard', changes: [{ prop: '--accent', before: '#2563eb', after: '#7c3aed' }] },
  ]);
  await waitIdle(page);
  await sleep(900);

  console.log('[site] cta');
  await create(page, cta, '[data-sw-id="sb-cta"]', 600);

  console.log('[site] footer');
  await create(page, footer, '[data-sw-id="sb-footer"]', 600);

  console.log('[site] caption');
  await apply([
    {
      kind: 'text',
      selector: '#builder-caption',
      text: '代码量越大，参与建站的光标越多；每一段网站代码都由光标写入。',
      afterText: '代码量越大，参与建站的光标越多；每一段网站代码都由光标写入。',
      beforeText: '光标在真实 DOM 上建站；右侧是它正在写的代码。',
    },
  ]);
  await waitIdle(page);
  await sleep(2200);

  await page.screenshot({ path: POSTER_OUT });
  const video = page.video();
  await context.close();
  await browser.close();
  stopChildren();

  if (!video) throw new Error('Playwright did not return a video handle');
  const recorded = await video.path();
  await fs.copyFile(recorded, VIDEO_OUT);
  const stat = await fs.stat(VIDEO_OUT);
  console.log(`[site] video ${VIDEO_OUT} · ${(stat.size / 1024 / 1024).toFixed(2)} MB`);
  console.log(`[site] poster ${POSTER_OUT}`);
  if (pageErrors.length) console.log(`[site] pageerror(s): ${pageErrors.join(' | ')}`);
  console.log('[site] done');
}

main().catch((error) => {
  console.error(`[site] FAILED: ${error instanceof Error ? error.message : String(error)}`);
  stopChildren();
  process.exit(1);
});
