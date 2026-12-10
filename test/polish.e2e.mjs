/**
 * Module 13 · 观感收尾 E2E.
 *
 * Four acceptance groups:
 *   1. action sub-label on the cursor (typing / drawing / deleting / moving /
 *      styling, hidden while idle, zh ⇄ en);
 *   2. ruler fade (opaque while active, 0.35 after 3s silence, back on scroll);
 *   3. master-volume slider (drag → masterGain, persisted, disabled while muted);
 *   4. 48-cursor frame budget (frameAvg ≤ 20ms under 48 cursors + ≥20 tasks,
 *      with off-viewport culls actually happening).
 */
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { platform } from 'node:os';
import { chromium } from 'playwright-core';

const BASE = 'http://127.0.0.1:5173';
const API = 'http://127.0.0.1:4571';
const EN_URL = `${BASE}/?lang=en`;
const ZH_URL = `${BASE}/?lang=zh`;

const BENCH_SIZE = 48;
/** 30 code points per target: ~1.8s of typing, eight waves keep the backlog deep. */
const BENCH_TEXT = '帧预算探针'.repeat(6);
/** A short paragraph for the label probes. */
const LABEL_TEXT = '观感收尾：动作副标签跟着任务类型走，标尺在空闲时淡下去，声音滑杆即时改主音量。';
const VOLUME_KEY = 'cursor-swarm:volume';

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
      'C:\\Program Files\\Microsoft Edge\\Application\\msedge.exe',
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

async function waitForIdle(page, timeout = 60_000) {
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
  await page.waitForTimeout(500);
}

/** Everything the label check needs, from one cursor's DOM + state. */
async function sampleLabel(page, taskId) {
  return page.evaluate((id) => {
    const state = window.__cursorSwarm.getState();
    const cursor = state.cursors.find((c) => c.taskId === id);
    if (!cursor) return { missing: true };
    const el = document.querySelector(`[data-cursor-id="${cursor.id}"]`);
    if (!el) return { missing: true, cursorId: cursor.id };
    const actionEl = el.querySelector('.cs-cursor-action');
    const nameEl = el.querySelector('.cs-cursor-name');
    const labelEl = el.querySelector('.cs-cursor-label');
    const aStyle = actionEl ? getComputedStyle(actionEl) : null;
    const lStyle = labelEl ? getComputedStyle(labelEl) : null;
    return {
      cursorId: cursor.id,
      action: cursor.action,
      actionText: (actionEl?.textContent || '').trim(),
      actionDisplay: aStyle ? aStyle.display : 'missing',
      actionFontSize: aStyle ? aStyle.fontSize : '',
      actionColor: aStyle ? aStyle.color : '',
      nameText: (nameEl?.textContent || '').trim(),
      labelColor: lStyle ? lStyle.color : '',
      labelRadius: lStyle ? lStyle.borderTopLeftRadius : '',
    };
  }, taskId);
}

/** Poll until the cursor working on `taskId` reports `expected`, else return last. */
async function waitForAction(page, taskId, expected, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  let last = { missing: true };
  while (Date.now() < deadline) {
    last = await sampleLabel(page, taskId);
    if (!last.missing && last.action === expected && last.actionText) return last;
    await page.waitForTimeout(60);
  }
  return last;
}

/** Every cursor's second label line while nothing runs. */
async function idleActionLines(page) {
  return page.evaluate(() => {
    const state = window.__cursorSwarm.getState();
    return {
      actions: state.cursors.map((cursor) => cursor.action),
      lines: Array.from(document.querySelectorAll('.cs-cursor')).map((el) => {
        const actionEl = el.querySelector('.cs-cursor-action');
        const style = actionEl ? getComputedStyle(actionEl) : null;
        return {
          id: el.dataset.cursorId,
          text: (actionEl?.textContent || '').trim(),
          display: style ? style.display : 'missing',
          height: actionEl ? Math.round(actionEl.getBoundingClientRect().height) : -1,
        };
      }),
      running: state.controls.runningCount,
      busy: state.cursors.filter((cursor) => cursor.action !== null).map((cursor) => `${cursor.id}:${cursor.action}:${cursor.taskId || '-'}`),
      queue: state.queue.filter((task) => task.status === 'running' || task.status === 'queued').map((task) => `${task.id}:${task.status}`),
    };
  });
}

