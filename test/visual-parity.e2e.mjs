/**
 * Module 07 · visual parity e2e.
 *
 * Boots the live page, screenshots the three reference states (idle / typing /
 * stress), measures the visual tokens that the reference rebuild fixes, and
 * composes a side-by-side sheet against the reference screenshots kept in
 * test/fixtures/reference-shots (override with SWARM_REF_SHOTS). When that
 * folder is absent the sheet section is skipped; token assertions still run.
 *
 * No new dependencies: the sheet is an HTML page with two <img> columns,
 * screenshotted by the same Playwright browser.
 *
 * Ports: SWARM_VISUAL_URL / SWARM_VISUAL_API override them. The defaults are the
 * repo's own dev pair (5173 / 4571); the 4586 / 5186 pair is currently occupied
 * by a parallel worktree, so this suite never touches it.
 */
import { copyFileSync, existsSync, unlinkSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { platform } from 'node:os';
import { resolve } from 'node:path';
import { chromium } from 'playwright-core';

const BASE = process.env.SWARM_VISUAL_URL || 'http://127.0.0.1:5173';
const API = process.env.SWARM_VISUAL_API || 'http://127.0.0.1:4571';
const ARTIFACTS = 'test/artifacts';
const REF_SHOTS = process.env.SWARM_REF_SHOTS || resolve('test/fixtures/reference-shots');
const VIEW = { width: 1440, height: 900 };

/** Reference panels paired with each state (read-only source, copied in). */
const REFS = {
  idle: 'ref-on-ours-01.png',
  typing: 'ref-on-ours-02.png',
  stress: 'ref-rebuild-05-final.png',
};

const HERO_TEXT =
  '视觉对齐验收：这条文本会被逐字写入，用来验证红色参考线 1px #F24822 加 6px 光晕、' +
  '青色吸附线、选区信息卡和光标标签圆角 2px 都保持参考实现的观感，同时不改变调度顺序。';
const STRESS_OPS = [
  { id: 'vp-s1', kind: 'text', selector: '#hero-title', text: '压力对齐 A：并发写入标题，观察多光标与参考线。' },
  { id: 'vp-s2', kind: 'text', selector: '#hero-lede', text: '压力对齐 B：并发写入导语，验证标签与动作副标签的排布。' },
  { id: 'vp-s3', kind: 'text', selector: '#panel-copy', text: '压力对齐 C：并发写入面板文案，检查 HUD 进度条与光标点间距。' },
  { id: 'vp-s4', kind: 'text', selector: '#watch-target', text: '压力对齐 D' },
  { id: 'vp-s5', kind: 'text', selector: '[data-sw-id="card-structure"] .card__body', text: '压力对齐 E：结构卡片正文并发写入。' },
  { id: 'vp-s6', kind: 'text', selector: '[data-sw-id="card-ops"] .card__body', text: '压力对齐 F：运维卡片正文并发写入。' },
  { id: 'vp-s7', kind: 'style', selector: '#swatch', changes: [{ prop: 'opacity', before: '1', after: '0.72' }] },
  { id: 'vp-s8', kind: 'style', selector: '#swatch', changes: [{ prop: 'background-color', before: '#7dd3fc', after: '#f0abfc' }] },
];

const failures = [];
function check(name, condition, detail = '') {
  const ok = Boolean(condition);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` · ${detail}` : ''}`);
  if (!ok) failures.push(name);
}

function resolveBrowser() {
  if (process.env.SWARM_BROWSER) {
    if (!existsSync(process.env.SWARM_BROWSER)) {
      throw new Error(`SWARM_BROWSER points at a missing file: ${process.env.SWARM_BROWSER}`);
    }
    return process.env.SWARM_BROWSER;
  }
  const defaults = {
    win32: [
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    ],
    darwin: ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
    linux: ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable'],
  };
  const candidates = defaults[platform()] || [];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`No Microsoft Edge found for ${platform()}. Tried:\n${candidates.join('\n')}`);
}

async function apply(ops) {
  const response = await fetch(`${API}/apply`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ops }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`apply failed: ${response.status} ${text}`);
  return JSON.parse(text);
}

const queueLength = (page) => page.evaluate(() => window.__cursorSwarm.getState().queue.length);

async function waitForQueue(page, expected) {
  await page.waitForFunction((n) => window.__cursorSwarm.getState().queue.length >= n, expected, {
    timeout: 30_000,
  });
}

async function waitForRunning(page, selector) {
  await page.waitForFunction(
    (target) =>
      window.__cursorSwarm
        .getState()
        .queue.some((task) => task.status === 'running' && task.selector === target),
    selector,
    { timeout: 25_000 },
  );
}

async function waitForIdle(page) {
  await page.waitForFunction(
    () =>
      window.__cursorSwarm
        .getState()
        .queue.every((task) => task.status === 'done' || task.status === 'failed'),
    null,
    { timeout: 60_000 },
  );
}

async function boot(page) {
  await page.goto(`${BASE}/?lang=zh`, { waitUntil: 'networkidle', timeout: 25_000 });
  await page.waitForFunction(() => window.__cursorSwarm?.getState().connected === true, null, {
    timeout: 15_000,
  });
  await page.waitForFunction(() => document.documentElement.dataset.demoReady === 'true', null, {
    timeout: 15_000,
  });
  await page.waitForFunction(() => Boolean(document.querySelector('.cs-ruler-top')), null, {
    timeout: 10_000,
  });
  // The demo intro cover (2.4s auto, or a click / D) would hide the whole page
  // behind its scrim; skip it before any token sample or screenshot.
  const introOn = await page.evaluate(() => {
    const el = document.querySelector('.cs-demo-intro');
    return Boolean(el && el.classList.contains('is-on'));
  });
  if (introOn) await page.keyboard.press('KeyD');
  await page.waitForFunction(
    () => {
      const el = document.querySelector('.cs-demo-intro');
      return !el || !el.classList.contains('is-on');
    },
    null,
    { timeout: 8_000 },
  );
  await page.waitForTimeout(600);
  await waitForIdle(page);
  // HUD entrance (.45s) + cursor settle.
  await page.waitForTimeout(1_200);
}

/** One idle-state token sample: cursor / label / HUD. */
function idleTokens(page) {
  return page.evaluate(() => {
    const css = (el) => (el ? getComputedStyle(el) : null);
    const rect = (el) => (el ? el.getBoundingClientRect() : null);
    const cursor = document.querySelector('.cs-cursor');
    const label = cursor?.querySelector('.cs-cursor-label');
    const svg = cursor?.querySelector('.cs-cursor-svg');
    const arrow = svg?.querySelector('path');
    const hud = document.querySelector('.cs-hud');
    const bar = document.querySelector('.cs-hud-bar');
    const btn = document.querySelector('.cs-hud-btn');
    const volume = document.querySelector('.cs-hud-volume');
    const hudRect = rect(hud);
    return {
      cursorCount: document.querySelectorAll('.cs-cursor').length,
      svg: svg ? { w: css(svg).width, h: css(svg).height, viewBox: svg.getAttribute('viewBox') } : null,
      arrowStroke: arrow ? arrow.getAttribute('stroke-width') : '',
      arrowPath: arrow ? arrow.getAttribute('d') : '',
      label: label
        ? {
            radius: css(label).borderTopLeftRadius,
            font: css(label).fontSize,
            lineHeight: css(label).lineHeight,
            padding: css(label).padding,
            color: css(label).color,
          }
        : null,
      hud: hud
        ? {
            radius: css(hud).borderRadius,
            blur: css(hud).backdropFilter,
            bottomGap: Math.round(innerHeight - hudRect.bottom),
            gap: css(hud).gap,
            padding: css(hud).padding,
          }
        : null,
      dots: css(document.querySelector('.cs-hud-dots'))?.paddingLeft ?? '',
      bar: bar
        ? {
            w: Math.round(rect(bar).width),
            h: Math.round(rect(bar).height),
            radius: css(bar).borderTopLeftRadius,
          }
        : null,
      btn: btn ? { padding: css(btn).padding, radius: css(btn).borderTopLeftRadius } : null,
      volume: volume ? { w: Math.round(rect(volume).width) } : null,
    };
  });
}

/** One typing-state token sample: guides / info card / ruler. */
function typingTokens(page) {
  return page.evaluate(() => {
    const css = (el) => (el ? getComputedStyle(el) : null);
    const red = document.querySelector('.cs-guide[data-axis="v"]');
    const card = document.querySelector('.cs-info-card');
    const top = document.querySelector('.cs-ruler-top');
    const rtext = document.querySelector('.cs-ruler-top .cs-rtext');
    const range = document.querySelector('.cs-ruler-range[data-axis="top"]');
    return {
      guide: red
        ? {
            stroke: (red.getAttribute('stroke') || '').toUpperCase(),
            width: red.getAttribute('stroke-width'),
            filter: red.style.filter,
            opacity: red.getAttribute('opacity'),
          }
        : null,
      card: card
        ? {
            radius: css(card).borderTopLeftRadius,
            blur: css(card).backdropFilter,
            background: css(card).backgroundColor,
            color: css(card).color,
            font: css(card).fontSize,
          }
        : null,
      ruler: top
        ? {
            height: Math.round(top.getBoundingClientRect().height),
            border: css(top).borderBottomWidth,
            borderColor: css(top).borderBottomColor,
          }
        : null,
      rtext: rtext ? { font: css(rtext).fontSize, fill: css(rtext).fill } : null,
      range: range
        ? { fill: css(range).fill, opacity: range.getAttribute('opacity'), width: Number(range.getAttribute('width')) }
        : null,
    };
  });
}

/** Compose a two-column sheet and screenshot it. */
async function compose(browser, left, right, captionLeft, captionRight, outPath, htmlPath) {
  const { writeFileSync } = await import('node:fs');
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;background:#0a0f18}
.sheet{display:flex;gap:8px;padding:0}
figure{margin:0;flex:0 0 auto}
figcaption{padding:7px 10px;color:#9fb2cc;font:500 12px/16px "Segoe UI","Microsoft YaHei",sans-serif;
  letter-spacing:.04em;background:#0d1524;border-bottom:1px solid #1d2941}
img{display:block;width:720px;height:450px;object-fit:cover}
</style></head><body><div class="sheet">
<figure><figcaption>${captionLeft}</figcaption><img src="${left}"></figure>
<figure><figcaption>${captionRight}</figcaption><img src="${right}"></figure>
</div></body></html>`;
  writeFileSync(htmlPath, html, 'utf8');
  const page = await browser.newPage({ viewport: { width: 1448, height: 480 } });
  await page.goto(`file:///${resolve(htmlPath).replace(/\\/g, '/')}`, { waitUntil: 'load' });
  await page.waitForTimeout(300);
  await page.screenshot({ path: outPath });
  await page.close();
  unlinkSync(htmlPath);
}

