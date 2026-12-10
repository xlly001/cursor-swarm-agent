import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { platform } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';

/**
 * Module 02 acceptance: the demo lifecycle (Intro / Replay / Go live / Tour).
 *
 * Self-contained on purpose: it starts its own local service on :4581 and its
 * own Vite on :5181 (test/fixtures/demo-lifecycle/vite.config.ts), so it never
 * shares ports with another conversation's dev server. Both children are torn
 * down in `finally`.
 *
 * What it proves:
 *   1. the mode order is intro → golive → replay → tour → golive (D cycles,
 *      Intro auto-advances, Replay auto-returns, Esc leaves the tour);
 *   2. Tour has exactly 4 distinct steps;
 *   3. the editing pipeline keeps working inside a demo state: 4 text tasks
 *      queued while the tour is open all settle as `done`;
 *   4. Replay paints its own ghosts and leaves the page text untouched;
 *   5. no page errors, no console errors, and a screenshot of the layer.
 */

const PORT = 4581;
const VITE_PORT = 5181;
const API = `http://127.0.0.1:${PORT}`;
const ZH_URL = `http://127.0.0.1:${VITE_PORT}/?lang=zh`;
const EN_URL = `http://127.0.0.1:${VITE_PORT}/?lang=en`;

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
  for (const candidate of defaults[platform()] || []) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`No Microsoft Edge found for ${platform()} and SWARM_BROWSER is unset.`);
}

function portFree(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (free) => {
      socket.destroy();
      resolve(free);
    };
    socket.setTimeout(1200);
    socket.once('connect', () => done(false));
    socket.once('timeout', () => done(true));
    socket.once('error', () => done(true));
  });
}