/** Ruler opacity + the fade state behind it, in one sample. */
async function rulerOpacity(page) {
  return page.evaluate(() => {
    const state = window.__cursorSwarm.getState();
    return {
      opacity: Number(getComputedStyle(document.querySelector('.cs-rulers')).opacity),
      fade: state.workspace.fade,
      running: state.queue.filter((task) => task.status === 'running').map((task) => `${task.id}:${task.kind}`),
    };
  });
}

/**
 * Wait for a genuinely clean idle window and return the label sample taken in
 * it. The local service also fans out file-watcher batches from the demo app,
 * so a stray `create` can land at any moment; that is not this module's
 * behaviour to assert, and the sample is retried until the page is really idle.
 */
async function cleanIdleLabels(page, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  let last = await idleActionLines(page);
  while (Date.now() < deadline) {
    if (last.running === 0 && last.queue.length === 0 && last.actions.every((action) => action === null)) return last;
    await page.waitForTimeout(120);
    last = await idleActionLines(page);
  }
  return last;
}

/** Poll `rulerOpacity` until the fade settles at 0.35 inside an idle window. */
async function waitForFadedRulers(page, attempts = 4) {
  let last = await rulerOpacity(page);
  for (let attempt = 0; attempt < attempts; attempt++) {
    await page.waitForFunction(
      () => {
        const state = window.__cursorSwarm.getState();
        return state.controls.runningCount === 0 && state.controls.queuedCount === 0;
      },
      null,
      { timeout: 30_000 },
    );
    await page.waitForTimeout(3_500);
    last = await rulerOpacity(page);
    if (last.opacity <= 0.4 && last.fade.target === 0.35 && last.running.length === 0) return last;
  }
  return last;
}

await mkdir('test/artifacts', { recursive: true });

let browserPath;
try {
  browserPath = resolveBrowser();
} catch (error) {
  console.error(`POLISH E2E ENVIRONMENT ERROR · ${error.message}`);
  process.exit(1);
}

try {
  const health = await fetch(`${API}/health`);
  if (!health.ok) throw new Error(`health returned ${health.status}`);
} catch (error) {
  console.error(
    `POLISH E2E ENVIRONMENT ERROR · local service ${API} is not reachable (${error.message}). ` +
      'Start it with `npm run dev` first.',
  );
  process.exit(1);
}