await mkdir(ARTIFACTS, { recursive: true });
const HAS_REFS = Object.values(REFS).every((file) => existsSync(`${REF_SHOTS}/${file}`));
if (HAS_REFS) {
  for (const [state, file] of Object.entries(REFS)) {
    copyFileSync(`${REF_SHOTS}/${file}`, `${ARTIFACTS}/07-parity-ref-${state}.png`);
  }
} else {
  console.log(
    `· side-by-side sheets skipped: reference shots not found in ${REF_SHOTS} ` +
      '(point SWARM_REF_SHOTS at a folder containing them to enable this section)',
  );
}

let browserPath;
try {
  browserPath = resolveBrowser();
} catch (error) {
  console.error(`VISUAL PARITY E2E ENVIRONMENT ERROR · ${error.message}`);
  process.exit(1);
}

try {
  const health = await fetch(`${API}/health`);
  if (!health.ok) throw new Error(`health returned ${health.status}`);
} catch (error) {
  console.error(
    `VISUAL PARITY E2E ENVIRONMENT ERROR · local service ${API} is not reachable (${error.message}). ` +
      'Start it with `npm run dev` first.',
  );
  process.exit(1);
}

const browser = await chromium.launch({ executablePath: browserPath, headless: true });
const page = await browser.newPage({ viewport: VIEW });
const pageErrors = [];
page.on('pageerror', (error) => pageErrors.push(error.message));