async function waitHttp(url, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const response = await fetch(url);
      if (response.ok || response.status === 404) return true;
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) throw new Error(`${label} did not answer within ${timeoutMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

function startChild(args, env, logPath) {
  const child = spawn(process.execPath, args, {
    cwd: process.cwd(),
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logs = [];
  const write = (chunk) => {
    const text = String(chunk);
    logs.push(text);
    process.stdout.write(`  [child] ${text}`);
  };
  child.stdout?.on('data', write);
  child.stderr?.on('data', write);
  child.exit = { logPath, logs, code: null };
  child.on('exit', (code) => {
    child.exit.code = code ?? 0;
  });
  return child;
}

function stopChild(child) {
  if (!child || !child.pid) return;
  if (platform() === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  try {
    child.kill('SIGTERM');
  } catch {
    // best effort
  }
}

function firstErrorContext(text) {
  const lines = String(text).split(/\r?\n/);
  const index = lines.findIndex((line) => /error|failed|ERR_|EADDRINUSE|exception/i.test(line));
  const at = index === -1 ? Math.max(0, lines.length - 20) : index;
  return lines.slice(Math.max(0, at - 20), at + 20).join('\n');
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

async function openPage(page, url) {
  await page.goto(url, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__cursorSwarm?.getState().connected === true, null, {
    timeout: 20_000,
  });
  await page.waitForFunction(() => document.documentElement.dataset.demoReady === 'true');
  await page.waitForFunction(() => Boolean(window.__cursorSwarm.getState().demo), null, {
    timeout: 10_000,
  });
}

/** Start the poll recorder as early as possible: it keeps every mode change. */
async function recordModes(page) {
  await page.evaluate(() => {
    window.__demoModes = [];
    window.__demoSamples = [];
    const sample = () => {
      const state = window.__cursorSwarm?.getState();
      const demo = state?.demo;
      if (!demo) return;
      if (window.__demoModes[window.__demoModes.length - 1] !== demo.mode) window.__demoModes.push(demo.mode);
      window.__demoSamples.push({ mode: demo.mode, step: demo.tour.step, at: performance.now() });
    };
    sample();
    window.__demoTimer = setInterval(sample, 40);
  });
}

async function waitMode(page, mode, timeout = 6000) {
  await page.waitForFunction((target) => window.__cursorSwarm.getState().demo.mode === target, mode, {
    timeout,
  });
}

async function pageTexts(page) {
  return page.evaluate(() => ({
    heroTitle: document.querySelector('#hero-title')?.textContent ?? '',
    panelCopy: document.querySelector('#panel-copy')?.textContent ?? '',
    cardText: document.querySelector('[data-sw-id="card-text"]')?.textContent ?? '',
    cardSchedule: document.querySelector('[data-sw-id="card-schedule"]')?.textContent ?? '',
  }));
}

let server = null;
let vite = null;
let browser = null;

const free4581 = await portFree(PORT);
const free5181 = await portFree(VITE_PORT);
if (!free4581 || !free5181) {
  console.error(
    `DEMO LIFECYCLE E2E ENVIRONMENT ERROR · port ${free4581 ? '' : `${PORT} `}${free5181 ? '' : `${VITE_PORT} `}` +
      'is already in use. This suite owns 4581 / 5181; stop the other process first.',
  );
  process.exit(1);
}

await mkdir('test/artifacts', { recursive: true });

try {
  server = startChild(
    ['--import', 'tsx', 'server/index.ts'],
    { SWARM_PORT: String(PORT), SWARM_HOST: '127.0.0.1' },
    'test/artifacts/demo-lifecycle-server.log',
  );
  await waitHttp(`${API}/health`, 20_000, 'local service');
  check(`local service answers on :${PORT}`, true, `${API}/health`);

  vite = startChild(
    [path.join('node_modules', 'vite', 'bin', 'vite.js'), '--config', 'test/fixtures/demo-lifecycle/vite.config.ts'],
    {},
    'test/artifacts/demo-lifecycle-vite.log',
  );
  await waitHttp(ZH_URL, 45_000, 'vite');
  check(`demo page served on :${VITE_PORT}`, true, ZH_URL);

  browser = await chromium.launch({ executablePath: resolveBrowser(), headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });

  await openPage(page, ZH_URL);
  await recordModes(page);

  /* ------------------------------------------------------------------ */
  /* 1 · Intro                                                           */
  /* ------------------------------------------------------------------ */
  const boot = await page.evaluate(() => {
    const state = window.__cursorSwarm.getState();
    const intro = document.querySelector('.cs-demo-intro');
    const dock = document.querySelector('.cs-hud .cs-demo-dock');
    const buttons = Array.from(document.querySelectorAll('.cs-hud .cs-demo-btn'));
    return {
      demo: state.demo,
      paused: state.controls.paused,
      introExists: Boolean(intro),
      introTitle: document.querySelector('.cs-demo-title')?.textContent ?? '',
      introSub: document.querySelector('.cs-demo-sub')?.textContent ?? '',
      introHint: document.querySelector('.cs-demo-hint-text')?.textContent ?? '',
      dockInHud: Boolean(dock),
      buttons: buttons.map((button) => ({
        mode: button.dataset.demo,
        label: button.textContent,
        aria: button.getAttribute('aria-label'),
        title: button.getAttribute('title'),
      })),
    };
  });
  check('demo surface is exposed on getState()', boot.demo && typeof boot.demo.mode === 'string', boot.demo?.mode);
  check('page boots into the intro state', boot.demo.history[0] === 'intro', boot.demo.history.join(' → '));
  check('intro cover is mounted', boot.introExists && Boolean(boot.introTitle));
  check('intro title / subtitle / hint come from i18n', Boolean(boot.introTitle && boot.introSub && boot.introHint), `"${boot.introTitle}" · "${boot.introHint}"`);
  check('HUD hosts the demo dock on its left side', boot.dockInHud);
  check(
    'dock has the four mode buttons with aria + title',
    boot.buttons.length === 4 &&
      ['intro', 'replay', 'golive', 'tour'].every((mode) => boot.buttons.some((button) => button.mode === mode)) &&
      boot.buttons.every((button) => button.label && button.aria === button.label && button.title === button.label),
    boot.buttons.map((button) => `${button.mode}:${button.label}`).join(' '),
  );
  check('demo layer did not touch the run controls', boot.paused === false);

  /* ------------------------------------------------------------------ */
  /* 2 · Intro auto-advances to Go live                                  */
  /* ------------------------------------------------------------------ */
  const introAt = Date.now();
  await waitMode(page, 'golive', 5000);
  const introMs = Date.now() - introAt;
  // The badge / masks fade in over the 300ms transition; wait for the paint.
  await page.waitForFunction(
    () => Number(getComputedStyle(document.querySelector('.cs-demo-live')).opacity) > 0.9,
    null,
    { timeout: 1500 },
  );
  const live = await page.evaluate(() => ({
    demo: window.__cursorSwarm.getState().demo,
    liveOpacity: Number(getComputedStyle(document.querySelector('.cs-demo-live')).opacity),
    liveText: document.querySelector('.cs-demo-live-text')?.textContent ?? '',
    liveOn: document.querySelector('.cs-demo-live').classList.contains('is-on'),
    introVisible: document.querySelector('.cs-demo-intro').classList.contains('is-on'),
    scrimTransition: getComputedStyle(document.querySelector('.cs-demo-scrim')).transitionDuration,
  }));
  check(
    'golive shows the LIVE badge',
    live.demo.live.visible && live.liveText === 'LIVE' && live.liveOn && live.liveOpacity > 0.9,
    `opacity ${live.liveOpacity}`,
  );
  check('intro auto-advances to golive', live.demo.mode === 'golive' && introMs < 4000, `after ~${introMs}ms of polling`);
  check('intro cover is gone in golive', live.introVisible === false);
  check('mode transitions are 300ms', live.demo.transitionMs === 300 && /0\.3s/.test(live.scrimTransition), live.scrimTransition);

  /* ------------------------------------------------------------------ */
  /* 3 · A real batch, then Replay                                       */
  /* ------------------------------------------------------------------ */
  const preview = await apply([
    { id: 'demo-preview-1', kind: 'text', selector: '#watch-target', text: '导览随时可以打开。' },
  ]);
  const previewIds = ['demo-preview-1'];
  check('preview batch reached the page', preview.batchId && preview.clients >= 1, `${preview.batchId} · ${preview.clients} browser(s)`);
  await page.waitForFunction(
    (ids) => {
      const queue = window.__cursorSwarm.getState().queue;
      return ids.every((id) => {
        const task = queue.find((item) => item.id === id);
        return task && (task.status === 'done' || task.status === 'failed');
      });
    },
    previewIds,
    { timeout: 30_000 },
  );
  const textBeforeReplay = await pageTexts(page);

  await page.keyboard.press('d');
  await waitMode(page, 'replay', 3000);
  await page.waitForFunction(
    () => Number(getComputedStyle(document.querySelector('.cs-demo-scrim')).opacity) > 0.9,
    null,
    { timeout: 1200 },
  );
  const replay = await page.evaluate(() => ({
    demo: window.__cursorSwarm.getState().demo,
    items: document.querySelectorAll('.cs-demo-rp-item').length,
    cursors: document.querySelectorAll('.cs-demo-rp-cursor').length,
    boxes: document.querySelectorAll('.cs-demo-rp-box').length,
    scrim: Number(getComputedStyle(document.querySelector('.cs-demo-scrim')).opacity),
  }));
  check('D moves golive → replay', replay.demo.mode === 'replay');
  check('replay is running the last batch', replay.demo.replay.running && replay.demo.replay.ops >= 1, `batch ${replay.demo.replay.batchId} · ${replay.demo.replay.ops} op(s)`);
  check('replay paints a flying cursor and an outline', replay.items >= 1 && replay.cursors >= 1 && replay.boxes >= 1, `${replay.items} item · ${replay.cursors} cursor · ${replay.boxes} box`);
  check('replay scrim is visible', replay.scrim > 0.9, `opacity ${replay.scrim}`);

  /* ------------------------------------------------------------------ */
  /* 4 · Tour                                                            */
  /* ------------------------------------------------------------------ */
  await page.keyboard.press('d');
  await waitMode(page, 'tour', 3000);
  const textAfterReplay = await pageTexts(page);
  check(
    'replay never rewrites the real page',
    JSON.stringify(textBeforeReplay) === JSON.stringify(textAfterReplay),
    `hero "${textAfterReplay.heroTitle.slice(0, 24)}"`,
  );

  const tourStart = await page.evaluate(() => {
    const demo = window.__cursorSwarm.getState().demo;
    const card = document.querySelector('.cs-demo-card');
    const spot = document.querySelector('.cs-demo-spot');
    return {
      demo,
      cardOn: card?.classList.contains('is-on'),
      cardTitle: card?.querySelector('.cs-demo-card-title')?.textContent ?? '',
      cardBody: card?.querySelector('.cs-demo-card-body')?.textContent ?? '',
      cardCount: card?.querySelector('.cs-demo-card-count')?.textContent ?? '',
      spotWidth: spot ? spot.getBoundingClientRect().width : 0,
      nextLabel: card?.querySelector('.cs-demo-next')?.textContent ?? '',
    };
  });
  check('D moves replay → tour', tourStart.demo.mode === 'tour');
  check('tour exposes exactly four steps', tourStart.demo.tour.steps === 4 && tourStart.demo.tour.total === 4, `steps ${tourStart.demo.tour.steps}`);
  check('tour starts on step 1 / 4', tourStart.demo.tour.step === 0 && tourStart.cardCount === '1 / 4', tourStart.cardCount);
  check('tour card shows one i18n line per step', Boolean(tourStart.cardTitle && tourStart.cardBody), `"${tourStart.cardTitle}"`);
  check('tour highlight frames the HUD', tourStart.spotWidth > 60, `${Math.round(tourStart.spotWidth)}px wide`);
  check('tour card offers the next step', Boolean(tourStart.nextLabel), tourStart.nextLabel);

  /* Four distinct step titles as the card walks 1 → 4. */
  const titles = [tourStart.cardTitle];
  for (let i = 0; i < 3; i++) {
    await page.click('.cs-demo-next');
    await page.waitForFunction((expected) => window.__cursorSwarm.getState().demo.tour.step === expected, i + 1, { timeout: 2000 });
    titles.push((await page.evaluate(() => document.querySelector('.cs-demo-card-title')?.textContent ?? '')));
  }
  check(
    'Next walks all four distinct steps',
    titles.length === 4 && new Set(titles).size === 4,
    titles.join(' → '),
  );
  const lastStep = await page.evaluate(() => ({
    demo: window.__cursorSwarm.getState().demo,
    count: document.querySelector('.cs-demo-card-count')?.textContent ?? '',
    spot: document.querySelector('.cs-demo-spot')?.getBoundingClientRect().width ?? 0,
  }));
  check('tour ends on step 4 / 4', lastStep.demo.tour.step === 3 && lastStep.count === '4 / 4', lastStep.count);
  check('tour highlight is visible on the guide step', lastStep.spot > 40, `${Math.round(lastStep.spot)}px wide`);

  /* ------------------------------------------------------------------ */
  /* 5 · The editing pipeline runs inside a demo state                   */
  /* ------------------------------------------------------------------ */
  const TEXTS = [
    { id: 'demo-t1', sel: '#hero-title', text: '导览中依旧逐字改写' },
    { id: 'demo-t2', sel: '#hero-lede', text: '主链路没有被演示层挡住。' },
    { id: 'demo-t3', sel: '#panel-copy', text: '四条任务在导览里全部完成。' },
    { id: 'demo-t4', sel: '[data-sw-id="card-text"] .card__body', text: '回放只画残影，不改真实文字。' },
  ];
  const batch = await apply(TEXTS.map((entry) => ({ id: entry.id, kind: 'text', selector: entry.sel, text: entry.text })));
  const ids = TEXTS.map((entry) => entry.id);
  check('four text tasks were queued while touring', batch.ops === 4, `${batch.ops} op(s) · batch ${batch.batchId}`);

  const midRun = await page.evaluate(() => ({
    mode: window.__cursorSwarm.getState().demo.mode,
    queued: window.__cursorSwarm.getState().queue.filter((task) => task.status === 'queued' || task.status === 'running').length,
  }));
  check('tour is still the active mode while the queue works', midRun.mode === 'tour' && midRun.queued > 0, `${midRun.queued} in flight`);

  await page.screenshot({ path: 'test/artifacts/02-demo.png' });

  const settled = await page.waitForFunction(
    (taskIds) => {
      const queue = window.__cursorSwarm.getState().queue;
      return taskIds.every((id) => {
        const task = queue.find((item) => item.id === id);
        return task && (task.status === 'done' || task.status === 'failed');
      });
    },
    ids,
    { timeout: 45_000 },
  );
  check('queue settled while the tour stayed open', Boolean(settled), 'waitForFunction resolved');

  const afterTasks = await page.evaluate((taskIds) => {
    const state = window.__cursorSwarm.getState();
    const rows = taskIds.map((id) => state.queue.find((task) => task.id === id));
    return {
      demo: state.demo,
      paused: state.controls.paused,
      statuses: rows.map((task) => (task ? task.status : 'missing')),
      cursorIds: rows.map((task) => (task ? task.cursorId : null)),
      texts: {
        heroTitle: document.querySelector('#hero-title')?.textContent ?? '',
        lede: document.querySelector('#hero-lede')?.textContent ?? '',
        panel: document.querySelector('#panel-copy')?.textContent ?? '',
        card: document.querySelector('[data-sw-id="card-text"] .card__body')?.textContent ?? '',
      },
    };
  }, ids);
  check('all four tasks settled done', afterTasks.statuses.every((status) => status === 'done'), afterTasks.statuses.join(', '));
  check('real cursors did the work (main chain untouched)', afterTasks.cursorIds.every((value) => Boolean(value)), afterTasks.cursorIds.join(', '));
  check(
    'page text is the requested text',
    afterTasks.texts.heroTitle === TEXTS[0].text &&
      afterTasks.texts.lede === TEXTS[1].text &&
      afterTasks.texts.panel === TEXTS[2].text &&
      afterTasks.texts.card === TEXTS[3].text,
    `"${afterTasks.texts.heroTitle}" · "${afterTasks.texts.panel}"`,
  );
  check('tour never paused the scheduler', afterTasks.paused === false);
  check('mode stayed tour until Esc', afterTasks.demo.mode === 'tour');

  /* Esc leaves the tour for golive. */
  await page.keyboard.press('Escape');
  await waitMode(page, 'golive', 3000);
  const escaped = await page.evaluate(() => ({
    demo: window.__cursorSwarm.getState().demo,
    cardOn: document.querySelector('.cs-demo-card').classList.contains('is-on'),
    tourSpotOn: document.querySelector('.cs-demo-spot').classList.contains('is-on'),
    liveOpacity: Number(getComputedStyle(document.querySelector('.cs-demo-live')).opacity),
  }));
  check('Esc exits the tour back to golive', escaped.demo.mode === 'golive' && escaped.cardOn === false && escaped.tourSpotOn === false);
  // The badge fades in over the same 300ms transition.
  await page.waitForFunction(
    () => Number(getComputedStyle(document.querySelector('.cs-demo-live')).opacity) > 0.9,
    null,
    { timeout: 1200 },
  );
  const liveBack = await page.evaluate(() => Number(getComputedStyle(document.querySelector('.cs-demo-live')).opacity));
  check('LIVE comes back after Esc', liveBack > 0.9, `opacity ${liveBack}`);

  /* ------------------------------------------------------------------ */
  /* 6 · Mode order                                                      */
  /* ------------------------------------------------------------------ */
  // One recorder tick after the last transition, then read the sequence.
  await page.waitForTimeout(160);
  const modes = await page.evaluate(() => {
    clearInterval(window.__demoTimer);
    return window.__demoModes;
  });
  check(
    'mode order is intro → golive → replay → tour → golive',
    JSON.stringify(modes) === JSON.stringify(['intro', 'golive', 'replay', 'tour', 'golive']),
    modes.join(' → '),
  );

  /* ------------------------------------------------------------------ */
  /* 7 · i18n dock + click-to-skip on the English page                   */
  /* ------------------------------------------------------------------ */
  const zhLabels = boot.buttons.map((button) => button.label);
  const zhSub = boot.introSub;
  const second = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  second.on('pageerror', (error) => pageErrors.push(error.message));
  second.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  await openPage(second, EN_URL);
  const en = await second.evaluate(() => ({
    labels: Array.from(document.querySelectorAll('.cs-hud .cs-demo-btn')).map((button) => ({
      text: button.textContent,
      aria: button.getAttribute('aria-label'),
      title: button.getAttribute('title'),
    })),
    sub: document.querySelector('.cs-demo-sub')?.textContent ?? '',
    hint: document.querySelector('.cs-demo-hint-text')?.textContent ?? '',
    mode: window.__cursorSwarm.getState().demo.mode,
  }));
  check(
    'English page paints its own dock labels',
    en.labels.length === 4 &&
      en.labels.every((entry) => entry.text && entry.text === entry.aria && entry.text === entry.title) &&
      en.labels.every((entry) => !zhLabels.includes(entry.text)),
    en.labels.map((entry) => entry.text).join(' '),
  );
  check('English intro copy differs from Chinese', en.sub && en.sub !== zhSub, `"${en.sub}"`);
  check('English hint is translated', Boolean(en.hint));

  await second.mouse.click(640, 320);
  await second.waitForFunction(
    () => {
      const demo = window.__cursorSwarm.getState().demo;
      return demo.mode === 'golive' && demo.intro.skipped === true;
    },
    null,
    { timeout: 3000 },
  );
  const skipped = await second.evaluate(() => window.__cursorSwarm.getState().demo);
  check('clicking the intro skips it to golive', skipped.mode === 'golive' && skipped.intro.skipped === true);
  await second.close();

  /* ------------------------------------------------------------------ */
  /* 7b · D skips the intro; an empty replay returns to golive on its own */
  /* ------------------------------------------------------------------ */
  const third = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  third.on('pageerror', (error) => pageErrors.push(error.message));
  third.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  await openPage(third, ZH_URL);
  const introMode = await third.evaluate(() => window.__cursorSwarm.getState().demo.mode);
  await third.keyboard.press('d');
  await third.waitForFunction(
    () => {
      const demo = window.__cursorSwarm.getState().demo;
      return demo.mode === 'golive' && demo.intro.skipped === true;
    },
    null,
    { timeout: 3000 },
  );
  check('D skips the intro to golive', introMode === 'intro', `was ${introMode}`);

  await third.keyboard.press('d');
  await third.waitForFunction(() => window.__cursorSwarm.getState().demo.mode === 'replay', null, { timeout: 3000 });
  const emptyReplay = await third.evaluate(() => ({
    note: document.querySelector('.cs-demo-rp-note')?.textContent ?? '',
    ops: window.__cursorSwarm.getState().demo.replay.ops,
    items: document.querySelectorAll('.cs-demo-rp-item').length,
  }));
  check('a page with no batch replays an empty note', emptyReplay.note && emptyReplay.ops === 0 && emptyReplay.items === 0, `"${emptyReplay.note}"`);

  await third.waitForFunction(() => window.__cursorSwarm.getState().demo.mode === 'golive', null, { timeout: 4000 });
  const replayedHome = await third.evaluate(() => window.__cursorSwarm.getState().demo);
  check(
    'replay returns to golive on its own',
    replayedHome.mode === 'golive' &&
      replayedHome.history.join(',') === 'intro,golive,replay,golive',
    replayedHome.history.join(' → '),
  );
  await third.close();

  /* ------------------------------------------------------------------ */
  /* 8 · Errors                                                          */
  /* ------------------------------------------------------------------ */
  const failed = await page.evaluate(
    (taskIds) => window.__cursorSwarm.getState().queue.filter((task) => taskIds.includes(task.id) && task.status === 'failed').length,
    ids,
  );
  check('no task failed during the run', failed === 0);
  check('no page errors', pageErrors.length === 0, pageErrors.join(' | '));
  check('no console errors', consoleErrors.length === 0, consoleErrors.join(' | '));

  if (failures.length) {
    console.error(`\nDEMO LIFECYCLE E2E FAILED · ${failures.length} check(s): ${failures.join(', ')}`);
    process.exitCode = 1;
  } else {
    console.log('\nDEMO LIFECYCLE E2E PASSED');
  }
} catch (error) {
  console.error(`DEMO LIFECYCLE E2E ERROR · ${error?.message || error}`);
  for (const child of [vite, server]) {
    if (child?.exit?.logs?.length) {
      console.error(`\n--- ${child.exit.logPath} (first error ±20 lines) ---`);
      console.error(firstErrorContext(child.exit.logs.join('')));
    }
  }
  process.exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => undefined);
  stopChild(vite);
  stopChild(server);
}
