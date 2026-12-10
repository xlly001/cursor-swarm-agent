#!/usr/bin/env node
/**
 * 从零录制「Aurora Cloud」整站建造过程（细粒度版）。
 *
 * 原则：DOM 里**不写任何文案、不写关键样式**。
 *   - 结构：create 只建空盒子（无文本节点内容）
 *   - 文案：每个文本节点一条独立 text op（logo、数字、价格、公司名全算）
 *   - 样式：每个可见样式一条独立 style op（卡片阴影、边框、色块高度…）
 *   - 光标池：交给 backlog 驱动（不设 codeVolume），空闲 2.5s 自动退役
 *
 *   node apps/saas-console/scripts/record-build.mjs
 */
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const SERVICE_PORT = 4587;
const PAGE_PORT = 5180;
const API = `http://127.0.0.1:${SERVICE_PORT}`;
const PAGE = `http://127.0.0.1:${PAGE_PORT}`;
const URL = `${PAGE}/stage/?swarmWs=ws://127.0.0.1:${SERVICE_PORT}/ws`;

const OUT_DIR = path.join(ROOT, 'apps', 'saas-console', 'recordings');
const VIDEO_DIR = path.join(OUT_DIR, '_frames');
const WEBM_OUT = path.join(OUT_DIR, 'aurora-build.webm');
const MP4_OUT = path.join(OUT_DIR, 'aurora-build.mp4');
const POSTER_OUT = path.join(OUT_DIR, 'aurora-build-poster.png');

const EDGE = [
  `${process.env['ProgramFiles(x86)'] ?? 'C:/Program Files (x86)'}/Microsoft/Edge/Application/msedge.exe`,
  `${process.env.ProgramFiles ?? 'C:/Program Files'}/Microsoft/Edge/Application/msedge.exe`,
].find((candidate) => existsSync(candidate));

const TSX_CLI = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const VITE_CLI = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
const require = createRequire(import.meta.url);
const FFMPEG = require('@ffmpeg-installer/ffmpeg').path;

process.env.PLAYWRIGHT_BROWSERS_PATH = path.join(ROOT, 'demo', '_work', 'pw-browsers');

if (!EDGE) throw new Error('没有找到 Microsoft Edge');
if (!existsSync(TSX_CLI) || !existsSync(VITE_CLI)) throw new Error('依赖缺失，先跑 npm install');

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
function spawnChild(args, env = {}) {
  const child = spawn(process.execPath, args, {
    cwd: ROOT,
    stdio: 'ignore',
    env: { ...process.env, ...env },
  });
  children.push(child);
  return child;
}

function stopChildren() {
  for (const child of children) {
    if (!child.pid) continue;
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  }
}

async function apply(ops, source = 'aurora-build') {
  const response = await fetch(`${API}/apply`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ops, source }),
  });
  const payload = await response.json();
  if (!response.ok || payload.broadcast === false) {
    throw new Error(`apply failed: ${JSON.stringify(payload)}`);
  }
  return payload;
}

const text = (selector, value) => ({ kind: 'text', selector, text: value, afterText: value });
const style = (selector, prop, value) => ({ kind: 'style', selector, changes: [{ prop, after: value }] });
const create = (selector, html) => ({ kind: 'create', parentSelector: '#stage-board', selector, html });

/* ------------------------------------------------------------------ */
/* 结构：只有空盒子，没有任何文案                                       */
/* ------------------------------------------------------------------ */

const NAV = `
<header class="site-head" id="r-nav"><div class="container head-inner">
  <a class="logo"><span class="logo-mark"></span><span class="logo-text" id="r-brand"></span></a>
  <nav class="head-nav"><a id="r-nav-1"></a><a id="r-nav-2"></a><a id="r-nav-3"></a><a id="r-nav-4"></a></nav>
  <div class="head-actions"><button class="btn btn-ghost" id="r-login"></button><button class="btn btn-primary" id="r-cta"></button></div>
</div></header>`;

