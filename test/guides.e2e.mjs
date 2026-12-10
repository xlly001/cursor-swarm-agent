import { existsSync } from 'node:fs';
import { platform } from 'node:os';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const URL = 'http://127.0.0.1:5173/?lang=zh';
const API = 'http://127.0.0.1:4571';

const HERO_TEXT = '红色参考线会从上一个目标缓动到当前位置，到位时闪一下；任务结束后 250ms 再淡出，青色虚线会吸附到 10px 网格。';
const PANEL_TEXT = '选区信息卡会实时跟随目标矩形：X、Y、W、H 每一帧都重新读取 getBoundingClientRect，不做任何缓存，也不写死任何数值。';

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
    () =>
      window.__cursorSwarm
        .getState()
        .queue.every((task) => task.status === 'done' || task.status === 'failed'),
    null,
    { timeout: 40_000 },
  );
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

async function boot(page) {
  await page.goto(URL, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__cursorSwarm?.getState().connected === true, null, {
    timeout: 15_000,
  });
  await page.waitForFunction(() => document.documentElement.dataset.demoReady === 'true', null, {
    timeout: 15_000,
  });
  await page.waitForFunction(() => Boolean(document.querySelector('.cs-ruler-top')), null, {
    timeout: 10_000,
  });
}

await mkdir('test/artifacts', { recursive: true });

let browserPath;
try {
  browserPath = resolveBrowser();
} catch (error) {
  console.error(`GUIDES E2E ENVIRONMENT ERROR · ${error.message}`);
  process.exit(1);
}

