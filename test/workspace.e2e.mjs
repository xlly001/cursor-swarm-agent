import { existsSync } from 'node:fs';
import { platform } from 'node:os';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const URL = 'http://127.0.0.1:5173/?lang=zh';
const API = 'http://127.0.0.1:4571';
const MEDIA_ID = 'ws-media';
const MEDIA_SELECTOR = `[data-sw-id="${MEDIA_ID}"]`;

const SHAPES = ['arrow', 'dup', 'pen', 'cross', 'ibeam', 'ew', 'ns'];

const failures = [];
function check(name, condition, detail = '') {
  const ok = Boolean(condition);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` · ${detail}` : ''}`);
  if (!ok) failures.push(name);
}

/**
 * SWARM_BROWSER wins when set. Otherwise the platform default from the project
 * README; a missing browser is a hard error, never a silent skip.
 */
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
  throw new Error(
    `No Microsoft Edge found for ${platform()}. Tried:\n${candidates.join('\n')}\n` +
      'Install Edge or set SWARM_BROWSER to the browser executable path.',
  );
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

async function queueLength(page) {
  return page.evaluate(() => window.__cursorSwarm.getState().queue.length);
}

async function waitForQueue(page, expected) {
  await page.waitForFunction(
    (n) => window.__cursorSwarm.getState().queue.length >= n,
    expected,
    { timeout: 30_000 },
  );
}

async function waitForIdle(page) {
  await page.waitForFunction(
    () => window.__cursorSwarm.getState().queue.every((task) => task.status === 'done' || task.status === 'failed'),
    null,
    { timeout: 40_000 },
  );
}

async function boot(page) {
  await page.goto(URL, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__cursorSwarm?.getState().connected === true, null, {
    timeout: 15_000,
  });
  await page.waitForFunction(() => document.documentElement.dataset.demoReady === 'true', null, {
    timeout: 15_000,
  });
  // The work surface paints on the first animation frame.
  await page.waitForFunction(() => Boolean(document.querySelector('.cs-ruler-top')), null, {
    timeout: 10_000,
  });
}

await mkdir('test/artifacts', { recursive: true });

let browserPath;
try {
  browserPath = resolveBrowser();
} catch (error) {
  console.error(`WORKSPACE E2E ENVIRONMENT ERROR · ${error.message}`);
  process.exit(1);
}

try {
  const health = await fetch(`${API}/health`);
  if (!health.ok) throw new Error(`health returned ${health.status}`);
} catch (error) {
  console.error(
    `WORKSPACE E2E ENVIRONMENT ERROR · local service ${API} is not reachable (${error.message}). ` +
      'Start it with `npm run dev` first.',
  );
  process.exit(1);
}

const browser = await chromium.launch({ executablePath: browserPath, headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const pageErrors = [];
const consoleErrors = [];
page.on('pageerror', (error) => pageErrors.push(error.message));
page.on('console', (message) => {
  if (message.type() === 'error') consoleErrors.push(message.text());
});

try {
  await boot(page);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(200);

  /* ------------------------------------------------------------------ */
  /* 1 · Rulers exist, tick, and follow the scroll                       */
  /* ------------------------------------------------------------------ */
  const rulerInfo = await page.evaluate(() => ({
    top: document.querySelectorAll('.cs-ruler-top').length,
    left: document.querySelectorAll('.cs-ruler-left').length,
    corner: document.querySelectorAll('.cs-ruler-corner').length,
    topTicks: document.querySelectorAll('.cs-ruler-top svg line').length,
    topTexts: [...document.querySelectorAll('.cs-ruler-top svg text')].map((node) => node.textContent),
    topLabel200X: Number(
      [...document.querySelectorAll('.cs-ruler-top svg text')].find((node) => node.textContent === '200')
        ?.getAttribute('x') || -1,
    ),
    scrollHeight: document.documentElement.scrollHeight,
    innerHeight: window.innerHeight,
  }));
  check('top ruler exists', rulerInfo.top === 1, `${rulerInfo.top}`);
  check('left ruler exists', rulerInfo.left === 1, `${rulerInfo.left}`);
  check('corner block exists', rulerInfo.corner === 1, `${rulerInfo.corner}`);
  check('top ruler draws at least 10 ticks', rulerInfo.topTicks >= 10, `${rulerInfo.topTicks} ticks`);
  check('top ruler labels the origin "0"', rulerInfo.topTexts.includes('0'), rulerInfo.topTexts.slice(0, 6).join(','));
  check(
    'top ruler numbers are document X coordinates',
    rulerInfo.topLabel200X >= 200 && rulerInfo.topLabel200X <= 206,
    `label "200" at x ${rulerInfo.topLabel200X}`,
  );
  check(
    'the page is tall enough to scroll',
    rulerInfo.scrollHeight > rulerInfo.innerHeight + 200,
    `${rulerInfo.scrollHeight} vs ${rulerInfo.innerHeight}`,
  );

  await page.evaluate(() => window.scrollTo(0, 200));
  // The left ruler relabels in its own render pass after the scroll event, so
  // poll for the new origin instead of trusting a fixed 250ms sleep: that was
  // enough on an idle machine and not enough under load, which made the check
  // below fail about one run in two and pass on retry.
  await page
    .waitForFunction(
      () => document.querySelector('.cs-ruler-left svg text')?.textContent === '200',
      null,
      { timeout: 3000 },
    )
    .catch(() => {
      /* fall through: the assertion below reports the labels it actually saw */
    });

  const scrolled = await page.evaluate(() => ({
    scrollY: window.scrollY,
    topTexts: [...document.querySelectorAll('.cs-ruler-top svg text')].map((node) => node.textContent),
    leftTexts: [...document.querySelectorAll('.cs-ruler-left svg text')].map((node) => node.textContent),
  }));
  check('page scrolled to 200', Math.abs(scrolled.scrollY - 200) <= 2, `scrollY ${scrolled.scrollY}`);
  check(
    'top ruler covers document x = 200 after scrolling',
    scrolled.topTexts.includes('200'),
    scrolled.topTexts.slice(0, 6).join(','),
  );
  check(
    'left ruler numbers follow the vertical scroll (first label is 200)',
    scrolled.leftTexts[0] === '200',
    scrolled.leftTexts.slice(0, 6).join(','),
  );

  /* ------------------------------------------------------------------ */
  /* 2 · Selection box, handles, badge, leaders, guide                   */
  /* ------------------------------------------------------------------ */
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(200);

  const LONG_TEXT = '工作面视觉层已接入：标尺、选中框、控制柄、尺寸徽章、参考线与媒体占位。';
  const before = await queueLength(page);
  await apply([{ kind: 'text', selector: '#hero-title', text: LONG_TEXT }]);
  await waitForQueue(page, before + 1);

  await page.waitForFunction(
    () =>
      window.__cursorSwarm
        .getState()
        .queue.some((task) => task.status === 'running' && task.selector === '#hero-title'),
    null,
    { timeout: 25_000 },
  );
  await page.waitForFunction(() => Boolean(document.querySelector('.cs-selection-box')), null, {
    timeout: 10_000,
  });

  const frames = await page.evaluate(async () => {
    const sample = () => {
      const target = document.querySelector('#hero-title');
      const box = document.querySelector('.cs-selection-box');
      const handles = document.querySelectorAll('.cs-handle');
      const badge = document.querySelector('.cs-size-badge');
      const leaders = Array.from(document.querySelectorAll('.cs-leader'));
      const guides = Array.from(document.querySelectorAll('.cs-guide'));
      const trect = target ? target.getBoundingClientRect() : null;
      const brect = box ? box.getBoundingClientRect() : null;
      return {
        scrollY: window.scrollY,
        selection: Boolean(document.querySelector('.cs-selection') && box),
        handles: handles.length,
        badge: badge ? (badge.textContent || '') : '',
        leaders: leaders.length,
        dashedCyan: leaders.filter(
          (line) =>
            line.getAttribute('stroke-dasharray') === '2 2' &&
            (line.getAttribute('stroke') || '').toUpperCase() === '#0D99FF',
        ).length,
        guides: guides.length,
        redGuides: guides.filter((line) => (line.getAttribute('stroke') || '').toUpperCase() === '#F24822').length,
        dx: trect && brect ? Math.abs(brect.left - trect.left) : 9999,
        dy: trect && brect ? Math.abs(brect.top - trect.top) : 9999,
        dw: trect && brect ? Math.abs(brect.width - trect.width) : 9999,
        dh: trect && brect ? Math.abs(brect.height - trect.height) : 9999,
      };
    };
    const out = [];
    for (let i = 0; i < 3; i++) {
      await new Promise((resolve) => requestAnimationFrame(() => resolve()));
      out.push(sample());
      if (i === 0) {
        // A real scroll between samples: the next frame must re-measure the
        // target rect instead of reusing the one cached at selection start.
        window.scrollBy(0, 130);
      }
    }
    return out;
  });

  frames.forEach((frame, index) => {
    const tag = `frame ${index + 1}`;
    check(`2: ${tag} has a selection box`, frame.selection);
    check(`2: ${tag} has exactly 8 handles`, frame.handles === 8, `${frame.handles}`);
    check(
      `2: ${tag} size badge matches "W × H"`,
      /^\d+ × \d+$/.test(frame.badge),
      JSON.stringify(frame.badge),
    );
    check(`2: ${tag} has ≥2 cyan dashed leaders`, frame.dashedCyan >= 2, `${frame.dashedCyan}`);
    check(`2: ${tag} has ≥1 red guide`, frame.redGuides >= 1, `${frame.redGuides}`);
    check(
      `2: ${tag} selection tracks the target rect`,
      frame.dx <= 3 && frame.dy <= 3 && frame.dw <= 3 && frame.dh <= 3,
      `scrollY ${frame.scrollY} · dx ${frame.dx.toFixed(1)} dy ${frame.dy.toFixed(1)} dw ${frame.dw.toFixed(1)} dh ${frame.dh.toFixed(1)}`,
    );
  });
  check(
    '2: the sampled frames actually scrolled the page',
    frames[2].scrollY - frames[0].scrollY >= 120,
    `scrollY ${frames[0].scrollY} → ${frames[2].scrollY}`,
  );

  await waitForIdle(page);
  await page.waitForTimeout(450);
  check('2: target text finished', (await page.textContent('#hero-title')) === LONG_TEXT);
  const ghosts = await page.evaluate(() => ({
    selections: document.querySelectorAll('.cs-selection').length,
    handles: document.querySelectorAll('.cs-handle').length,
    badges: document.querySelectorAll('.cs-size-badge').length,
    guides: document.querySelectorAll('.cs-guide').length,
  }));
  check(
    '2: selection / handles / badge / guide all disappear after the task settles',
    ghosts.selections === 0 && ghosts.handles === 0 && ghosts.badges === 0 && ghosts.guides === 0,
    JSON.stringify(ghosts),
  );

  /* ------------------------------------------------------------------ */
  /* 3 · Media placeholder sweeps in for a created <img>                 */
  /* ------------------------------------------------------------------ */
  await page.evaluate(() => {
    window.__mediaProbe = { frames: 0, iconFrames: 0 };
    const started = performance.now();
    const tick = () => {
      const ph = document.querySelector('.cs-media-placeholder');
      if (ph) {
        window.__mediaProbe.frames++;
        if (ph.querySelector('svg')) window.__mediaProbe.iconFrames++;
      }
      if (performance.now() - started < 12_000) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });

  const mediaQueue = await queueLength(page);
  await apply([
    {
      kind: 'create',
      parentSelector: '#grid',
      index: 0,
      selector: MEDIA_SELECTOR,
      html: `<article class="card" data-sw-id="${MEDIA_ID}" style="--accent:#7dd3fc">
  <span class="card__index">07</span>
  <div class="card__mark" aria-hidden="true"></div>
  <h3 class="card__title">媒体占位</h3>
  <p class="card__body">插入时先出现灰色占位与图片图标，再扫入。</p>
  <img alt="" width="120" height="72" style="display:block;width:100%;height:72px;object-fit:cover;border-radius:8px"
    src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='120' height='72'%3E%3Crect width='120' height='72' fill='%23cbd5e1'/%3E%3C/svg%3E" />