const browser = await chromium.launch({ executablePath: browserPath, headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const pageErrors = [];
page.on('pageerror', (error) => pageErrors.push(error.message));

try {
  await openDemo(page, EN_URL);
  await waitForIdle(page);

  /* ------------------------------------------------------------------ */
  /* 1 · action sub-label follows the task kind                          */
  /* ------------------------------------------------------------------ */
  const idleLabels = await idleActionLines(page);
  check(
    '1: idle cursors carry no action line',
    idleLabels.running === 0 &&
      idleLabels.actions.every((action) => action === null) &&
      idleLabels.lines.every((line) => line.display === 'none' && line.text === '' && line.height <= 0),
    `${idleLabels.lines.length} cursor(s) · actions ${JSON.stringify(idleLabels.actions.slice(0, 4))}`,
  );

  await apply([{ id: 'polish-label-text', kind: 'text', selector: '#hero-lede', text: LABEL_TEXT }]);
  await page.waitForFunction(
    () => window.__cursorSwarm.getState().events.some((event) => event.type === 'assign' && event.taskId === 'polish-label-text'),
    null,
    { timeout: 10_000 },
  );
  const typing = await waitForAction(page, 'polish-label-text', 'typing');
  check('1: text task → action "typing"', typing.action === 'typing' && typing.actionText === 'typing', `action ${typing.action} · "${typing.actionText}"`);
  check('1: second line is 9px translucent white', typing.actionFontSize === '9px' && /rgba\(255, 255, 255/.test(typing.actionColor), `${typing.actionFontSize} ${typing.actionColor}`);
  check(
    '1: label keeps white text + 2px radius, name on the first line',
    typing.labelColor === 'rgb(255, 255, 255)' && typing.labelRadius === '2px' && Boolean(typing.nameText),
    `${typing.labelColor} · ${typing.labelRadius} · "${typing.nameText}"`,
  );
  await waitForTask(page, 'polish-label-text', 40_000);

  await apply([
    {
      id: 'polish-label-create',
      kind: 'create',
      parentSelector: '#grid',
      index: 4,
      html: '<article class="card" data-sw-id="polish-card"><h3>Polish</h3><p>观感收尾卡片</p></article>',
      selector: '[data-sw-id="polish-card"]',
    },
  ]);
  await page.waitForFunction(
    () => window.__cursorSwarm.getState().events.some((event) => event.type === 'assign' && event.taskId === 'polish-label-create'),
    null,
    { timeout: 10_000 },
  );
  const drawing = await waitForAction(page, 'polish-label-create', 'drawing');
  check('1: create task → action "drawing"', drawing.action === 'drawing' && drawing.actionText === 'drawing', `action ${drawing.action} · "${drawing.actionText}"`);
  await waitForTask(page, 'polish-label-create', 40_000);

  await apply([
    { id: 'polish-label-delete', kind: 'delete', selector: '[data-sw-id="polish-card"]', parentSelector: '#grid' },
  ]);
  await page.waitForFunction(
    () => window.__cursorSwarm.getState().events.some((event) => event.type === 'assign' && event.taskId === 'polish-label-delete'),
    null,
    { timeout: 10_000 },
  );
  const deleting = await waitForAction(page, 'polish-label-delete', 'deleting');
  check('1: delete task → action "deleting"', deleting.action === 'deleting' && deleting.actionText === 'deleting', `action ${deleting.action} · "${deleting.actionText}"`);
  await waitForTask(page, 'polish-label-delete', 40_000);

  await apply([
    {
      id: 'polish-label-move',
      kind: 'move',
      selector: '[data-sw-id="card-ops"]',
      fromParentSelector: '#grid',
      parentSelector: '#hero',
      index: 1,
    },
  ]);
  await page.waitForFunction(
    () => window.__cursorSwarm.getState().events.some((event) => event.type === 'assign' && event.taskId === 'polish-label-move'),
    null,
    { timeout: 10_000 },
  );
  const moving = await waitForAction(page, 'polish-label-move', 'moving');
  check('1: move task → action "moving"', moving.action === 'moving' && moving.actionText === 'moving', `action ${moving.action} · "${moving.actionText}"`);
  await waitForTask(page, 'polish-label-move', 40_000);

  await apply([
    {
      id: 'polish-label-move-back',
      kind: 'move',
      selector: '[data-sw-id="card-ops"]',
      fromParentSelector: '#hero',
      parentSelector: '#grid',
      index: 3,
    },
  ]);
  await waitForTask(page, 'polish-label-move-back', 40_000);

  const swatchBefore = await page.evaluate(() => getComputedStyle(document.querySelector('#swatch')).backgroundColor);
  await apply([
    {
      id: 'polish-label-style',
      kind: 'style',
      selector: '#swatch',
      changes: [{ prop: 'background-color', before: swatchBefore, after: 'rgb(20, 174, 92)' }],
    },
  ]);
  await page.waitForFunction(
    () => window.__cursorSwarm.getState().events.some((event) => event.type === 'assign' && event.taskId === 'polish-label-style'),
    null,
    { timeout: 10_000 },
  );
  const styling = await waitForAction(page, 'polish-label-style', 'styling');
  check('1: style task → action "styling"', styling.action === 'styling' && styling.actionText === 'styling', `action ${styling.action} · "${styling.actionText}"`);
  await waitForTask(page, 'polish-label-style', 40_000);

  await waitForIdle(page);
  await page.waitForTimeout(200);
  const settledLabels = await cleanIdleLabels(page);
  check(
    '1: back to idle → the second line disappears again',
    settledLabels.actions.every((action) => action === null) &&
      settledLabels.lines.every((line) => line.display === 'none' && line.text === ''),
    `${settledLabels.lines.length} cursor(s) · busy ${JSON.stringify(settledLabels.busy)} · running ${JSON.stringify(settledLabels.queue)} · ` +
      JSON.stringify(settledLabels.lines.filter((line) => line.display !== 'none' || line.text !== '')),
  );

  /* ------------------------------------------------------------------ */
  /* 2 · ruler fade                                                     */
  /* ------------------------------------------------------------------ */
  await apply([{ id: 'polish-fade-run', kind: 'text', selector: '#panel-copy', text: LABEL_TEXT }]);
  await page.waitForFunction(
    () => window.__cursorSwarm.getState().events.some((event) => event.type === 'assign' && event.taskId === 'polish-fade-run'),
    null,
    { timeout: 10_000 },
  );
  await page.waitForTimeout(250);
  const activeRuler = await rulerOpacity(page);
  check('2: rulers fully opaque while a task runs', activeRuler.opacity >= 0.95, `opacity ${activeRuler.opacity} · ${JSON.stringify(activeRuler.fade)}`);
  await waitForTask(page, 'polish-fade-run', 40_000);
  await waitForIdle(page);

  // No pointer, no key, no scroll for 3.5s: the rulers must dim to 0.35.
  const idleRuler = await waitForFadedRulers(page);
  check(
    '2: 3.5s of silence fades the rulers to 0.35',
    idleRuler.opacity <= 0.4 && idleRuler.opacity > 0.2,
    `opacity ${idleRuler.opacity} · ${JSON.stringify(idleRuler.fade)} · running ${JSON.stringify(idleRuler.running)}`,
  );
  check('2: rulers stay readable at 35%', idleRuler.fade.target === 0.35, JSON.stringify(idleRuler.fade));

  // A scroll counts as input; the 300ms transition must finish inside 300ms.
  const scrollY = await page.evaluate(() => {
    window.scrollTo(0, 320);
    return window.scrollY;
  });
  await page.waitForTimeout(300);
  const restoredRuler = await rulerOpacity(page);
  check(
    '2: a scroll restores full opacity within 300ms',
    scrollY > 0 && restoredRuler.opacity >= 0.95,
    `scrollY ${scrollY} · opacity ${restoredRuler.opacity} after 300ms`,
  );

  /* ------------------------------------------------------------------ */
  /* 3 · master-volume slider                                           */
  /* ------------------------------------------------------------------ */
  const volumeIdle = await page.evaluate((key) => {
    const el = document.querySelector('.cs-hud-volume');
    const rect = el ? el.getBoundingClientRect() : null;
    const state = window.__cursorSwarm.getState();
    return {
      found: Boolean(el),
      type: el ? el.type : '',
      width: rect ? Math.round(rect.width) : -1,
      height: rect ? Math.round(rect.height) : -1,
      min: el ? el.min : '',
      max: el ? el.max : '',
      value: el ? el.value : '',
      disabled: el ? el.disabled : null,
      aria: el ? el.getAttribute('aria-label') : '',
      nextToSound: el ? el.previousElementSibling?.dataset.action : '',
      sfx: state.sfx,
      hud: state.hud,
      stored: window.localStorage.getItem(key),
    };
  }, VOLUME_KEY);
  check('3: 56px horizontal slider next to the sound button', volumeIdle.found && volumeIdle.width === 56 && volumeIdle.type === 'range' && volumeIdle.nextToSound === 'sound', `${volumeIdle.width}×${volumeIdle.height} ${volumeIdle.type} after "${volumeIdle.nextToSound}"`);
  check('3: slider spans 0-100 and defaults to 70', volumeIdle.min === '0' && volumeIdle.max === '100' && volumeIdle.value === '70', `${volumeIdle.min}-${volumeIdle.max} · ${volumeIdle.value}`);
  check('3: localized aria label + disabled while muted', volumeIdle.aria === 'Volume' && volumeIdle.disabled === true, `"${volumeIdle.aria}" · disabled ${volumeIdle.disabled}`);
  check('3: master gain starts at 0.7', Math.abs(volumeIdle.sfx.masterGain - 0.7) < 0.001, `masterGain ${volumeIdle.sfx.masterGain}`);

  await page.click('.cs-hud [data-action="sound"]');
  await page.waitForTimeout(150);
  const volumeOn = await page.evaluate(() => ({
    disabled: document.querySelector('.cs-hud-volume').disabled,
    sfx: window.__cursorSwarm.getState().sfx,
  }));
  check('3: sound on → slider enabled and the graph exists', volumeOn.disabled === false && volumeOn.sfx.audioCreated === true && Math.abs(volumeOn.sfx.masterGain - 0.7) < 0.001, `masterGain ${volumeOn.sfx.masterGain}`);

  // A real drag: press the thumb at 70%, drag left toward 30%.
  const track = await page.locator('.cs-hud-volume').boundingBox();
  const THUMB = 12;
  const thumbX = (percent) => track.x + THUMB / 2 + (percent / 100) * (track.width - THUMB);
  const midY = track.y + track.height / 2;
  await page.mouse.move(thumbX(70), midY);
  await page.mouse.down();
  for (const percent of [60, 50, 40, 30]) await page.mouse.move(thumbX(percent), midY, { steps: 3 });
  await page.mouse.up();
  await page.waitForTimeout(150);
  const dragged = await page.evaluate((key) => ({
    value: Number(document.querySelector('.cs-hud-volume').value),
    sfx: window.__cursorSwarm.getState().sfx,
    stored: window.localStorage.getItem(key),
  }), VOLUME_KEY);
  check(
    '3: dragging the slider moves masterGain with it',
    dragged.value >= 25 && dragged.value <= 35 && Math.abs(dragged.sfx.masterGain - dragged.value / 100) < 0.001,
    `slider ${dragged.value} · masterGain ${dragged.sfx.masterGain}`,
  );

  // Exact 30 through the same `input` path the drag uses, then confirm storage.
  const exact = await page.evaluate((key) => {
    const el = document.querySelector('.cs-hud-volume');
    el.value = '30';
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return { stored: window.localStorage.getItem(key), sfx: window.__cursorSwarm.getState().sfx };
  }, VOLUME_KEY);
  await page.waitForTimeout(120);
  const exactReported = await page.evaluate(() => window.__cursorSwarm.getState().sfx);
  check('3: masterGain 0.7 → 0.3', Math.abs(exact.sfx.masterGain - 0.3) < 0.002, `masterGain ${exact.sfx.masterGain}`);
  check('3: value persisted to localStorage', exact.stored === '30' && exactReported.volume === 0.3, `stored "${exact.stored}" · volume ${exactReported.volume}`);

  await page.click('.cs-hud [data-action="sound"]');
  await page.waitForTimeout(150);
  const muted = await page.evaluate(() => ({
    disabled: document.querySelector('.cs-hud-volume').disabled,
    sound: window.__cursorSwarm.getState().hud.sound,
  }));
  check('3: muting disables the slider again', muted.sound === false && muted.disabled === true, `disabled ${muted.disabled}`);

  /* ------------------------------------------------------------------ */
  /* 4 · 48 cursors + 20 tasks inside the frame budget                  */
  /* ------------------------------------------------------------------ */
  await page.evaluate(() => window.scrollTo(0, 0));
  const benchSelectors = await page.evaluate((n) => window.__cursorSwarm.enqueueBench(n), BENCH_SIZE);
  check('4: enqueueBench(48) produced 48 distinct targets', Array.isArray(benchSelectors) && benchSelectors.length === BENCH_SIZE && new Set(benchSelectors).size === BENCH_SIZE, `${benchSelectors.length} selector(s)`);

  // 20 targets (one task each) + a deep backlog: exactly the "48 cursors +
  // 20 tasks" load the budget is written against. `want` only reaches the 48
  // cap while `floor(backlog / 2)` stays above 40, so queue eight waves.
  const targets = benchSelectors.slice(0, 20);
  const wave = (tag) =>
    targets.map((selector, index) => ({
      id: `polish-${tag}-${index}`,
      kind: 'text',
      selector,
      text: BENCH_TEXT,
    }));
  const waveTags = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  const startedAt = Date.now();
  for (const tag of waveTags) await apply(wave(tag));

  await page.waitForFunction(
    () => {
      const state = window.__cursorSwarm.getState();
      return state.controls.runningCount >= 18 && state.controls.queuedCount >= 80;
    },
    null,
    { timeout: 20_000 },
  );
  // Let the pool finish spawning (one agent per 35ms) and the rolling window
  // fill with *loaded* frames before the 3s sample starts.
  await page.waitForTimeout(1_500);

  const samples = [];
  let shotTaken = false;
  const sampleStart = Date.now();
  for (let i = 0; i < 25; i++) {
    const sample = await page.evaluate(() => {
      const state = window.__cursorSwarm.getState();
      return {
        perf: state.perf,
        running: state.controls.runningCount,
        queued: state.controls.queuedCount,
        offscreen: state.cursors.filter((cursor) => cursor.screenX < -300 || cursor.screenX > innerWidth + 300 || cursor.screenY < -300 || cursor.screenY > innerHeight + 300).length,
      };
    });
    samples.push(sample);
    if (!shotTaken && sample.perf.cursors >= 44 && sample.running >= 18) {
      await page.screenshot({ path: 'test/artifacts/13-polish.png' });
      shotTaken = true;
    }
    // Jump the page away from the flock: working cursors left >300px outside
    // the viewport must be culled from the DOM (physics keeps running).
    if (i === 6) await page.evaluate(() => window.scrollTo(0, 0));
    if (i === 12) await page.evaluate(() => window.scrollTo(0, 900));
    await page.waitForTimeout(120);
  }
  if (!shotTaken) await page.screenshot({ path: 'test/artifacts/13-polish.png' });

  const last = samples[samples.length - 1];
  const sampledSeconds = (Date.now() - sampleStart) / 1000;
  const frameAvgs = samples.map((sample) => sample.perf.frameAvg);
  const meanFrame = frameAvgs.reduce((sum, value) => sum + value, 0) / frameAvgs.length;
  const maxFrame = Math.max(...frameAvgs);
  const maxCursors = Math.max(...samples.map((sample) => sample.perf.cursors));
  const maxRunning = Math.max(...samples.map((sample) => sample.running));
  const finalSkipped = last.perf.skipped;
  const peakOffscreen = Math.max(...samples.map((sample) => sample.offscreen));

  check(
    '4: perf exposes exactly { frameAvg, skipped, cursors }',
    typeof last.perf.frameAvg === 'number' &&
      typeof last.perf.skipped === 'number' &&
      typeof last.perf.cursors === 'number' &&
      Object.keys(last.perf).sort().join(',') === 'cursors,frameAvg,skipped',
    JSON.stringify(last.perf),
  );
  check(
    '4: the pool reaches the 48-cursor cap',
    maxCursors >= 48,
    `peak ${maxCursors} live cursor(s) (cap 48 + agents still flying out)`,
  );
  check('4: at least 20 tasks ran concurrently', maxRunning >= 20, `peak ${maxRunning} running task(s)`);
  check(
    '4: a 3s window of 48 cursors + 20 tasks stays ≤ 20ms average frame',
    sampledSeconds >= 3 &&
      meanFrame <= 20 &&
      last.perf.frameAvg <= 20,
    `${sampledSeconds.toFixed(1)}s sampled · mean ${meanFrame.toFixed(2)}ms · last ${last.perf.frameAvg}ms · worst sample ${maxFrame.toFixed(2)}ms`,
  );
  check(
    '4: off-viewport cursors are culled (skipped > 0)',
    finalSkipped > 0 && peakOffscreen > 0,
    `${finalSkipped} culled frame(s) · ${peakOffscreen} off-screen cursor(s) sampled`,
  );
  console.log(
    `INFO  4 · frame samples (ms): ${frameAvgs.map((value) => value.toFixed(1)).join(', ')}`,
  );

  // Drain the bench so the zh pass starts from a settled page.
  await waitForIdle(page, 180_000);
  const benchDone = await page.evaluate((tags) => {
    const state = window.__cursorSwarm.getState();
    const prefix = tags.map((tag) => `polish-${tag}-`);
    const bench = state.queue.filter((task) => prefix.some((p) => String(task.id).startsWith(p)));
    return {
      total: bench.length,
      failed: bench.filter((task) => task.status === 'failed').length,
      done: bench.filter((task) => task.status === 'done').length,
    };
  }, waveTags);
  check(
    `4: all ${waveTags.length * 20} bench tasks finished done`,
    benchDone.done === waveTags.length * 20 && benchDone.failed === 0,
    `${benchDone.done}/${waveTags.length * 20} done · ${benchDone.failed} failed`,
  );
  console.log(`INFO  4 · bench drained in ${Date.now() - startedAt}ms`);

  /* ------------------------------------------------------------------ */
  /* 5 · zh / en: label text, slider aria, persisted volume             */
  /* ------------------------------------------------------------------ */
  await openDemo(page, ZH_URL);
  const zhVolume = await page.evaluate((key) => ({
    aria: document.querySelector('.cs-hud-volume')?.getAttribute('aria-label') || '',
    value: document.querySelector('.cs-hud-volume')?.value || '',
    disabled: document.querySelector('.cs-hud-volume')?.disabled ?? null,
    sfx: window.__cursorSwarm.getState().sfx,
    stored: window.localStorage.getItem(key),
  }), VOLUME_KEY);
  check('5: zh slider aria label is 音量', zhVolume.aria === '音量', `"${zhVolume.aria}"`);
  check(
    '5: volume survives the reload (30 → master 0.3)',
    zhVolume.value === '30' && Math.abs(zhVolume.sfx.masterGain - 0.3) < 0.002 && zhVolume.stored === '30',
    `slider ${zhVolume.value} · masterGain ${zhVolume.sfx.masterGain} · stored "${zhVolume.stored}"`,
  );

  await apply([{ id: 'polish-zh-text', kind: 'text', selector: '#hero-lede', text: LABEL_TEXT }]);
  await page.waitForFunction(
    () => window.__cursorSwarm.getState().events.some((event) => event.type === 'assign' && event.taskId === 'polish-zh-text'),
    null,
    { timeout: 10_000 },
  );
  const zhTyping = await waitForAction(page, 'polish-zh-text', 'typing');
  check('5: zh text task → action "打字"', zhTyping.action === 'typing' && zhTyping.actionText === '打字', `"${zhTyping.actionText}"`);
  await waitForTask(page, 'polish-zh-text', 40_000);

  await apply([
    {
      id: 'polish-zh-create',
      kind: 'create',
      parentSelector: '#grid',
      index: 4,
      html: '<article class="card" data-sw-id="polish-card-zh"><h3>Polish</h3><p>观感收尾卡片</p></article>',
      selector: '[data-sw-id="polish-card-zh"]',
    },
  ]);
  await page.waitForFunction(
    () => window.__cursorSwarm.getState().events.some((event) => event.type === 'assign' && event.taskId === 'polish-zh-create'),
    null,
    { timeout: 10_000 },
  );
  const zhDrawing = await waitForAction(page, 'polish-zh-create', 'drawing');
  check('5: zh create task → action "画框"', zhDrawing.action === 'drawing' && zhDrawing.actionText === '画框', `"${zhDrawing.actionText}"`);
  await waitForTask(page, 'polish-zh-create', 40_000);

  await apply([
    { id: 'polish-zh-delete', kind: 'delete', selector: '[data-sw-id="polish-card-zh"]', parentSelector: '#grid' },
  ]);
  await page.waitForFunction(
    () => window.__cursorSwarm.getState().events.some((event) => event.type === 'assign' && event.taskId === 'polish-zh-delete'),
    null,
    { timeout: 10_000 },
  );
  const zhDeleting = await waitForAction(page, 'polish-zh-delete', 'deleting');
  check('5: zh delete task → action "删除"', zhDeleting.action === 'deleting' && zhDeleting.actionText === '删除', `"${zhDeleting.actionText}"`);
  await waitForTask(page, 'polish-zh-delete', 40_000);
  await waitForIdle(page, 120_000);

  /* ------------------------------------------------------------------ */
  /* Errors                                                             */
  /* ------------------------------------------------------------------ */
  const realPageErrors = pageErrors.filter((message) => !message.includes('favicon'));
  check('no page errors', realPageErrors.length === 0, realPageErrors.join(' | '));
} finally {
  await browser.close();
}

console.log('');
if (failures.length) {
  console.error(`POLISH E2E FAILED · ${failures.length} check(s): ${failures.join(', ')}`);
  process.exit(1);
}
console.log('POLISH E2E PASSED · all acceptance checks');