try {
  /* ------------------------------------------------------------------ */
  /* 1 · idle: screenshot + cursor / label / HUD tokens                   */
  /* ------------------------------------------------------------------ */
  await boot(page);
  await page.screenshot({ path: `${ARTIFACTS}/07-parity-impl-idle.png` });

  const idle = await idleTokens(page);
  check('1: the page shows the 8-cursor flock', idle.cursorCount >= 8, `${idle.cursorCount} cursors`);
  check(
    '1: cursor is a 28 × 28 svg at viewBox 0 0 28 28',
    idle.svg && idle.svg.w === '28px' && idle.svg.h === '28px' && idle.svg.viewBox === '0 0 28 28',
    idle.svg && `${idle.svg.w} × ${idle.svg.h} · ${idle.svg.viewBox}`,
  );
  check(
    '1: arrow keeps the reference path + 1.5px white stroke',
    idle.arrowStroke === '1.5' && idle.arrowPath.startsWith('M4.6 3.9'),
    `${idle.arrowStroke}px · ${idle.arrowPath.slice(0, 24)}…`,
  );
  check(
    '1: label is white 11px / 16px, 2px radius, 1px 4px 2px padding',
    idle.label &&
      idle.label.color === 'rgb(255, 255, 255)' &&
      idle.label.font === '11px' &&
      idle.label.lineHeight === '16px' &&
      idle.label.radius === '2px' &&
      idle.label.padding === '1px 4px 2px',
    idle.label && `${idle.label.color} · ${idle.label.font}/${idle.label.lineHeight} · r${idle.label.radius} · ${idle.label.padding}`,
  );
  check(
    '1: HUD is rounded 12px, blur 12px, 20px from the bottom, 10px gap',
    idle.hud &&
      idle.hud.radius === '12px' &&
      idle.hud.blur === 'blur(12px)' &&
      idle.hud.bottomGap === 20 &&
      idle.hud.gap === '10px',
    idle.hud && `${idle.hud.radius} · ${idle.hud.blur} · bottom ${idle.hud.bottomGap}px · gap ${idle.hud.gap}`,
  );
  check(
    '1: HUD progress track is 64 × 3 at 2px radius',
    idle.bar && idle.bar.w === 64 && idle.bar.h === 3 && idle.bar.radius === '2px',
    idle.bar && `${idle.bar.w} × ${idle.bar.h} · r${idle.bar.radius}`,
  );
  check(
    '1: HUD buttons are 7/10 padding at 8px radius, dots start 5px in',
    idle.btn &&
      idle.btn.padding === '7px 10px' &&
      idle.btn.radius === '8px' &&
      idle.dots === '5px',
    idle.btn && `${idle.btn.padding} · r${idle.btn.radius} · dots ${idle.dots}`,
  );
  check(
    '1: the volume slider is a 56px range next to the sound button',
    idle.volume && idle.volume.w === 56,
    idle.volume && `${idle.volume.w}px`,
  );

  /* ------------------------------------------------------------------ */
  /* 2 · typing: screenshot + guides / card / ruler tokens                */
  /* ------------------------------------------------------------------ */
  await apply([{ id: 'vp-typing', kind: 'text', selector: '#hero-title', text: HERO_TEXT }]);
  await waitForRunning(page, '#hero-title');
  await page.waitForFunction(() => Boolean(document.querySelector('.cs-selection-box')), null, {
    timeout: 15_000,
  });
  // Past the 180ms red slide, still mid-typing.
  await page.waitForTimeout(360);
  const stillTyping = await page.evaluate(
    () => window.__cursorSwarm.getState().queue.some((task) => task.status === 'running'),
  );
  await page.screenshot({ path: `${ARTIFACTS}/07-parity-impl-typing.png` });

  const typing = await typingTokens(page);
  check('2: a text task is still running while the shot is taken', stillTyping === true);
  check(
    '2: red guide is 1px #F24822 with a 6px glow at full opacity',
    typing.guide &&
      typing.guide.stroke === '#F24822' &&
      typing.guide.width === '1' &&
      /0px 0px 6px/.test(typing.guide.filter) &&
      Number(typing.guide.opacity) === 1,
    typing.guide && `${typing.guide.stroke} ${typing.guide.width}px · ${typing.guide.filter} · op ${typing.guide.opacity}`,
  );
  check(
    '2: selection card is dark glass rgba(30,30,30,.94) / blur 12px / radius 8px, white 11px',
    typing.card &&
      typing.card.background === 'rgba(30, 30, 30, 0.94)' &&
      typing.card.blur === 'blur(12px)' &&
      typing.card.radius === '8px' &&
      typing.card.color === 'rgb(255, 255, 255)' &&
      typing.card.font === '11px',
    typing.card && `${typing.card.background} · ${typing.card.blur} · r${typing.card.radius} · ${typing.card.color}/${typing.card.font}`,
  );
  check(
    '2: the 20px ruler draws 9px #8c8c8c numbers',
    typing.ruler &&
      typing.ruler.height === 20 &&
      typing.ruler.border === '1px' &&
      typing.rtext &&
      typing.rtext.font === '9px' &&
      typing.rtext.fill === 'rgb(140, 140, 140)',
    typing.ruler && `${typing.ruler.height}px · ${typing.rtext?.font} ${typing.rtext?.fill}`,
  );
  check(
    '2: the blue ruler range is #0d99ff at .35',
    typing.range && /rgb\(13, 153, 255\)/.test(typing.range.fill) && typing.range.opacity === '0.35',
    typing.range && `${typing.range.fill} @ ${typing.range.opacity}`,
  );
  await waitForIdle(page);

  /* ------------------------------------------------------------------ */
  /* 3 · stress: fresh page, eight concurrent ops, screenshot             */
  /* ------------------------------------------------------------------ */
  await boot(page);
  const before = await queueLength(page);
  await apply(STRESS_OPS);
  await waitForQueue(page, before + STRESS_OPS.length);
  await page.waitForFunction(
    () => window.__cursorSwarm.getState().queue.filter((task) => task.status === 'running').length >= 4,
    null,
    { timeout: 20_000 },
  );
  const busy = await page.evaluate(
    () => window.__cursorSwarm.getState().queue.filter((task) => task.status === 'running').length,
  );
  await page.waitForTimeout(220);
  await page.screenshot({ path: `${ARTIFACTS}/07-parity-impl-stress.png` });
  check('3: at least four tasks run at once in the stress shot', busy >= 4, `${busy} running`);
  await waitForIdle(page);

  /* ------------------------------------------------------------------ */
  /* 4 · side-by-side sheets                                              */
  /* ------------------------------------------------------------------ */
  const pairs = [
    ['idle', '空闲 · 8 光标 + HUD', `参考 · ${REFS.idle}`],
    ['typing', '逐字写入 · 参考线 / 选区卡', `参考 · ${REFS.typing}`],
    ['stress', '压力 · 8 并发任务', `参考 · ${REFS.stress}`],
  ];
  if (HAS_REFS) {
    for (const [state, leftCaption, rightCaption] of pairs) {
      await compose(
        browser,
        `07-parity-impl-${state}.png`,
        `07-parity-ref-${state}.png`,
        leftCaption,
        rightCaption,
        `${ARTIFACTS}/07-parity-${state}.png`,
        `${ARTIFACTS}/_sheet-${state}.html`,
      );
      check(`4: the ${state} sheet was written`, existsSync(`${ARTIFACTS}/07-parity-${state}.png`));
    }
  } else {
    console.log('· section 4 skipped (no reference shots) — token assertions above still apply');
  }

  /* ------------------------------------------------------------------ */
  /* Console health                                                      */
  /* ------------------------------------------------------------------ */
  const realPageErrors = pageErrors.filter((message) => !message.includes('favicon'));
  check('no page errors', realPageErrors.length === 0, realPageErrors.join(' | '));
} finally {
  await browser.close();
}

console.log('');
if (failures.length) {
  console.error(`VISUAL PARITY E2E FAILED · ${failures.length} check(s): ${failures.join(', ')}`);
  process.exit(1);
}
console.log('VISUAL PARITY E2E PASSED · visual tokens match the reference set');