</article>`,
    },
  ]);
  await waitForQueue(page, mediaQueue + 1);
  await page.waitForFunction(
    (selector) => Boolean(document.querySelector(selector)),
    MEDIA_SELECTOR,
    { timeout: 20_000 },
  );
  await waitForIdle(page);
  await page.waitForTimeout(300);

  const mediaProbe = await page.evaluate(() => window.__mediaProbe);
  const placeholderLeft = await page.evaluate(
    () => document.querySelectorAll('.cs-media-placeholder').length,
  );
  check(
    '3: media placeholder appears while the image node is created',
    mediaProbe.frames > 0,
    `${mediaProbe.frames} frames`,
  );
  check(
    '3: media placeholder contains the image icon',
    mediaProbe.iconFrames > 0,
    `${mediaProbe.iconFrames} frames`,
  );
  check('3: media placeholder disappears after creation', placeholderLeft === 0, `${placeholderLeft} left`);
  check(
    '3: the created card really contains an <img>',
    await page.evaluate((selector) => Boolean(document.querySelector(`${selector} img`)), MEDIA_SELECTOR),
  );

  /* ------------------------------------------------------------------ */
  /* 4 · Seven cursor shapes render                                      */
  /* ------------------------------------------------------------------ */
  await page.evaluate(() => {
    window.__shapeIndex = 0;
    window.__shapeCycle = window.__cursorSwarm.cycleShapes();
  });
  check(
    '4: cycleShapes() advances every cursor',
    Array.isArray(await page.evaluate(() => window.__shapeCycle)) &&
      (await page.evaluate(() => window.__shapeCycle.length)) >= 8,
  );

  const shapeResults = [];
  for (const shape of SHAPES) {
    const result = await page.evaluate((next) => {
      window.__cursorSwarm.setShape('cursor-1', next);
      const el = document.querySelector('[data-cursor-id="cursor-1"]');
      const svg = el.querySelector('.cs-cursor-svg');
      let box = null;
      try {
        const raw = svg.getBBox();
        box = { w: raw.width, h: raw.height };
      } catch {
        box = null;
      }
      return {
        dataShape: el.dataset.shape,
        stateShape: window.__cursorSwarm.getState().cursors.find((cursor) => cursor.id === 'cursor-1').shape,
        markup: svg.innerHTML,
        box,
        primitives: svg.querySelectorAll('path, rect, circle, line').length,
      };
    }, shape);
    shapeResults.push({ shape, ...result });
  }

  shapeResults.forEach((entry) => {
    check(
      `4: ${entry.shape} updates data-shape`,
      entry.dataShape === entry.shape && entry.stateShape === entry.shape,
      `${entry.dataShape} / ${entry.stateShape}`,
    );
    check(
      `4: ${entry.shape} renders svg geometry`,
      entry.markup.length > 0 &&
        entry.primitives > 0 &&
        Boolean(entry.box) &&
        entry.box.w > 0 &&
        entry.box.h > 0,
      `primitives ${entry.primitives} · bbox ${entry.box ? `${entry.box.w.toFixed(1)}×${entry.box.h.toFixed(1)}` : 'none'}`,
    );
  });

  const distinctShapes = new Set(shapeResults.map((entry) => entry.markup));
  check('4: all seven shapes draw different svg content', distinctShapes.size === SHAPES.length, `${distinctShapes.size}`);

  /* ------------------------------------------------------------------ */
  /* 5 · Cursor labels are white                                         */
  /* ------------------------------------------------------------------ */
  const labelColor = await page.evaluate(() => {
    const label = document.querySelector('[data-cursor-id="cursor-1"] .cs-cursor-label');
    return label ? getComputedStyle(label).color : 'missing';
  });
  check('5: cursor label text is white', labelColor === 'rgb(255, 255, 255)', labelColor);

  /* ------------------------------------------------------------------ */
  /* Evidence screenshot                                                 */
  /* ------------------------------------------------------------------ */
  await page.evaluate(() => window.__cursorSwarm.setShape('cursor-1', 'arrow'));
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(120);
  const shotQueue = await queueLength(page);
  await apply([{ kind: 'text', selector: '#hero-lede', text: '工作面视觉层：标尺、选中框、控制柄与参考线。' }]);
  await waitForQueue(page, shotQueue + 1);
  await page.waitForFunction(() => Boolean(document.querySelector('.cs-selection-box')), null, {
    timeout: 15_000,
  });
  await page.waitForTimeout(260);
  await page.screenshot({ path: 'test/artifacts/06-workspace.png' });
  await waitForIdle(page);

  /* ------------------------------------------------------------------ */
  /* Console health                                                      */
  /* ------------------------------------------------------------------ */
  const realPageErrors = pageErrors.filter((message) => !message.includes('favicon'));
  const realConsoleErrors = consoleErrors.filter(
    (message) => !message.includes('favicon') && !message.includes('404'),
  );
  const failedTasks = await page.evaluate(() =>
    window.__cursorSwarm
      .getState()
      .queue.filter((task) => task.status === 'failed')
      .map((task) => `${task.kind}:${task.selector}`),
  );
  check('no task failed during the run', failedTasks.length === 0, failedTasks.join(', '));
  check('no page errors', realPageErrors.length === 0, realPageErrors.join(' | '));
  check('no console errors', realConsoleErrors.length === 0, realConsoleErrors.join(' | '));
} finally {
  await browser.close();
}

console.log('');
if (failures.length) {
  console.error(`WORKSPACE E2E FAILED · ${failures.length} check(s): ${failures.join(', ')}`);
  process.exit(1);
}
console.log('WORKSPACE E2E PASSED · all acceptance checks');