const HERO = `
<section class="hero" id="r-hero"><div class="container hero-inner">
  <div class="hero-copy">
    <span class="eyebrow" id="r-eyebrow"></span>
    <h1 id="r-title"></h1>
    <p class="hero-sub" id="r-sub"></p>
    <div class="hero-actions"><button class="btn btn-primary btn-lg" id="r-btn1"></button><button class="btn btn-secondary btn-lg" id="r-btn2"></button></div>
    <p class="hero-note" id="r-note"></p>
  </div>
  <div class="hero-shot"><div class="shot-window" id="r-window">
    <div class="shot-bar"><span class="dot"></span><span class="dot"></span><span class="dot"></span><span class="shot-title" id="r-shot"></span></div>
    <div class="shot-body">
      <aside class="shot-nav"><span class="shot-nav-item is-on"></span><span class="shot-nav-item"></span><span class="shot-nav-item"></span><span class="shot-nav-item"></span></aside>
      <div class="shot-main">
        <div class="shot-kpis">
          <div class="shot-kpi" id="r-kpi1"><i></i><b id="r-k1"></b><small id="r-k1l"></small></div>
          <div class="shot-kpi" id="r-kpi2"><i></i><b id="r-k2"></b><small id="r-k2l"></small></div>
          <div class="shot-kpi" id="r-kpi3"><i></i><b id="r-k3"></b><small id="r-k3l"></small></div>
        </div>
        <div class="shot-chart" id="r-chart">
          <span id="r-bar1"></span><span id="r-bar2"></span><span id="r-bar3"></span><span id="r-bar4"></span><span id="r-bar5"></span>
          <span id="r-bar6"></span><span id="r-bar7"></span><span id="r-bar8"></span><span id="r-bar9"></span><span id="r-bar10"></span>
        </div>
      </div>
    </div>
  </div></div>
</div></section>`;

const LOGOS = `
<section class="logos" id="r-logos"><div class="container">
  <p class="logos-title" id="r-logos-title"></p>
  <div class="logo-row">
    <span id="r-logo1"></span><span id="r-logo2"></span><span id="r-logo3"></span>
    <span id="r-logo4"></span><span id="r-logo5"></span><span id="r-logo6"></span>
  </div>
</div></section>`;

const METRICS = `
<section class="metrics" id="r-metrics"><div class="container metric-row">
  <div class="metric"><b id="r-mn1"></b><span id="r-m1"></span></div>
  <div class="metric"><b id="r-mn2"></b><span id="r-m2"></span></div>
  <div class="metric"><b id="r-mn3"></b><span id="r-m3"></span></div>
</div></section>`;

const FEATURES = `
<section class="section" id="r-features"><div class="container">
  <div class="section-head"><h2 id="r-f-title"></h2><p id="r-f-sub"></p></div>
  <div class="feature-grid">
    <article class="card feature" id="r-f1"><span class="feature-ico"></span><h3 id="r-f1t"></h3><p id="r-f1d"></p></article>
    <article class="card feature" id="r-f2"><span class="feature-ico"></span><h3 id="r-f2t"></h3><p id="r-f2d"></p></article>
    <article class="card feature" id="r-f3"><span class="feature-ico"></span><h3 id="r-f3t"></h3><p id="r-f3d"></p></article>
  </div>
</div></section>`;

const VOICE = `
<section class="voice" id="r-voice"><div class="container">
  <div class="section-head"><h2 id="r-v-title"></h2><p id="r-v-sub"></p></div>
  <div class="quote-grid">
    <article class="card quote" id="r-v1"><p class="quote-text" id="r-v1t"></p><span class="quote-name" id="r-v1n"></span></article>
    <article class="card quote" id="r-v2"><p class="quote-text" id="r-v2t"></p><span class="quote-name" id="r-v2n"></span></article>
    <article class="card quote" id="r-v3"><p class="quote-text" id="r-v3t"></p><span class="quote-name" id="r-v3n"></span></article>
  </div>
</div></section>`;

