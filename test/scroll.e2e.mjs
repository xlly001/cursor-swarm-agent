import { existsSync } from 'node:fs';
import { platform } from 'node:os';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const URL = 'http://127.0.0.1:5173/?lang=zh';
const API = 'http://127.0.0.1:4571';
const SELECTOR = '#panel-copy';

const LONG_TEXT = '滚动坐标系接好以后，镜面和光标都不会再飘出去：文字仍然逐字出现，世界坐标不变，屏幕坐标随页面一起移动。';

const failures = [];
function check(name, condition, detail = '') {
  const ok = Boolean(condition);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` · ${detail}` : ''}`);
  if (!ok) failures.push(name);
}

/**
 * SWARM_BROWSER wins when set. Otherwise the platform default from the project
 * README; a missing Edge is a hard error, never a silent skip.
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

async function waitForText(page, expected, timeout = 30_000) {
  await page.waitForFunction(
    ({ selector, expected }) => document.querySelector(selector)?.textContent === expected,
    { selector: SELECTOR, expected },
    { timeout },
  );
}

async function waitForIdle(page) {
  await page.waitForFunction(
    () => window.__cursorSwarm.getState().queue.every((task) => task.status === 'done' || task.status === 'failed'),
    null,
    { timeout: 30_000 },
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
}

await mkdir('test/artifacts', { recursive: true });

let browserPath;
try {
  browserPath = resolveBrowser();
} catch (error) {
  console.error(`SCROLL E2E ENVIRONMENT ERROR · ${error.message}`);
  process.exit(1);
}

try {
  const health = await fetch(`${API}/health`);
  if (!health.ok) throw new Error(`health returned ${health.status}`);
} catch (error) {
  console.error(
    `SCROLL E2E ENVIRONMENT ERROR · local service ${API} is not reachable (${error.message}). ` +
      'Start it with `npm run dev` first.',
  );
  process.exit(1);
}

const browser = await chromium.launch({ executablePath: browserPath, headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 700 } });
const pageErrors = [];
const consoleErrors = [];
page.on('pageerror', (error) => pageErrors.push(error.message));
page.on('console', (message) => {
  if (message.type() === 'error') consoleErrors.push(message.text());
});

try {
  /* ------------------------------------------------------------------ */
  /* Scenario A · scrolling while typing                                 */
  /* ------------------------------------------------------------------ */
  await boot(page);
  await page.evaluate(() => window.scrollTo(0, 0));

  const queueA = await queueLength(page);
  await apply([{ kind: 'text', selector: SELECTOR, text: LONG_TEXT }]);
  await waitForQueue(page, queueA + 1);

  // Wait until the mirror/caret exist (the cursor has arrived and typing
  // begins), so the manual scroll below happens *during* typing.
  await page.waitForFunction(
    () => Boolean(document.querySelector('[data-sw-mirror]')) && Boolean(document.querySelector('.cs-text-caret')),
    null,
    { timeout: 20_000 },
  );
  await page.waitForTimeout(600);

  await page.evaluate((selector) => {
    const el = document.querySelector(selector);
    window.__scrollProbe = { samples: [] };
    const startedAt = performance.now();
    let last = 0;
    const rectOf = (node) => {
      const r = node.getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    };
    const tick = (now) => {
      if (now - last >= 40) {
        last = now;
        const mirror = document.querySelector('[data-sw-mirror]');
        const caret = document.querySelector('.cs-text-caret');
        const state = window.__cursorSwarm.getState();
        window.__scrollProbe.samples.push({
          t: now,
          scrollY: window.scrollY,
          innerHeight: window.innerHeight,
          mirror: mirror ? rectOf(mirror) : null,
          target: el ? rectOf(el) : null,
          caret: caret ? rectOf(caret) : null,
          epoch: state.scroll.epoch,
          isScrolling: state.scroll.isScrolling,
          pauses: state.scroll.pauses,
          cursors: state.cursors.map((cursor) => ({
            id: cursor.id,
            x: cursor.x,
            y: cursor.y,
            screenX: cursor.screenX,
            screenY: cursor.screenY,
            taskId: cursor.taskId,
            mode: cursor.mode,
          })),
        });
      }
      if (now - startedAt < 1800) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, SELECTOR);

  await page.waitForTimeout(300);

  // Before / after in one JS task: no typing step can run in between, so the
  // comparison isolates the effect of the scroll itself.
  const motion = await page.evaluate(() => {
    const state = window.__cursorSwarm.getState();
    const active = state.cursors.find((cursor) => cursor.taskId) || state.cursors[0];
    const before = {
      x: active.x,
      y: active.y,
      screenX: active.screenX,
      screenY: active.screenY,
      scrollY: window.scrollY,
    };
    window.scrollBy(0, 260);
    const afterState = window.__cursorSwarm.getState();
    const after = afterState.cursors.find((cursor) => cursor.id === active.id);
    return {
      id: active.id,
      before,
      after: {
        x: after.x,
        y: after.y,
        screenX: after.screenX,
        screenY: after.screenY,
        scrollY: window.scrollY,
      },
      epoch: afterState.scroll.epoch,
    };
  });

  await page.waitForFunction(() => window.__cursorSwarm.getState().scroll.pauses >= 1, null, {
    timeout: 8_000,
  });

  await page.waitForTimeout(900);
  await page.screenshot({ path: 'test/artifacts/05-scroll-midtype.png' });

  await waitForText(page, LONG_TEXT, 40_000);
  await waitForIdle(page);
  await page.waitForTimeout(250);

  const probe = await page.evaluate(() => window.__scrollProbe.samples);
  const finalStateA = await page.evaluate(() => window.__cursorSwarm.getState());
  const baseScrollY = motion.before.scrollY;

  const bothFrames = probe.filter((sample) => sample.mirror && sample.caret);
  check('A: mirror and caret are sampled together', bothFrames.length >= 5, `${bothFrames.length} frames`);

  const afterScrollFrames = probe.filter(
    (sample) => sample.scrollY > baseScrollY + 1 && sample.mirror && sample.target,
  );
  const misaligned = afterScrollFrames.filter(
    (sample) =>
      Math.abs(sample.mirror.left - sample.target.left) > 3 ||
      Math.abs(sample.mirror.top - sample.target.top) > 3,
  );
  const worst = misaligned[0];
  check(
    'A: the mirror stays glued to the target after scrolling',
    afterScrollFrames.length > 0 && misaligned.length === 0,
    afterScrollFrames.length
      ? `${afterScrollFrames.length} frames · worst dx ${
          worst ? Math.abs(worst.mirror.left - worst.target.left).toFixed(1) : '0'
        }px dy ${worst ? Math.abs(worst.mirror.top - worst.target.top).toFixed(1) : '0'}px`
      : 'no post-scroll frames with mirror + target',
  );

  check('A: typing paused and re-measured for the scroll', finalStateA.scroll.pauses >= 1, `pauses ${finalStateA.scroll.pauses}`);
  check('A: final text equals the requested string', (await page.textContent(SELECTOR)) === LONG_TEXT);
  check(
    'A: every queued task finished',
    finalStateA.queue.every((task) => task.status === 'done' || task.status === 'failed') &&
      !finalStateA.queue.some((task) => task.status === 'failed'),
    `${finalStateA.queue.length} task(s)`,
  );

  const worldDx = Math.abs(motion.after.x - motion.before.x);
  const worldDy = Math.abs(motion.after.y - motion.before.y);
  const scrollDelta = motion.after.scrollY - motion.before.scrollY;
  const screenDelta = motion.after.screenY - motion.before.screenY;
  check(
    'A: the cursor keeps its world position while scrolling',
    worldDx <= 2 && worldDy <= 2,
    `dx ${worldDx.toFixed(2)}px · dy ${worldDy.toFixed(2)}px`,
  );
  check(
    'A: the cursor screen position follows the scroll',
    Math.abs(screenDelta + scrollDelta) <= 6,
    `screenΔ ${screenDelta.toFixed(1)}px · scrollΔ ${scrollDelta.toFixed(1)}px`,
  );
  check('A: the manual scroll actually moved the page', scrollDelta > 4, `scrollΔ ${scrollDelta.toFixed(1)}px`);

  check('A: no page errors', pageErrors.filter((message) => !message.includes('favicon')).length === 0, pageErrors.join(' | '));

  /* ------------------------------------------------------------------ */
  /* Scenario B · target below the fold                                  */
  /* ------------------------------------------------------------------ */
  await boot(page);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(150);

  const setup = await page.evaluate((selector) => {
    const el = document.querySelector(selector);
    const rect = el.getBoundingClientRect();
    return {
      scrollHeight: document.documentElement.scrollHeight,
      innerHeight: window.innerHeight,
      innerWidth: window.innerWidth,
      scrollY: window.scrollY,
      top: rect.top,
      bottom: rect.bottom,
    };
  }, SELECTOR);

  check(
    'B: the demo page can scroll',
    setup.scrollHeight > setup.innerHeight + 80,
    `scrollHeight ${setup.scrollHeight} vs innerHeight ${setup.innerHeight}`,
  );
  check(
    'B: the target starts below the first screen',
    setup.top >= setup.innerHeight,
    `top ${Math.round(setup.top)} vs innerHeight ${setup.innerHeight}`,
  );

  await page.evaluate((selector) => {
    const el = document.querySelector(selector);
    window.__offscreenProbe = { samples: [], firstMirror: null };
    const startedAt = performance.now();
    let last = 0;
    const rectOf = (node) => {
      const r = node.getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    };
    const tick = (now) => {
      if (now - last >= 40) {
        last = now;
        const mirror = document.querySelector('[data-sw-mirror]');
        const state = window.__cursorSwarm.getState();
        const sample = {
          t: now,
          scrollY: window.scrollY,
          innerHeight: window.innerHeight,
          innerWidth: window.innerWidth,
          hasMirror: Boolean(mirror),
          target: el ? rectOf(el) : null,
          cursors: state.cursors.map((cursor) => ({
            id: cursor.id,
            screenX: cursor.screenX,
            screenY: cursor.screenY,
            taskId: cursor.taskId,
            mode: cursor.mode,
          })),
        };
        window.__offscreenProbe.samples.push(sample);
        if (mirror && !window.__offscreenProbe.firstMirror) window.__offscreenProbe.firstMirror = sample;
      }
      if (now - startedAt < 8000) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, SELECTOR);

  const queueB = await queueLength(page);
  await apply([{ kind: 'text', selector: SELECTOR, text: LONG_TEXT }]);
  await waitForQueue(page, queueB + 1);

  await page.waitForFunction(() => Boolean(window.__offscreenProbe?.firstMirror), null, {
    timeout: 20_000,
  });
  await page.waitForTimeout(350);
  await page.screenshot({ path: 'test/artifacts/05-scroll-offscreen.png' });

  const first = await page.evaluate(() => window.__offscreenProbe.firstMirror);
  const offscreenProbe = await page.evaluate(() => window.__offscreenProbe.samples);

  check(
    'B: the page scrolls before the mirror appears',
    first.scrollY - setup.scrollY >= 80,
    `scrollY ${Math.round(setup.scrollY)} → ${Math.round(first.scrollY)}`,
  );
  check(
    'B: the target rect is inside the viewport when mirror appears',
    first.target.top >= 20 && first.target.bottom <= first.innerHeight - 8,
    `top ${Math.round(first.target.top)} · bottom ${Math.round(first.target.bottom)} · vh ${first.innerHeight}`,
  );

  const active = first.cursors.find((cursor) => cursor.taskId) || first.cursors[0];
  check(
    'B: the cursor is on screen when mirror appears',
    active.screenX >= 0 && active.screenX <= first.innerWidth && active.screenY >= 0 && active.screenY <= first.innerHeight,
    `screen (${Math.round(active.screenX)}, ${Math.round(active.screenY)}) · ${first.innerWidth}×${first.innerHeight}`,
  );
  check(
    'B: scrolling happened before any mirror frame',
    offscreenProbe.filter((sample) => !sample.hasMirror).every((sample) => sample.scrollY - setup.scrollY >= 0) &&
      offscreenProbe.some((sample) => !sample.hasMirror && sample.scrollY - setup.scrollY >= 80),
    `${offscreenProbe.filter((sample) => !sample.hasMirror).length} pre-mirror frames`,
  );

  await waitForText(page, LONG_TEXT, 40_000);
  await waitForIdle(page);
  await page.waitForTimeout(200);

  const finalStateB = await page.evaluate(() => window.__cursorSwarm.getState());
  check('B: final text equals the requested string', (await page.textContent(SELECTOR)) === LONG_TEXT);
  check(
    'B: every queued task finished',
    finalStateB.queue.every((task) => task.status === 'done' || task.status === 'failed') &&
      !finalStateB.queue.some((task) => task.status === 'failed'),
    `${finalStateB.queue.length} task(s)`,
  );

  const realPageErrors = pageErrors.filter((message) => !message.includes('favicon'));
  const realConsoleErrors = consoleErrors.filter(
    (message) => !message.includes('favicon') && !message.includes('404'),
  );
  check('B: no page errors', realPageErrors.length === 0, realPageErrors.join(' | '));
  check('B: no console errors', realConsoleErrors.length === 0, realConsoleErrors.join(' | '));
} finally {
  await browser.close();
}

console.log('');
if (failures.length) {
  console.error(`SCROLL E2E FAILED · ${failures.length} check(s): ${failures.join(', ')}`);
  process.exit(1);
}
console.log('SCROLL E2E PASSED · all acceptance checks');
