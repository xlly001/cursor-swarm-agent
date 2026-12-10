import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { platform } from 'node:os';
import { chromium } from 'playwright-core';

const BASE = 'http://127.0.0.1:5173';
const API = 'http://127.0.0.1:4571';
/** English page first: the regexes in the brief are the English strings. */
const EN_URL = `${BASE}/?lang=en`;
/** Chinese page last: proves every button label comes from i18n. */
const ZH_URL = `${BASE}/?lang=zh`;
const BENCH_SIZE = 20;
const HUD_Z_MIN = 2147482100; // work-surface (rulers / selection box)
const HUD_Z_MAX = 2147483000; // cursor layer
const TEXT_120 = '光标逐字测试'.repeat(20); // 6 chars × 20 = 120 code points

const failures = [];
function check(name, condition, detail = '') {
  const ok = Boolean(condition);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` · ${detail}` : ''}`);
  if (!ok) failures.push(name);
}

function clean(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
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

async function waitForIdle(page, timeout = 40_000) {
  await page.waitForFunction(
    () => window.__cursorSwarm.getState().queue.every((task) => task.status === 'done' || task.status === 'failed'),
    null,
    { timeout },
  );
}

async function waitForTask(page, taskId, timeout = 30_000) {
  await page.waitForFunction(
    (id) => {
      const task = window.__cursorSwarm.getState().queue.find((item) => item.id === id);
      return Boolean(task) && (task.status === 'done' || task.status === 'failed');
    },
    taskId,
    { timeout },
  );
}

async function openDemo(page, url) {
  await page.goto(url, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__cursorSwarm?.getState().connected === true, null, {
    timeout: 15_000,
  });
  await page.waitForFunction(() => document.documentElement.dataset.demoReady === 'true', null, {
    timeout: 15_000,
  });
  await page.waitForFunction(() => Boolean(document.querySelector('.cs-hud')), null, { timeout: 10_000 });
  // The HUD has an entrance transition; give it time to settle at opacity 1.
  await page.waitForTimeout(500);
}

await mkdir('test/artifacts', { recursive: true });

let browserPath;
try {
  browserPath = resolveBrowser();
} catch (error) {
  console.error(`HUD E2E ENVIRONMENT ERROR · ${error.message}`);
  process.exit(1);
}

try {
  const health = await fetch(`${API}/health`);
  if (!health.ok) throw new Error(`health returned ${health.status}`);
} catch (error) {
  console.error(
    `HUD E2E ENVIRONMENT ERROR · local service ${API} is not reachable (${error.message}). ` +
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
  await openDemo(page, EN_URL);
  await waitForIdle(page);

  /* ------------------------------------------------------------------ */
  /* 1 · placement, glass background, white text, z-index band           */
  /* ------------------------------------------------------------------ */
  const single = await page.evaluate(() => ({
    count: document.querySelectorAll('.cs-hud').length,
    legacy: document.querySelectorAll('.cs-hud-text').length,
  }));
  check('1: exactly one HUD mounted (no legacy HUD)', single.count === 1 && single.legacy === 0, `${single.count} HUD · ${single.legacy} legacy`);

  const geom = await page.evaluate(() => {
    const el = document.querySelector('.cs-hud');
    const rect = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const status = document.querySelector('.cs-hud-status');
    const scs = status ? getComputedStyle(status) : null;
    return {
      bottomGap: Math.round(innerHeight - rect.bottom),
      centerOffset: Math.round(Math.abs((rect.left + rect.right) / 2 - innerWidth / 2) * 100) / 100,
      bg: cs.backgroundColor,
      blur: cs.backdropFilter || cs.webkitBackdropFilter || '',
      radius: cs.borderTopLeftRadius,
      color: scs ? scs.color : '',
      fontSize: scs ? scs.fontSize : '',
      z: Number(cs.zIndex),
      opacity: Number(cs.opacity),
    };
  });
  check('1: bottom-centered (bottom gap ≤ 40px)', geom.bottomGap <= 40, `${geom.bottomGap}px from the bottom`);
  check('1: bottom-centered (center offset ≤ 4px)', geom.centerOffset <= 4, `${geom.centerOffset}px off center`);
  check('1: dark translucent glass rgba(30,30,30,.94)', /rgba\(30, 30, 30, 0\.94\)/.test(geom.bg), geom.bg);
  check('1: backdrop blur(12px)', geom.blur.includes('blur(12px)'), geom.blur);
  check('1: rounded 12px', geom.radius === '12px', geom.radius);
  check('1: white text at 12px', geom.color === 'rgb(255, 255, 255)' && geom.fontSize === '12px', `${geom.color} ${geom.fontSize}`);
  check('1: z-index above rulers, below cursors', geom.z > HUD_Z_MIN && geom.z < HUD_Z_MAX, `z ${geom.z}`);
  check('1: HUD visible', geom.opacity === 1, `opacity ${geom.opacity}`);

  /* ------------------------------------------------------------------ */
  /* 2 · idle status + empty progress                                    */
  /* ------------------------------------------------------------------ */
  const idle = await page.evaluate(() => {
    const status = document.querySelector('.cs-hud-status');
    const bar = document.querySelector('.cs-hud-bar');
    const fill = document.querySelector('.cs-hud-bar-fill');
    const barRect = bar ? bar.getBoundingClientRect() : null;
    const fillRect = fill ? fill.getBoundingClientRect() : null;
    const state = window.__cursorSwarm.getState();
    return {
      text: (status?.textContent || '').replace(/\s+/g, ' ').trim(),
      count: document.querySelector('.cs-hud-count')?.textContent || '',
      barWidth: barRect ? Math.round(barRect.width) : -1,
      barHeight: barRect ? Math.round(barRect.height) : -1,
      fillPct: barRect && fillRect && barRect.width ? Math.round((fillRect.width / barRect.width) * 100) : -1,
      hud: state.hud,
      controls: state.controls,
    };
  });
  check('2: idle status is "8 agents ready"', /^8 agents ready$/.test(idle.text), `"${idle.text}"`);
  check('2: live count is the active pool, not a fixed cast', idle.count === String(idle.hud.agents) && idle.hud.agents >= 8, `count "${idle.count}" · active ${idle.hud.agents}`);
  check('2: progress bar is 64 × 3', idle.barWidth === 64 && idle.barHeight === 3, `${idle.barWidth} × ${idle.barHeight}`);
  check('2: idle backlog → 0% or 100% fill', idle.fillPct === 0 || idle.fillPct === 100, `${idle.fillPct}%`);
  check(
    '2: hud snapshot has every field',
    idle.hud &&
      idle.hud.visible === true &&
      idle.hud.hidden === false &&
      idle.hud.paused === false &&
      idle.hud.speed === 1 &&
      idle.hud.sound === false &&
      idle.hud.done === 0 &&
      idle.hud.total === 0 &&
      Array.isArray(idle.hud.dots) &&
      idle.hud.dots.length === 0,
    JSON.stringify({ ...idle.hud, buttons: undefined }),
  );

  /* ------------------------------------------------------------------ */
  /* 3 · working status, monotonic bar, busy dots                        */
  /* ------------------------------------------------------------------ */
  const selectors = await page.evaluate((n) => window.__cursorSwarm.enqueueBench(n), BENCH_SIZE);
  check('3: enqueueBench() produced 20 distinct targets', Array.isArray(selectors) && selectors.length === BENCH_SIZE && new Set(selectors).size === BENCH_SIZE, `${selectors.length} selector(s)`);

  const benchOps = selectors.map((selector, index) => ({
    id: `hud-b-${index}`,
    kind: 'text',
    selector,
    text: `hud-${index}`,
  }));
  await apply(benchOps);
  await page.waitForFunction(
    (n) => {
      const hud = window.__cursorSwarm.getState().hud;
      return hud.total === n && hud.done < n;
    },
    BENCH_SIZE,
    { timeout: 15_000 },
  );

  const samples = [];
  let shotTaken = false;
  for (let i = 0; i < 40; i++) {
    const sample = await page.evaluate(() => {
      const status = document.querySelector('.cs-hud-status');
      const bar = document.querySelector('.cs-hud-bar');
      const fill = document.querySelector('.cs-hud-bar-fill');
      const barRect = bar ? bar.getBoundingClientRect() : null;
      const fillRect = fill ? fill.getBoundingClientRect() : null;
      const dots = Array.from(document.querySelectorAll('.cs-hud-dot'));
      const state = window.__cursorSwarm.getState();
      return {
        pct: barRect && fillRect && barRect.width ? (fillRect.width / barRect.width) * 100 : -1,
        text: (status?.textContent || '').replace(/\s+/g, ' ').trim(),
        dots: dots.map((dot) => ({
          title: dot.title,
          initial: dot.textContent,
          color: dot.style.background || getComputedStyle(dot).backgroundColor,
          size: Math.round(dot.getBoundingClientRect().width),
        })),
        hud: state.hud,
      };
    });
    samples.push(sample);
    // Evidence frame: busy dots on screen while the batch is still running.
    if (!shotTaken && sample.dots.length > 0 && sample.hud.done < BENCH_SIZE) {
      await page.screenshot({ path: 'test/artifacts/09-hud.png' });
      shotTaken = true;
    }
    if (sample.hud.done >= BENCH_SIZE) break;
    await page.waitForTimeout(120);
  }
  if (!shotTaken) await page.screenshot({ path: 'test/artifacts/09-hud.png' });

  const workingTexts = samples.map((sample) => sample.text).filter((text) => /\d+ \/ 20 layers/.test(text));
  check('3: working status shows "N agents"', workingTexts.length > 0 && workingTexts.every((text) => /\d+ agents/.test(text)), workingTexts[0] ? `"${workingTexts[0]}"` : 'none');
  check('3: working status shows "done / 20 layers"', workingTexts.length > 0 && workingTexts.every((text) => /\d+ \/ 20 layers/.test(text)), workingTexts[0] ? `"${workingTexts[0]}"` : 'none');

  const pcts = samples.map((sample) => sample.pct).filter((pct) => pct >= 0);
  let monotonic = true;
  for (let i = 1; i < pcts.length; i++) {
    if (pcts[i] + 0.5 < pcts[i - 1]) monotonic = false;
  }
  check('3: progress bar never decreases', monotonic && pcts.length > 0, pcts.map((pct) => `${pct.toFixed(1)}%`).join(' → '));

  const dotSamples = samples.filter((sample) => sample.dots.length > 0);
  const dotsOk = dotSamples.every(
    (sample) =>
      sample.dots.length >= 1 &&
      sample.dots.length <= 5 &&
      sample.dots.every(
        (dot) =>
          Boolean(dot.title) &&
          Boolean(dot.initial) &&
          Boolean(dot.color) &&
          dot.color !== 'rgba(0, 0, 0, 0)' &&
          dot.size === 18,
      ),
  );
  check(
    '3: busy dots are 1-5, colored, titled, 18px',
    dotSamples.length > 0 && dotsOk,
    dotSamples.length
      ? `${dotSamples[0].dots.length} dot(s) · ${dotSamples
          .flatMap((sample) => sample.dots)
          .slice(0, 5)
          .map((dot) => `${dot.initial}/${dot.title}/${dot.color}/${dot.size}px`)
          .join(' | ')}`
      : 'no busy dots sampled',
  );

  await page.waitForFunction(
    (n) => {
      const state = window.__cursorSwarm.getState();
      const bench = state.queue.filter((task) => String(task.id).startsWith('hud-b-'));
      return bench.length >= n && bench.every((task) => task.status === 'done' || task.status === 'failed');
    },
    BENCH_SIZE,
    { timeout: 120_000 },
  );
  await waitForIdle(page);

  const settled = await page.evaluate(() => {
    const state = window.__cursorSwarm.getState();
    return {
      failed: state.queue.filter((task) => String(task.id).startsWith('hud-b-') && task.status === 'failed').length,
      done: state.queue.filter((task) => String(task.id).startsWith('hud-b-') && task.status === 'done').length,
      hud: state.hud,
    };
  });
  check('3: all 20 batch tasks finished done', settled.done === BENCH_SIZE && settled.failed === 0, `${settled.done}/${BENCH_SIZE} done · ${settled.failed} failed`);

  /* ------------------------------------------------------------------ */
  /* 4 · Space pauses dispatch, Space resumes                            */
  /* ------------------------------------------------------------------ */
  await page.keyboard.press('Space');
  const pausedState = await page.evaluate(() => ({
    hud: window.__cursorSwarm.getState().hud,
    controls: window.__cursorSwarm.getState().controls,
  }));
  check('4: Space pauses the swarm', pausedState.hud.paused === true && pausedState.controls.paused === true, `hud.paused ${pausedState.hud.paused}`);

  await apply([{ id: 'hud-pause-probe', kind: 'text', selector: '#hero-title', text: '暂停探针' }]);
  await page.waitForFunction(
    () => Boolean(window.__cursorSwarm.getState().queue.find((task) => task.id === 'hud-pause-probe')),
    null,
    { timeout: 5_000 },
  );
  await page.waitForTimeout(500);
  const whilePaused = await page.evaluate(() => {
    const state = window.__cursorSwarm.getState();
    const task = state.queue.find((item) => item.id === 'hud-pause-probe');
    return {
      status: task ? task.status : 'missing',
      assigned: state.events.some((event) => event.type === 'assign' && event.taskId === 'hud-pause-probe'),
      note: (document.querySelector('.cs-hud-status')?.textContent || '').replace(/\s+/g, ' ').trim(),
    };
  });
  check('4: paused → the new task stays queued', whilePaused.status === 'queued', `status ${whilePaused.status}`);
  check('4: paused → no assignment within 500ms', whilePaused.assigned === false, 'no assign event');
  check('4: paused note is announced', whilePaused.note.endsWith('Paused'), `"${whilePaused.note}"`);

  await page.keyboard.press('Space');
  await page.waitForFunction(
    () => window.__cursorSwarm.getState().events.some((event) => event.type === 'assign' && event.taskId === 'hud-pause-probe'),
    null,
    { timeout: 2_000 },
  );
  const resumedState = await page.evaluate(() => window.__cursorSwarm.getState().hud.paused);
  check('4: Space resumes and dispatch restarts within 2s', resumedState === false, `paused ${resumedState}`);
  await waitForTask(page, 'hud-pause-probe', 30_000);

  /* ------------------------------------------------------------------ */
  /* 5 · speed button cycles 1× → 2× → 4× → 1×, and 4× is much faster    */
  /* ------------------------------------------------------------------ */
  const speedCycle = [];
  for (let i = 0; i < 3; i++) {
    await page.click('.cs-hud [data-action="speed"]');
    speedCycle.push(await page.evaluate(() => window.__cursorSwarm.getState().hud.speed));
    await page.waitForTimeout(120);
  }
  check('5: speed cycles 1× → 2× → 4× → 1×', speedCycle.join(',') === '2,4,1', `[${speedCycle.join(', ')}]`);

  const slowStart = Date.now();
  await apply([{ id: 'hud-speed-slow', kind: 'text', selector: selectors[3], text: TEXT_120 }]);
  await waitForTask(page, 'hud-speed-slow', 40_000);
  const slowMs = Date.now() - slowStart;

  await page.click('.cs-hud [data-action="speed"]');
  await page.click('.cs-hud [data-action="speed"]');
  const fastSpeed = await page.evaluate(() => window.__cursorSwarm.getState().hud.speed);
  check('5: speed reached 4× for the fast run', fastSpeed === 4, `speed ${fastSpeed}`);

  const fastStart = Date.now();
  await apply([{ id: 'hud-speed-fast', kind: 'text', selector: selectors[7], text: TEXT_120 }]);
  await waitForTask(page, 'hud-speed-fast', 40_000);
  const fastMs = Date.now() - fastStart;

  check(
    '5: 4× types the same 120 chars in < 70% of 1×',
    fastMs < slowMs * 0.7,
    `1× ${slowMs}ms · 4× ${fastMs}ms · ${((fastMs / slowMs) * 100).toFixed(1)}%`,
  );

  const speedTexts = await page.evaluate(() => ({
    slow: document.querySelector('[data-sw-id="bench-3"]')?.textContent || '',
    fast: document.querySelector('[data-sw-id="bench-7"]')?.textContent || '',
  }));
  check(
    '5: speed changes pace only, both nodes end on the full text',
    speedTexts.slow === TEXT_120 && speedTexts.fast === TEXT_120,
    `slow ${speedTexts.slow.length} chars · fast ${speedTexts.fast.length} chars`,
  );

  /* ------------------------------------------------------------------ */
  /* 6 · H hides the HUD, "Show controls" brings it back, labels are i18n */
  /* ------------------------------------------------------------------ */
  const enLabels = await page.evaluate(() => window.__cursorSwarm.getState().hud.buttons);
  await page.keyboard.press('h');
  await page.waitForTimeout(650);
  const hiddenNow = await page.evaluate(() => {
    const hud = document.querySelector('.cs-hud');
    const show = document.querySelector('.cs-hud-unhide');
    const showRect = show ? show.getBoundingClientRect() : null;
    return {
      hud: window.__cursorSwarm.getState().hud,
      hudOpacity: Number(getComputedStyle(hud).opacity),
      hudPointer: getComputedStyle(hud).pointerEvents,
      showOpacity: Number(getComputedStyle(show).opacity),
      showPointer: getComputedStyle(show).pointerEvents,
      showText: (show.textContent || '').trim(),
      showVisible: Boolean(showRect && showRect.width > 0 && showRect.height > 0),
    };
  });
  check('6: H hides the HUD', hiddenNow.hud.hidden === true && hiddenNow.hudOpacity === 0 && hiddenNow.hudPointer === 'none', `opacity ${hiddenNow.hudOpacity} · pointer-events ${hiddenNow.hudPointer}`);
  check('6: only the "Show controls" button remains', hiddenNow.showOpacity === 1 && hiddenNow.showPointer === 'auto' && hiddenNow.showVisible && hiddenNow.showText === 'Show controls', `"${hiddenNow.showText}" ${hiddenNow.showOpacity}`);

  await page.click('.cs-hud-unhide');
  await page.waitForTimeout(650);
  const shownAgain = await page.evaluate(() => {
    const hud = document.querySelector('.cs-hud');
    return {
      hud: window.__cursorSwarm.getState().hud,
      opacity: Number(getComputedStyle(hud).opacity),
      showOpacity: Number(getComputedStyle(document.querySelector('.cs-hud-unhide')).opacity),
    };
  });
  check('6: clicking "Show controls" restores the HUD', shownAgain.hud.hidden === false && shownAgain.opacity === 1 && shownAgain.showOpacity === 0, `opacity ${shownAgain.opacity}`);

  check(
    '6: English labels come from i18n',
    enLabels.pause === 'Pause' && enLabels.sound === 'Muted' && enLabels.hide === 'Hide' && enLabels.show === 'Show controls' && /^[124]×$/.test(enLabels.speed),
    JSON.stringify(enLabels),
  );

  await openDemo(page, ZH_URL);
  const zhIdle = await page.evaluate(() => ({
    text: (document.querySelector('.cs-hud-status')?.textContent || '').replace(/\s+/g, ' ').trim(),
    labels: window.__cursorSwarm.getState().hud.buttons,
    hidden: window.__cursorSwarm.getState().hud.hidden,
  }));
  check('6: Chinese idle status is the localized "8 个 agent 就绪"', /^8 个 agent 就绪$/.test(zhIdle.text), `"${zhIdle.text}"`);
  check(
    '6: every button label switches with zh / en',
    zhIdle.labels.pause === '暂停' &&
      zhIdle.labels.sound === '静音' &&
      zhIdle.labels.hide === '隐藏' &&
      zhIdle.labels.show === '显示控制' &&
      zhIdle.labels.pause !== enLabels.pause &&
      zhIdle.labels.hide !== enLabels.hide &&
      zhIdle.labels.show !== enLabels.show,
    JSON.stringify(zhIdle.labels),
  );

  /* ------------------------------------------------------------------ */
  /* 7 · sound switch: state flips + document event, no page errors      */
  /* ------------------------------------------------------------------ */
  await page.evaluate(() => {
    window.__soundEvents = [];
    document.addEventListener('cursor-swarm:sound-toggle', (event) => {
      window.__soundEvents.push(event.detail);
    });
  });
  const soundBefore = await page.evaluate(() => window.__cursorSwarm.getState().hud.sound);
  await page.click('.cs-hud [data-action="sound"]');
  await page.waitForTimeout(120);
  const soundOn = await page.evaluate(() => ({
    sound: window.__cursorSwarm.getState().hud.sound,
    label: (document.querySelector('.cs-hud [data-action="sound"]')?.textContent || '').trim(),
  }));
  await page.click('.cs-hud [data-action="sound"]');
  await page.waitForTimeout(120);
  const soundOff = await page.evaluate(() => ({
    sound: window.__cursorSwarm.getState().hud.sound,
    label: (document.querySelector('.cs-hud [data-action="sound"]')?.textContent || '').trim(),
    events: window.__soundEvents,
  }));
  check('7: sound starts muted', soundBefore === false, `sound ${soundBefore}`);
  check('7: first toggle turns sound on', soundOn.sound === true && soundOn.label === '声音开', `${soundOn.sound} · "${soundOn.label}"`);
  check('7: second toggle turns sound off', soundOff.sound === false && soundOff.label === '静音', `${soundOff.sound} · "${soundOff.label}"`);
  check(
    '7: each toggle dispatches cursor-swarm:sound-toggle',
    soundOff.events.length === 2 && soundOff.events[0].sound === true && soundOff.events[1].sound === false,
    JSON.stringify(soundOff.events),
  );

  /* ------------------------------------------------------------------ */
  /* Console health                                                      */
  /* ------------------------------------------------------------------ */
  const realPageErrors = pageErrors.filter((message) => !message.includes('favicon'));
  const realConsoleErrors = consoleErrors.filter(
    (message) => !message.includes('favicon') && !message.includes('404'),
  );
  check('no page errors', realPageErrors.length === 0, realPageErrors.join(' | '));
  check('no console errors', realConsoleErrors.length === 0, realConsoleErrors.join(' | '));
} finally {
  await browser.close();
}

console.log('');
if (failures.length) {
  console.error(`HUD E2E FAILED · ${failures.length} check(s): ${failures.join(', ')}`);
  process.exit(1);
}
console.log('HUD E2E PASSED · all acceptance checks');