const PRICING = `
<section class="section" id="r-pricing"><div class="container">
  <div class="section-head"><h2 id="r-p-title"></h2><p id="r-p-sub"></p></div>
  <div class="price-grid">
    <article class="card price" id="r-p1">
      <h3 id="r-p1n"></h3>
      <p class="price-amount"><b id="r-p1a"></b><span id="r-p1per"></span></p>
      <p class="muted" id="r-p1d"></p>
      <ul class="price-list"><li id="r-p1f1"></li><li id="r-p1f2"></li><li id="r-p1f3"></li></ul>
      <button class="btn btn-secondary" id="r-p1b"></button>
    </article>
    <article class="card price" id="r-p2">
      <span class="price-badge" id="r-p2badge"></span>
      <h3 id="r-p2n"></h3>
      <p class="price-amount"><b id="r-p2a"></b><span id="r-p2per"></span></p>
      <p class="muted" id="r-p2d"></p>
      <ul class="price-list"><li id="r-p2f1"></li><li id="r-p2f2"></li><li id="r-p2f3"></li></ul>
      <button class="btn btn-primary" id="r-p2b"></button>
    </article>
    <article class="card price" id="r-p3">
      <h3 id="r-p3n"></h3>
      <p class="price-amount"><b id="r-p3a"></b><span id="r-p3per"></span></p>
      <p class="muted" id="r-p3d"></p>
      <ul class="price-list"><li id="r-p3f1"></li><li id="r-p3f2"></li><li id="r-p3f3"></li></ul>
      <button class="btn btn-secondary" id="r-p3b"></button>
    </article>
  </div>
</div></section>`;

const FOOTER = `
<footer class="site-foot" id="r-footer"><div class="container foot-grid">
  <div class="foot-brand">
    <a class="logo"><span class="logo-mark"></span><span class="logo-text" id="r-fbrand"></span></a>
    <p class="muted" id="r-fdesc"></p>
  </div>
  <div class="foot-col"><b id="r-ft1"></b><a id="r-ft1a"></a><a id="r-ft1b"></a><a id="r-ft1c"></a></div>
  <div class="foot-col"><b id="r-ft2"></b><a id="r-ft2a"></a><a id="r-ft2b"></a><a id="r-ft2c"></a></div>
  <div class="foot-col"><b id="r-ft3"></b><a id="r-ft3a"></a><a id="r-ft3b"></a><a id="r-ft3c"></a></div>
</div>
<div class="container foot-bottom"><span id="r-copy"></span><span class="muted" id="r-legal"></span></div>
</footer>`;

/* ------------------------------------------------------------------ */
/* 文案：一个文本节点 = 一条 op                                        */
/* ------------------------------------------------------------------ */

const TEXT_NAV_HERO = [
  text('#r-brand', 'Aurora'),
  text('#r-nav-1', '产品'),
  text('#r-nav-2', '解决方案'),
  text('#r-nav-3', '定价'),
  text('#r-nav-4', '文档'),
  text('#r-login', '登录'),
  text('#r-cta', '开始使用'),
  text('#r-eyebrow', '企业级云原生平台'),
  text('#r-title', '让每一次发布，都可观测、可回滚、可规模化'),
  text('#r-sub', '统一管理计算、存储与访问策略。Aurora 把复杂的多云运维收敛成一套清晰的界面与 API。'),
  text('#r-btn1', '免费开始'),
  text('#r-btn2', '预约演示'),
  text('#r-note', '无需信用卡 · 5 分钟接入 · 支持私有化部署'),
  text('#r-shot', 'aurora.console'),
  text('#r-k1', '128'),
  text('#r-k1l', '运行中'),
  text('#r-k2', '99.98%'),
  text('#r-k2l', '可用性'),
  text('#r-k3', '182ms'),
  text('#r-k3l', 'P95 延迟'),
];