try {
  const health = await fetch(`${API}/health`);
  if (!health.ok) throw new Error(`health returned ${health.status}`);
} catch (error) {
  console.error(
    `GUIDES E2E ENVIRONMENT ERROR · local service ${API} is not reachable (${error.message}). ` +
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
  /* 1 · Red guides follow #hero-title, cyan leaders are dashed          */
  /* ------------------------------------------------------------------ */
  const before = await queueLength(page);
  await apply([{ kind: 'text', selector: '#hero-title', text: HERO_TEXT }]);
  await waitForQueue(page, before + 1);
  await waitForRunning(page, '#hero-title');
  await page.waitForFunction(() => Boolean(document.querySelector('.cs-selection-box')), null, {
    timeout: 15_000,
  });
  // Longer than the 180ms red slide, so the read below is the landed state.
  await page.waitForTimeout(320);

  const hero = await page.evaluate(() => {
    const rect = document.querySelector('#hero-title').getBoundingClientRect();
    const redV = document.querySelector('.cs-guide[data-axis="v"]');
    const redH = document.querySelector('.cs-guide[data-axis="h"]');
    const leaders = Array.from(document.querySelectorAll('.cs-leader'));
    const card = document.querySelector('.cs-info-card');
    const top = document.querySelector('.cs-ruler-range[data-axis="top"]');
    const left = document.querySelector('.cs-ruler-range[data-axis="left"]');
    const values = {};
    for (const key of ['x', 'y', 'w', 'h']) {
      values[key] = document.querySelector(`.cs-info-card [data-info="${key}"]`)?.textContent ?? '';
    }
    const running = window.__cursorSwarm
      .getState()
      .queue.filter((task) => task.status === 'running' && task.selector === '#hero-title');
    return {
      rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
      liveText: document.querySelector('#hero-title').textContent,
      running: running.length,
      redV: redV ? Number(redV.getAttribute('x1')) : null,
      redH: redH ? Number(redH.getAttribute('y1')) : null,
      redStroke: redV ? (redV.getAttribute('stroke') || '').toUpperCase() : '',
      redWidth: redV ? redV.getAttribute('stroke-width') : '',
      redFilter: redV ? redV.style.filter : '',
      redOpacity: redV ? Number(redV.getAttribute('opacity')) : 0,
      cyan: leaders.filter(
        (line) =>
          line.getAttribute('stroke-dasharray') === '2 2' &&
          (line.getAttribute('stroke') || '').toUpperCase() === '#0D99FF',
      ).length,
      card: card
        ? {
            exists: true,
            opacity: getComputedStyle(card).opacity,
            background: getComputedStyle(card).backgroundColor,
            blur: getComputedStyle(card).backdropFilter,
            radius: getComputedStyle(card).borderRadius,
            color: getComputedStyle(card).color,
            fontSize: getComputedStyle(card).fontSize,
            visibleWidth: card.getBoundingClientRect().width,
            title: card.querySelector('.cs-info-title')?.textContent ?? '',
            label: card.querySelector('.cs-info-label')?.textContent ?? '',
            values,
          }
        : { exists: false },
      topRange: top
        ? {
            x: Number(top.getAttribute('x')),
            width: Number(top.getAttribute('width')),
            fill: getComputedStyle(top).fill,
            opacity: top.getAttribute('opacity'),
          }
        : null,
      leftRange: left
        ? { y: Number(left.getAttribute('y')), height: Number(left.getAttribute('height')) }
        : null,
      snapshot: window.__cursorSwarm.getState().workspace,
    };
  });

  check('1: the #hero-title text op is running', hero.running === 1, `${hero.running} running`);
  check(
    '1: the target is still mid-typing (not the final text yet)',
    hero.liveText !== HERO_TEXT,
    `len ${hero.liveText.length} / ${HERO_TEXT.length}`,
  );
  check('1: a vertical red guide exists', hero.redV !== null, `${hero.redV}`);
  check('1: a horizontal red guide exists', hero.redH !== null, `${hero.redH}`);
  check(
    '1: vertical red guide sits on the selection left',
    hero.redV !== null && Math.abs(hero.redV - hero.rect.left) <= 3,
    `guide ${hero.redV} vs left ${hero.rect.left.toFixed(2)}`,
  );
  check(
    '1: horizontal red guide sits on the selection top',
    hero.redH !== null && Math.abs(hero.redH - hero.rect.top) <= 3,
    `guide ${hero.redH} vs top ${hero.rect.top.toFixed(2)}`,
  );
  check(
    '1: red guide is 1px #F24822 with a 6px glow',
    hero.redStroke === '#F24822' && hero.redWidth === '1' && /0px 0px 6px/.test(hero.redFilter),
    `${hero.redStroke} ${hero.redWidth}px · ${hero.redFilter}`,
  );
  check('1: at least two cyan 2 2 leaders', hero.cyan >= 2, `${hero.cyan}`);

  /* ------------------------------------------------------------------ */
  /* 2 · Selection card numbers and i18n                                  */
  /* ------------------------------------------------------------------ */
  check('2: the selection card is visible', hero.card.exists && Number(hero.card.opacity) === 1, JSON.stringify(hero.card.opacity));
  check(
    '2: card is dark glass (rgba(30,30,30,.94) / blur 12 / radius 8)',
    hero.card.background === 'rgba(30, 30, 30, 0.94)' &&
      hero.card.blur === 'blur(12px)' &&
      hero.card.radius === '8px',
    `${hero.card.background} · ${hero.card.blur} · ${hero.card.radius}`,
  );
  check(
    '2: card text is white 11px',
    hero.card.color === 'rgb(255, 255, 255)' && hero.card.fontSize === '11px',
    `${hero.card.color} ${hero.card.fontSize}`,
  );
  check(
    '2: card label is tag#id',
    /^h1#hero-title$/.test(hero.card.label),
    hero.card.label,
  );
  const numbers = ['x', 'y', 'w', 'h'];
  for (const key of numbers) {
    const shown = Number(hero.card.values[key]);
    const real = { x: hero.rect.left, y: hero.rect.top, w: hero.rect.width, h: hero.rect.height }[key];
    check(
      `2: card ${key.toUpperCase()} matches the live rect`,
      Number.isFinite(shown) && Math.abs(shown - real) <= 2,
      `card ${hero.card.values[key]} vs rect ${real.toFixed(2)}`,
    );
  }
  check('2: card title is zh "选区信息"', hero.card.title === '选区信息', hero.card.title);

  await page.evaluate(() => {
    document.documentElement.lang = 'en';
  });
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  const titleEn = await page.evaluate(
    () => document.querySelector('.cs-info-card')?.querySelector('.cs-info-title')?.textContent ?? '',
  );
  check('2: card title switches to en "Selection"', titleEn === 'Selection', titleEn);
  await page.evaluate(() => {
    document.documentElement.lang = 'zh-CN';
  });
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  const titleZh = await page.evaluate(
    () => document.querySelector('.cs-info-card')?.querySelector('.cs-info-title')?.textContent ?? '',
  );
  check('2: card title switches back to zh', titleZh === '选区信息', titleZh);

  /* ------------------------------------------------------------------ */
  /* 3 · Blue ruler range mirrors the selection                          */
  /* ------------------------------------------------------------------ */
  check('3: top ruler range exists', hero.topRange !== null);
  check(
    '3: top ruler range covers selection left → right',
    hero.topRange !== null &&
      Math.abs(hero.topRange.x - hero.rect.left) <= 2 &&
      Math.abs(hero.topRange.width - hero.rect.width) <= 4,
    hero.topRange && `x ${hero.topRange.x} / w ${hero.topRange.width} vs ${hero.rect.left.toFixed(2)} / ${hero.rect.width.toFixed(2)}`,
  );
  check(
    '3: top range is #0d99ff at .35 opacity',
    hero.topRange !== null && /rgb\(13, 153, 255\)/.test(hero.topRange.fill) && hero.topRange.opacity === '0.35',
    hero.topRange && `${hero.topRange.fill} @ ${hero.topRange.opacity}`,
  );
  check(
    '3: left ruler range covers selection top → bottom',
    hero.leftRange !== null &&
      Math.abs(hero.leftRange.y - hero.rect.top) <= 2 &&
      Math.abs(hero.leftRange.height - hero.rect.height) <= 4,
    hero.leftRange && `y ${hero.leftRange.y} / h ${hero.leftRange.height} vs ${hero.rect.top.toFixed(2)} / ${hero.rect.height.toFixed(2)}`,
  );

  /* ------------------------------------------------------------------ */
  /* Evidence screenshot (live selection with guides / card / range)     */
  /* ------------------------------------------------------------------ */
  await page.screenshot({ path: 'test/artifacts/10-guides.png' });

  await waitForIdle(page);

  /* ------------------------------------------------------------------ */
  /* 4 · Switching to #panel-copy eases the guide                        */
  /* ------------------------------------------------------------------ */
  await page.waitForTimeout(500);
  const panelBefore = await queueLength(page);
  await apply([{ kind: 'text', selector: '#panel-copy', text: PANEL_TEXT }]);
  await waitForQueue(page, panelBefore + 1);
  await waitForRunning(page, '#panel-copy');
  const frames = await page.evaluate(async () => {
    const out = [];
    const start = performance.now();
    while (performance.now() - start < 800) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const guide = document.querySelector('.cs-guide[data-axis="v"]:not([data-fading])');
      const rect = document.querySelector('#panel-copy')?.getBoundingClientRect();
      out.push({
        t: Math.round(performance.now() - start),
        x: guide ? Number(guide.getAttribute('x1')) : null,
        target: rect ? rect.left : null,
        top: rect ? rect.top : null,
        info: Boolean(document.querySelector('.cs-info-card')),
      });
    }
    return out;
  });

  const moving = frames.filter((frame) => frame.x !== null);
  const steps = [];
  for (let i = 1; i < moving.length; i++) {
    const dx = moving[i].x - moving[i - 1].x;
    if (Math.abs(dx) > 0.2) steps.push(dx);
  }
  const direction = steps.length ? Math.sign(steps[0]) : 0;
  const movedInDirection = steps.filter((dx) => Math.sign(dx) === direction && Math.abs(dx) > 0.2);
  const reversed = steps.filter((dx) => Math.sign(dx) !== direction && Math.abs(dx) > 0.5);
  const distinct = new Set(moving.map((frame) => frame.x)).size;
  const last = moving[moving.length - 1];
  check(
    '4: the guided selection moved to #panel-copy (≥3 easing samples)',
    direction !== 0 && movedInDirection.length >= 3,
    `${movedInDirection.length} steps, direction ${direction}`,
  );
  check(
    '4: the red guide moves monotonically (easing, no reversal)',
    reversed.length === 0,
    `${reversed.length} reversal(s)`,
  );
  check('4: sampled positions are easing, not a single jump', distinct >= 3, `${distinct} distinct x`);
  check(
    '4: the guide ends on the new selection left',
    last && Number.isFinite(last.target) && Math.abs(last.x - last.target) <= 3,
    last && `guide ${last.x} vs left ${last.target.toFixed(2)}`,
  );
  check(
    '4: the move starts from the previous guide position (80 → 113)',
    moving.length > 0 && moving[0].x <= 80.6 && (last?.target ?? 0) >= 100,
    moving.length ? `first ${moving[0].x}` : 'no samples',
  );
  check('4: the information card follows the new selection', moving.some((frame) => frame.info));

  /* ------------------------------------------------------------------ */
  /* 5 · Guides and card disappear after the task settles                */
  /* ------------------------------------------------------------------ */
  await waitForIdle(page);
  await page.waitForTimeout(600);
  const settled = await page.evaluate(() => ({
    guides: Array.from(document.querySelectorAll('.cs-guide')).map((line) => ({
      opacity: Number(line.getAttribute('opacity')),
      fading: line.dataset.fading ?? '',
    })),
    cards: Array.from(document.querySelectorAll('.cs-info-card')).map((card) =>
      Number(getComputedStyle(card).opacity),
    ),
    snapshot: window.__cursorSwarm.getState().workspace,
  }));
  check(
    '5: red guides are removed or fully transparent after 600ms',
    settled.guides.length === 0 || settled.guides.every((line) => line.opacity <= 0.05 || line.fading === '1'),
    JSON.stringify(settled.guides),
  );
  check(
    '5: the information card is removed or fully transparent',
    settled.cards.length === 0 || settled.cards.every((opacity) => opacity <= 0.05),
    JSON.stringify(settled.cards),
  );
  check(
    '5: snapshot reports no guide / no info',
    settled.snapshot.guides.redV === null &&
      settled.snapshot.guides.redH === null &&
      settled.snapshot.guides.cyan === 0 &&
      settled.snapshot.info.visible === false,
    JSON.stringify({ guides: settled.snapshot.guides, info: settled.snapshot.info }),
  );

  /* ------------------------------------------------------------------ */
  /* 6 · Corner crosshair + brighter / longer 100px ticks               */
  /* ------------------------------------------------------------------ */
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(260);
  const rulers = await page.evaluate(() => {
    const cross = Array.from(document.querySelectorAll('.cs-corner-cross line'));
    const lines = Array.from(document.querySelectorAll('.cs-ruler-top svg line')).filter(
      (line) => !line.classList.contains('cs-ruler-snap'),
    );
    const pick = (needle) =>
      lines.find((line) => Math.abs(Number(line.getAttribute('x1')) - needle) <= 1) || null;
    const describe = (line) =>
      line
        ? {
            x: Number(line.getAttribute('x1')),
            length: Math.abs(Number(line.getAttribute('y2')) - Number(line.getAttribute('y1'))),
            stroke: getComputedStyle(line).stroke,
          }
        : null;
    const luminance = (color) => {
      const rgb = color.match(/\d+(\.\d+)?/g);
      if (rgb && rgb.length >= 3) {
        const [r, g, b] = rgb.slice(0, 3).map(Number);
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      }
      const hex = color.replace('#', '');
      if (hex.length === 6) {
        const r = parseInt(hex.slice(0, 2), 16);
        const g = parseInt(hex.slice(2, 4), 16);
        const b = parseInt(hex.slice(4, 6), 16);
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      }
      return -1;
    };
    return {
      crossCount: cross.length,
      crossHorizontal: cross.filter((line) => line.getAttribute('y1') === line.getAttribute('y2')).length,
      crossVertical: cross.filter((line) => line.getAttribute('x1') === line.getAttribute('x2')).length,
      major: describe(pick(100)),
      minor: describe(pick(50)),
      majorLum: pick(100) ? luminance(getComputedStyle(pick(100)).stroke) : -1,
      minorLum: pick(50) ? luminance(getComputedStyle(pick(50)).stroke) : -1,
      scrollY: window.scrollY,
    };
  });
  check(
    '6: the corner crosshair has two lines (one horizontal, one vertical)',
    rulers.crossCount === 2 && rulers.crossHorizontal === 1 && rulers.crossVertical === 1,
    `${rulers.crossCount} lines · h${rulers.crossHorizontal} v${rulers.crossVertical}`,
  );
  check(
    '6: the 100px tick is longer than the 50px tick',
    rulers.major !== null && rulers.minor !== null && rulers.major.length > rulers.minor.length,
    rulers.major && `100: ${rulers.major.length}px vs 50: ${rulers.minor.length}px`,
  );
  check(
    '6: the 100px tick is brighter than the 50px tick',
    rulers.majorLum > rulers.minorLum,
    `${rulers.major?.stroke} (${rulers.majorLum.toFixed(1)}) vs ${rulers.minor?.stroke} (${rulers.minorLum.toFixed(1)})`,
  );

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
  console.error(`GUIDES E2E FAILED · ${failures.length} check(s): ${failures.join(', ')}`);
  process.exit(1);
}
console.log('GUIDES E2E PASSED · all acceptance checks');