const TEXT_SOCIAL = [
  text('#r-logos-title', '已有 4,000+ 团队在 Aurora 上运行生产负载'),
  text('#r-logo1', 'Northwind'),
  text('#r-logo2', 'Helix'),
  text('#r-logo3', 'Quantum'),
  text('#r-logo4', 'Lumen'),
  text('#r-logo5', 'Vertex'),
  text('#r-logo6', 'Beacon'),
  text('#r-mn1', '99.99%'),
  text('#r-m1', '多区域 SLA'),
  text('#r-mn2', '12ms'),
  text('#r-m2', '边缘调度延迟'),
  text('#r-mn3', '4,000+'),
  text('#r-m3', '企业客户'),
];

const TEXT_FEATURES = [
  text('#r-f-title', '一套平台，覆盖完整的云上生命周期'),
  text('#r-f-sub', '从资源编排到安全审计，每个环节都有明确的边界与可追溯的记录。'),
  text('#r-f1t', '统一编排'),
  text('#r-f1d', '声明式描述资源，变更自动生成差异预览与回滚计划。'),
  text('#r-f2t', '可观测性'),
  text('#r-f2d', '指标、日志与链路追踪共用一套标签体系，告警直达负责人。'),
  text('#r-f3t', '最小权限'),
  text('#r-f3d', 'RBAC 与策略即代码，所有高危操作强制留痕并可回放。'),
];

const TEXT_VOICE = [
  text('#r-v-title', '他们如何把复杂度收敛'),
  text('#r-v-sub', '来自 12 个团队的现场反馈'),
  text('#r-v1t', '接入两周，回滚次数从每周 3 次降到 0。'),
  text('#r-v1n', '周哲 · 平台工程负责人'),
  text('#r-v2t', '审计日志终于能直接交给合规团队。'),
  text('#r-v2n', '林岚 · 安全总监'),
  text('#r-v3t', '灰度放量不用再开会对齐。'),
  text('#r-v3n', '陈默 · SRE'),
];

const TEXT_FOOTER = [
  text('#r-fbrand', 'Aurora'),
  text('#r-fdesc', '为规模化团队而生的云原生平台。'),
  text('#r-ft1', '产品'),
  text('#r-ft1a', '编排'),
  text('#r-ft1b', '可观测性'),
  text('#r-ft1c', '定价'),
  text('#r-ft2', '资源'),
  text('#r-ft2a', '文档'),
  text('#r-ft2b', 'API 参考'),
  text('#r-ft2c', '状态页'),
  text('#r-ft3', '公司'),
  text('#r-ft3a', '关于我们'),
  text('#r-ft3b', '安全'),
  text('#r-ft3c', '联系'),
  text('#r-copy', '© 2026 Aurora Cloud. 保留所有权利。'),
  text('#r-legal', '隐私政策 · 服务条款'),
];

const TEXT_PRICING = [
  text('#r-p-title', '按团队规模计费，不按席位绑架'),
  text('#r-p-sub', '所有版本都包含审计日志与最小权限模型。'),
  text('#r-p1n', '标准版'),
  text('#r-p1a', '¥0'),
  text('#r-p1per', '/ 月起'),
  text('#r-p1d', '适合验证与小型团队'),
  text('#r-p1f1', '最多 10 个实例'),
  text('#r-p1f2', '7 天审计留存'),
  text('#r-p1f3', '社区支持'),
  text('#r-p1b', '免费开始'),
  text('#r-p2badge', '最受欢迎'),
  text('#r-p2n', '团队版'),
  text('#r-p2a', '¥2,400'),
  text('#r-p2per', '/ 月起'),
  text('#r-p2d', '适合成长期业务团队'),
  text('#r-p2f1', '不限实例数量'),
  text('#r-p2f2', '90 天审计留存'),
  text('#r-p2f3', '工作日 4 小时响应'),
  text('#r-p2b', '立即开通'),
  text('#r-p3n', '企业版'),
  text('#r-p3a', '按需'),
  text('#r-p3d', '适合大型组织与私有化部署'),
  text('#r-p3f1', '专属集群与网络隔离'),
  text('#r-p3f2', '审计永久留存'),
  text('#r-p3f3', '7×24 专属支持'),
  text('#r-p3b', '联系销售'),
];

/* 样式：一个元素一条 op，图表柱高也逐条给 */
const STYLE_PASS = [
  style('#r-kpi1', 'background', '#ffffff'),
  style('#r-kpi2', 'background', '#ffffff'),
  style('#r-kpi3', 'background', '#ffffff'),
  style('#r-bar1', 'height', '34%'),
  style('#r-bar2', 'height', '52%'),
  style('#r-bar3', 'height', '44%'),
  style('#r-bar4', 'height', '68%'),
  style('#r-bar5', 'height', '58%'),
  style('#r-bar6', 'height', '79%'),
  style('#r-bar7', 'height', '66%'),
  style('#r-bar8', 'height', '88%'),
  style('#r-bar9', 'height', '74%'),
  style('#r-bar10', 'height', '95%'),
  style('#r-bar10', 'opacity', '0.7'),
  style('#r-f1', 'box-shadow', '0 1px 3px rgba(0, 0, 0, 0.08)'),
  style('#r-f2', 'box-shadow', '0 1px 3px rgba(0, 0, 0, 0.08)'),
  style('#r-f3', 'box-shadow', '0 1px 3px rgba(0, 0, 0, 0.08)'),
  style('#r-v1', 'box-shadow', '0 8px 20px rgba(22, 93, 255, 0.1)'),
  style('#r-v2', 'box-shadow', '0 8px 20px rgba(22, 93, 255, 0.1)'),
  style('#r-v3', 'box-shadow', '0 8px 20px rgba(22, 93, 255, 0.1)'),
  style('#r-p2', 'border-color', '#165dff'),
  style('#r-p1', 'border-radius', '8px'),
  style('#r-p3', 'border-radius', '8px'),
  style('#r-cta', 'background', '#165dff'),
  style('#r-btn1', 'background', '#165dff'),
  style('#r-mn1', 'font-weight', '300'),
  style('#r-mn2', 'font-weight', '300'),
  style('#r-mn3', 'font-weight', '300'),
];

/* ------------------------------------------------------------------ */

async function main() {
  await fs.mkdir(OUT_DIR, { recursive: true });
  await fs.rm(VIDEO_DIR, { recursive: true, force: true });
  await fs.mkdir(VIDEO_DIR, { recursive: true });

  if (!(await reachable(`${API}/health`, 500))) {
    spawnChild([TSX_CLI, 'server/index.ts'], {
      SWARM_PORT: String(SERVICE_PORT),
      SWARM_HOST: '127.0.0.1',
    });
    if (!(await reachable(`${API}/health`, 25_000))) throw new Error('服务未就绪');
  }

  if (!(await reachable(PAGE, 500))) {
    spawnChild([VITE_CLI, '--config', 'apps/saas-console/vite.config.ts']);
    if (!(await reachable(PAGE, 45_000))) throw new Error('页面未就绪');
  }

  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({
    executablePath: EDGE,
    headless: true,
    args: [
      '--enable-unsafe-swiftshader',
      '--hide-scrollbars',
      '--disable-gpu-sandbox',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
    ],
  });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    deviceScaleFactor: 1,
    recordVideo: { dir: VIDEO_DIR, size: { width: 1280, height: 720 } },
  });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(String(error)));

  console.log('[rec] 打开舞台', URL);
  await page.goto(URL, { waitUntil: 'commit', timeout: 20_000 });
  await page.waitForFunction(() => Boolean(document.querySelector('.cs-hud')), null, { timeout: 60_000 });
  await page.waitForFunction(() => Boolean(window.__cursorSwarm), null, { timeout: 60_000 });

  await page.evaluate(() => {
    const button = [...document.querySelectorAll('.cs-demo-dock button')].find(
      (node) => node.textContent.trim() === '直播',
    );
    if (button) button.click();
  });
  await page.waitForTimeout(1600);

  const scrollTo = async (selector) => {
    await page.evaluate((sel) => {
      document.querySelector(sel)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, selector);
    await page.waitForTimeout(900);
  };

  console.log('[rec] 1 → 七个空盒子（逐块落位）');
  await apply([
    create('#r-nav', NAV),
    create('#r-hero', HERO),
    create('#r-logos', LOGOS),
    create('#r-metrics', METRICS),
    create('#r-features', FEATURES),
    create('#r-voice', VOICE),
    create('#r-pricing', PRICING),
    create('#r-footer', FOOTER),
  ]);
  await page.waitForTimeout(4600);

  console.log('[rec] 2 → 顶栏 + Hero 文案（20 条独立 text op）');
  await apply(TEXT_NAV_HERO);
  await page.waitForTimeout(4000);

  console.log('[rec] 3 → 客户条 + 数字条（13 条）');
  await scrollTo('#r-logos');
  await apply(TEXT_SOCIAL);
  await page.waitForTimeout(3200);

  console.log('[rec] 4 → 功能区（8 条）');
  await scrollTo('#r-features');
  await apply(TEXT_FEATURES);
  await page.waitForTimeout(2800);

  console.log('[rec] 5 → 客户之声（8 条）');
  await scrollTo('#r-voice');
  await apply(TEXT_VOICE);
  await page.waitForTimeout(2600);

  console.log('[rec] 6 → 定价（27 条）');
  await scrollTo('#r-pricing');
  await apply(TEXT_PRICING);
  await page.waitForTimeout(5200);

  console.log('[rec] 7 → 页脚（15 条）');
  await scrollTo('#r-footer');
  await apply(TEXT_FOOTER);
  await page.waitForTimeout(3000);

  console.log('[rec] 8 → 样式逐条落（27 条 style op）');
  await scrollTo('#r-hero');
  await apply(STYLE_PASS);
  await page.waitForTimeout(2600);

  for (const target of ['#r-features', '#r-pricing', '#r-footer']) {
    await scrollTo(target);
    await page.waitForTimeout(900);
  }
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'smooth' }));
  await page.waitForTimeout(1600);

  await page.screenshot({ path: POSTER_OUT });
  const video = page.video();
  await context.close();
  await browser.close();
  stopChildren();

  if (!video) throw new Error('Playwright 没有返回视频句柄');
  await fs.copyFile(await video.path(), WEBM_OUT);
  await fs.rm(VIDEO_DIR, { recursive: true, force: true });

  spawnSync(
    FFMPEG,
    ['-y', '-i', WEBM_OUT, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '23', '-movflags', '+faststart', MP4_OUT],
    { stdio: 'ignore' },
  );

  const mp4 = existsSync(MP4_OUT) ? (await fs.stat(MP4_OUT)).size : 0;
  const webm = (await fs.stat(WEBM_OUT)).size;
  console.log(`[rec] webm ${(webm / 1024 / 1024).toFixed(2)} MB → ${WEBM_OUT}`);
  console.log(`[rec] mp4  ${(mp4 / 1024 / 1024).toFixed(2)} MB → ${MP4_OUT}`);
  console.log(`[rec] poster → ${POSTER_OUT}`);
  if (pageErrors.length) console.log(`[rec] pageerror: ${pageErrors.join(' | ')}`);
  console.log('[rec] done');
}

main().catch((error) => {
  console.error(`[rec] FAILED: ${error instanceof Error ? error.message : String(error)}`);
  stopChildren();
  process.exit(1);
});
