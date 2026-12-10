import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const PAGE_URL = 'http://127.0.0.1:5184/';
const URL = `${PAGE_URL}?lang=zh`;
const API = 'http://127.0.0.1:4584';
const TSX = 'test/fixtures/react-app/src/App.tsx';
const TSX_REL = 'src/App.tsx';
const TSX_CLI = 'node_modules/tsx/dist/cli.mjs';
const VITE_CLI = 'node_modules/vite/bin/vite.js';
const FIXTURE_CONFIG = 'test/fixtures/react-app/vite.config.ts';

/* Self-hosting: this suite runs on its own ports (4584 service / 5184 fixture). */
const spawned = [];

function spawnDetached(args, extraEnv = {}) {
  const child = spawn(process.execPath, args, {
    cwd: process.cwd(),
    stdio: 'ignore',
    env: { ...process.env, ...extraEnv },
  });
  spawned.push(child);
  return child;
}

async function reachable(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

async function ensureService() {
  if (await reachable(`${API}/health`, 600)) {
    console.log('reusing the local service already listening on :4584');
    return;
  }
  console.log('starting the local service on :4584 ...');
  spawnDetached([TSX_CLI, 'server/index.ts'], { SWARM_PORT: '4584', SWARM_HOST: '127.0.0.1' });
  if (!(await reachable(`${API}/health`, 25_000))) throw new Error('local service did not come up on :4584');
}

async function ensureFixture() {
  if (await reachable(PAGE_URL, 600)) {
    console.log('reusing the React fixture dev server already listening on :5184');
    return;
  }
  console.log('starting the React fixture dev server on :5184 ...');
  spawnDetached([VITE_CLI, '--config', FIXTURE_CONFIG]);
  if (!(await reachable(PAGE_URL, 45_000))) throw new Error('React fixture did not come up on :5184');
}

function stopSpawned() {
  for (const child of spawned) {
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
  spawned.length = 0;
}

const failures = [];
function check(name, condition, detail = '') {
  const ok = Boolean(condition);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` · ${detail}` : ''}`);
  if (!ok) failures.push(name);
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

async function health() {
  return fetch(`${API}/health`).then((response) => response.json());
}

const waitIdle = (page) =>
  page.waitForFunction(
    () => window.__cursorSwarm.getState().queue.every((t) => t.status === 'done' || t.status === 'failed'),
    null,
    { timeout: 40_000 },
  );

const textOf = (page, selector) => page.evaluate((s) => document.querySelector(s)?.textContent ?? null, selector);

/**
 * Was `needle` injected into the props object that owns `marker`?
 * A width-window search is useless here: the parent element's id sits right
 * next to a child's props, so only the enclosing object literal counts.
 */
function propsOwnMarker(code, marker, needle) {
  const at = code.indexOf(marker);
  if (at < 0) return null;
  const open = code.lastIndexOf('{', at);
  const close = code.indexOf('}', at);
  if (open < 0 || close < 0) return null;
  return code.slice(open, close).includes(needle);
}

const reducedMotion = () =>
  page.evaluate(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches);

/** Per-frame rect + FX-layer sampler, used to prove FLIP moved (and stayed). */
async function probeStart(selectors) {
  await page.evaluate((list) => {
    const probe = { samples: [] };
    window.__flipProbe = probe;
    const loop = () => {
      if (!window.__flipProbe) return;
      const row = {
        t: performance.now(),
        ghost: document.querySelectorAll('.cs-create-ghost').length,
        selection: document.querySelectorAll('.cs-delete-selection').length,
        badge: document.querySelectorAll('.cs-op-badge').length,
        rects: {},
      };
      for (const selector of list) {
        const el = document.querySelector(selector);
        if (!el) {
          row.rects[selector] = null;
          continue;
        }
        const box = el.getBoundingClientRect();
        row.rects[selector] = { x: box.left, y: box.top, w: box.width, h: box.height };
      }
      probe.samples.push(row);
      if (probe.samples.length > 4000) {
        window.__flipProbe = null;
        return;
      }
      probe.raf = requestAnimationFrame(loop);
    };
    loop();
  }, selectors);
}

async function probeStop() {
  return page.evaluate(() => {
    const probe = window.__flipProbe;
    if (!probe) return null;
    cancelAnimationFrame(probe.raf);
    window.__flipProbe = null;
    return probe.samples;
  });
}

const sampleFlag = (samples, key) => samples.some((row) => row[key] > 0);

/**
 * Per-frame motion of one node along one axis: total span, largest single
 * frame step, and how often it moved *back* against its own overall direction
 * (that is what "jitter" looks like on a FLIP).
 */
function motionReport(samples, selector, axis = 'x') {
  const series = samples.map((row) => {
    const box = row.rects?.[selector];
    return box ? box[axis] : null;
  });
  const points = series.filter((value) => value !== null);
  if (points.length < 2) return { points: points.length, span: 0, maxStep: 0, reversals: 0 };
  const span = points[points.length - 1] - points[0];
  const direction = Math.sign(span);
  let maxStep = 0;
  let reversals = 0;
  let extreme = points[0];
  for (let index = 1; index < points.length; index++) {
    const step = Math.abs(points[index] - points[index - 1]);
    if (step > maxStep) maxStep = step;
    if (direction === 0) continue;
    if (direction > 0) {
      if (points[index] < extreme - 1.5) reversals++;
      else extreme = Math.max(extreme, points[index]);
    } else if (points[index] > extreme + 1.5) {
      reversals++;
    } else {
      extreme = Math.min(extreme, points[index]);
    }
  }
  return {
    points: points.length,
    span: Math.round(span * 10) / 10,
    maxStep: Math.round(maxStep * 10) / 10,
    reversals,
  };
}

/** Everything the scheduler recorded for one batch. */
async function batchTasks(batchId) {
  return page.evaluate(
    (id) => window.__cursorSwarm.getState().queue.filter((task) => task.batchId === id),
    batchId,
  );
}

const taskSummary = (tasks) =>
  tasks.map((task) => `${task.kind}:${task.status}:${Math.round((task.endedAt ?? 0) - (task.startedAt ?? 0))}ms`).join(',');

/** No animator may leave an inline surface (transform / opacity / visibility). */
async function surfaceResidue(selectors) {
  return page.evaluate((list) => {
    const out = {};
    for (const selector of list) {
      const el = document.querySelector(selector);
      if (!el) {
        out[selector] = 'missing';
        continue;
      }
      out[selector] = {
        transform: el.style.transform,
        opacity: el.style.opacity,
        visibility: el.style.visibility,
        willChange: el.style.willChange,
        computedTransform: getComputedStyle(el).transform,
      };
    }
    return out;
  }, selectors);
}

const cleanSurface = (entry) =>
  entry !== 'missing' &&
  entry.transform === '' &&
  entry.opacity === '' &&
  entry.visibility === '' &&
  entry.willChange === '' &&
  (entry.computedTransform === 'none' || entry.computedTransform === 'matrix(1, 0, 0, 1, 0, 0)');

const isClean = (residue) => Object.values(residue).every(cleanSurface);

/**
 * Op badges fade out (160ms) *after* their task settles, so "no leftover" has
 * to be read once the FX layer has actually drained. Returns the final counts.
 */
async function fxLeftovers() {
  await page
    .waitForFunction(
      () =>
        !document.querySelector('[data-sw-mirror]') &&
        !document.querySelector('.cs-create-ghost') &&
        !document.querySelector('.cs-delete-selection') &&
        !document.querySelector('.cs-op-badge'),
      null,
      { timeout: 2500 },
    )
    .catch(() => undefined);
  return page.evaluate(() => ({
    mirrors: document.querySelectorAll('[data-sw-mirror]').length,
    ghosts: document.querySelectorAll('.cs-create-ghost').length,
    selections: document.querySelectorAll('.cs-delete-selection').length,
    badges: document.querySelectorAll('.cs-op-badge').length,
  }));
}

await ensureService();
await ensureFixture();
await mkdir('test/artifacts', { recursive: true });

const browser = await chromium.launch({ executablePath: EDGE, headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });

await page.addInitScript(() => {
  window.__hmrTraffic = [];
  const Native = window.WebSocket;
  window.WebSocket = class extends Native {
    constructor(...args) {
      super(...args);
      this.addEventListener('message', (event) => {
        try {
          const data = JSON.parse(event.data);
          if (data && data.type) {
            window.__hmrTraffic.push({
              at: performance.now(),
              type: data.type,
              paths: (data.updates || []).map((u) => u.path || u.acceptedPath),
            });
          }
        } catch {
          /* non-JSON frame */
        }
      });
    }
  };
});

const pageErrors = [];
const consoleErrors = [];
page.on('pageerror', (error) => pageErrors.push(error.message));
page.on('console', (message) => {
  if (message.type() === 'error') consoleErrors.push(message.text());
});

const original = await readFile(TSX, 'utf8');
let restored = false;

try {
  await page.goto(URL, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__cursorSwarm?.getState().connected === true, null, {
    timeout: 20_000,
  });
  await page.waitForFunction(
    () =>
      document.documentElement.dataset.demoReady === 'true' &&
      document.querySelector('[data-test="auto-id-probe"]') &&
      document.querySelector('[data-test="react-title"]')?.textContent?.length > 0,
    null,
    { timeout: 20_000 },
  );

  const start = await page.evaluate(() => window.__cursorSwarm.getState());
  check('at least 8 cursors mounted', start.cursorCount >= 8, `found ${start.cursorCount}`);
  check('at least 8 cursor elements in DOM', (await page.locator('.cs-cursor').count()) >= 8);

  /* ------------------------------------------------------------------ */
  /* Transform-level injection contract                                  */
  /* ------------------------------------------------------------------ */
  const code = await page.evaluate(() => fetch('/src/App.tsx').then((r) => r.text()));
  check('module served by Vite is the compiled JSX', code.includes('map-item'), 'map-item present');
  check(
    'auto-id-probe got an in-memory sw- id',
    propsOwnMarker(code, 'auto-id-probe', 'data-sw-id') === true,
    `probe props own the id: ${propsOwnMarker(code, 'auto-id-probe', 'data-sw-id')}`,
  );
  check(
    '.map() callback element was never injected',
    propsOwnMarker(code, 'map-item', 'data-sw-id') === false,
    `map props own the id: ${propsOwnMarker(code, 'map-item', 'data-sw-id')}`,
  );

  /* ------------------------------------------------------------------ */
  /* Typing animation on a React-rendered node                           */
  /* ------------------------------------------------------------------ */
  const target = 'React 光标正在改写这一行';
  await page.evaluate(() => {
    window.__mirrorProbe = [];
    const el = document.querySelector('[data-sw-id="react-title"]');
    const timer = setInterval(() => {
      window.__mirrorProbe.push({
        mirror: document.querySelector('[data-sw-mirror]')?.textContent ?? null,
        visibility: el?.style.visibility ?? '',
      });
      if (window.__mirrorProbe.length > 900) clearInterval(timer);
    }, 30);
  });

  const queuedBefore = await page.evaluate(() => window.__cursorSwarm.getState().queue.length);
  await apply([{ kind: 'text', selector: '[data-sw-id="react-title"]', text: target }]);
  await page.waitForFunction(
    (n) => window.__cursorSwarm.getState().queue.length >= n,
    queuedBefore + 1,
    { timeout: 20_000 },
  );
  await page.waitForFunction(
    (t) => document.querySelector('[data-sw-id="react-title"]')?.textContent === t,
    target,
    { timeout: 30_000 },
  );
  await waitIdle(page);

  const probe = await page.evaluate(() => window.__mirrorProbe);
  const mirrors = new Set(probe.map((s) => s.mirror).filter((v) => v !== null));
  const hidden = probe.filter((s) => s.visibility === 'hidden' && s.mirror !== null);
  check('react-title ends at the requested text', (await textOf(page, '[data-sw-id="react-title"]')) === target);
  check('react-title is typed in many steps', mirrors.size >= 5, `${mirrors.size} distinct mirror states`);
  check('real node hides while typing', hidden.length > 0, `${hidden.length} hidden samples`);

  /* ------------------------------------------------------------------ */
  /* Mixed content keeps <strong>                                        */
  /* ------------------------------------------------------------------ */
  const mixedTarget = '混合内容整体重写，加粗片段必须保留。';
  await apply([{ kind: 'text', selector: '[data-sw-id="react-mixed"]', text: mixedTarget, mode: 'deep' }]);
  await page.waitForFunction(
    (t) => {
      const el = document.querySelector('[data-sw-id="react-mixed"]');
      return el && el.textContent.replace(/\s+/g, ' ').trim() === t;
    },
    mixedTarget,
    { timeout: 30_000 },
  );
  await waitIdle(page);
  const mixed = await page.evaluate(() => ({
    strong: Boolean(document.querySelector('[data-sw-id="react-mixed"] strong')),
    hasSwId: document.querySelector('[data-sw-id="react-mixed"]')?.getAttribute('data-sw-id') ?? null,
  }));
  check('mixed node keeps its <strong> child', mixed.strong);
  check('mixed node keeps its manual id', mixed.hasSwId === 'react-mixed', `id=${mixed.hasSwId}`);

  /* ------------------------------------------------------------------ */
  /* Auto id vs .map() list                                              */
  /* ------------------------------------------------------------------ */
  const injected = await page.evaluate(() => {
    const probeEl = document.querySelector('[data-test="auto-id-probe"]');
    const items = [...document.querySelectorAll('[data-test="map-item"]')];
    return {
      probeId: probeEl?.getAttribute('data-sw-id') ?? null,
      itemCount: items.length,
      itemIds: items.map((el) => el.getAttribute('data-sw-id')),
      manualIds: [...document.querySelectorAll('[data-sw-id]')].map((el) => el.getAttribute('data-sw-id')),
    };
  });
  check('auto-id-probe carries a sw- id', Boolean(injected.probeId?.startsWith('sw-')), `id=${injected.probeId}`);
  check('.map() rendered 3 items', injected.itemCount === 3, `${injected.itemCount} item(s)`);
  check('.map() items have no auto id', injected.itemIds.every((id) => id === null), JSON.stringify(injected.itemIds));

  const reduced = await reducedMotion();
  const strings = await page.evaluate(() => {
    const surface = window.__swFixture;
    return surface ? surface.messages[surface.locale] : null;
  });
  check(
    'fixture exposes its dictionary, so op copy is not hard-coded here',
    Boolean(strings && strings['state.label'] && strings['list.item.delta']),
    `locale copy keys=${strings ? Object.keys(strings).length : 0}`,
  );
  if (!strings) throw new Error('fixture did not expose window.__swFixture.messages');

  /* ------------------------------------------------------------------ */
  /* Content update B: a state-driven line accepts a real DOM write      */
  /* ------------------------------------------------------------------ */
  const stateTyped = strings['state.typed'];
  const stateBefore = await page.evaluate(() => ({
    text: document.querySelector('[data-test="state-text"]')?.textContent ?? null,
    id: document.querySelector('[data-test="state-text"]')?.getAttribute('data-sw-id') ?? null,
  }));
  await apply([{ kind: 'text', selector: '[data-sw-id="react-state"]', text: stateTyped }]);
  await page.waitForFunction(
    (target) => document.querySelector('[data-test="state-text"]')?.textContent === target,
    stateTyped,
    { timeout: 30_000 },
  );
  await waitIdle(page);
  const stateAfter = await page.evaluate(() => {
    const el = document.querySelector('[data-test="state-text"]');
    return {
      text: el?.textContent ?? null,
      id: el?.getAttribute('data-sw-id') ?? null,
      mirror: document.querySelector('[data-sw-mirror]')?.textContent ?? null,
      visibility: el?.style.visibility ?? '',
    };
  });
  check(
    'state-driven node got the typed text (mirror gone, node visible)',
    stateAfter.text === stateTyped && stateAfter.mirror === null && stateAfter.visibility !== 'hidden',
    `${JSON.stringify(stateBefore.text)} -> ${JSON.stringify(stateAfter.text)} · mirror=${stateAfter.mirror === null ? 'none' : 'left'}`,
  );
  check(
    'state-driven node keeps its manual id after the write',
    stateAfter.id === 'react-state' && stateBefore.id === 'react-state',
    `id=${stateAfter.id}`,
  );

  /* React still owns that line: one state change must repaint it for real. */
  const countBefore = await page.evaluate(
    () => document.querySelector('[data-test="state-count"]')?.textContent ?? null,
  );
  await page.locator('[data-test="state-bump"]').click({ timeout: 8_000 });
  await page.waitForFunction(
    (previous) => {
      const node = document.querySelector('[data-test="state-count"]');
      return Boolean(node) && node.textContent !== previous;
    },
    countBefore,
    { timeout: 10_000 },
  );
  const afterClick = await page.evaluate(() => ({
    count: document.querySelector('[data-test="state-count"]')?.textContent ?? null,
    text: document.querySelector('[data-test="state-text"]')?.textContent ?? null,
    mirror: document.querySelector('[data-sw-mirror]')?.textContent ?? null,
  }));
  check(
    'React state update reaches the real DOM',
    afterClick.count !== countBefore &&
      afterClick.text === `${strings['state.label']}：${afterClick.count}`,
    `count ${JSON.stringify(countBefore)} -> ${JSON.stringify(afterClick.count)} · line=${JSON.stringify(afterClick.text)}`,
  );

  /* ------------------------------------------------------------------ */
  /* List: two inserts (create) + one removal (delete), neighbours FLIP  */
  /* ------------------------------------------------------------------ */
  const escapeHtml = (value) =>
    String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  const deltaHtml = `<li class="map-item" data-test="map-item" data-item="delta">${escapeHtml(
    strings['list.item.delta'],
  )}</li>`;
  const epsilonHtml = `<li class="map-item" data-test="map-item" data-item="epsilon">${escapeHtml(
    strings['list.item.epsilon'],
  )}</li>`;

  await probeStart(['[data-item="beta"]', '[data-item="gamma"]', '.list']);
  const insertBatch = await apply([
    { kind: 'create', parentSelector: '.list', index: 1, html: deltaHtml, selector: '[data-item="delta"]' },
    { kind: 'create', parentSelector: '.list', index: 2, html: epsilonHtml, selector: '[data-item="epsilon"]' },
  ]);
  await page.waitForFunction(
    () =>
      Boolean(document.querySelector('[data-item="delta"]')) &&
      Boolean(document.querySelector('[data-item="epsilon"]')) &&
      document.querySelectorAll('.list > li').length === 5,
    null,
    { timeout: 30_000 },
  );
  await waitIdle(page);
  const insertSamples = await probeStop();
  const insertTasks = await batchTasks(insertBatch.batchId);
  const insertOrder = await page.evaluate(() =>
    [...document.querySelectorAll('.list > li')].map((el) => el.dataset.item),
  );
  const insertResidue = await surfaceResidue([
    '[data-item="alpha"]',
    '[data-item="delta"]',
    '[data-item="epsilon"]',
    '[data-item="beta"]',
    '[data-item="gamma"]',
  ]);
  const betaMotion = motionReport(insertSamples, '[data-item="beta"]');
  const gammaMotion = motionReport(insertSamples, '[data-item="gamma"]');
  const listHeight = insertSamples.map((row) => row.rects['.list']?.h ?? null).filter((v) => v !== null);
  const heightJitter = listHeight.length ? Math.max(...listHeight) - Math.min(...listHeight) : 0;

  check(
    'map list gained exactly two items at the requested slots',
    insertOrder.join(',') === 'alpha,delta,epsilon,beta,gamma',
    insertOrder.join(','),
  );
  check(
    'both inserts ran as create tasks and finished',
    insertTasks.length === 2 &&
      insertTasks.every((task) => task.kind === 'create' && task.status === 'done'),
    taskSummary(insertTasks),
  );
  check(
    'insert animation played (ghost frame drawn, not an instant jump)',
    sampleFlag(insertSamples ?? [], 'ghost') && (reduced || insertTasks.every((task) => task.endedAt - task.startedAt >= 500)),
    `ghost=${sampleFlag(insertSamples ?? [], 'ghost')} · ${taskSummary(insertTasks)}`,
  );
  check(
    'neighbour FLIP on insert is smooth (no back-step, no teleport)',
    betaMotion.span > 10 && betaMotion.reversals === 0 && betaMotion.maxStep <= 48 &&
      gammaMotion.span > 10 && gammaMotion.reversals === 0 && gammaMotion.maxStep <= 48,
    `beta=${JSON.stringify(betaMotion)} gamma=${JSON.stringify(gammaMotion)}`,
  );
  check(
    'list kept one row while items were inserted (no layout jitter)',
    heightJitter <= 4,
    `height spread=${Math.round(heightJitter * 10) / 10}px over ${listHeight.length} frames`,
  );
  check('insert batch left no inline transform residue', isClean(insertResidue), JSON.stringify(insertResidue));

  await probeStart(['[data-item="gamma"]', '[data-item="epsilon"]', '.list']);
  const removeBatch = await apply([
    { kind: 'delete', selector: '[data-item="beta"]', parentSelector: '.list' },
  ]);
  await page.waitForFunction(
    () =>
      !document.querySelector('[data-item="beta"]') && document.querySelectorAll('.list > li').length === 4,
    null,
    { timeout: 30_000 },
  );
  await waitIdle(page);
  const removeSamples = await probeStop();
  const removeTasks = await batchTasks(removeBatch.batchId);
  const removeOrder = await page.evaluate(() =>
    [...document.querySelectorAll('.list > li')].map((el) => el.dataset.item),
  );
  const removeResidue = await surfaceResidue([
    '[data-item="alpha"]',
    '[data-item="delta"]',
    '[data-item="epsilon"]',
    '[data-item="gamma"]',
  ]);
  const gammaAfterDelete = motionReport(removeSamples, '[data-item="gamma"]');

  check(
    'map list lost exactly one item, the rest closed the gap',
    removeOrder.join(',') === 'alpha,delta,epsilon,gamma',
    removeOrder.join(','),
  );
  check(
    'removal ran as one delete task and finished',
    removeTasks.length === 1 && removeTasks[0].kind === 'delete' && removeTasks[0].status === 'done',
    taskSummary(removeTasks),
  );
  check(
    'delete animation played (red selection painted, node faded out)',
    sampleFlag(removeSamples ?? [], 'selection') &&
      (reduced || removeTasks.every((task) => task.endedAt - task.startedAt >= 600)),
    `selection=${sampleFlag(removeSamples ?? [], 'selection')} · ${taskSummary(removeTasks)}`,
  );
  check(
    'neighbour FLIP on delete is smooth (left shift without jitter)',
    gammaAfterDelete.span < -10 && gammaAfterDelete.reversals === 0 && gammaAfterDelete.maxStep <= 48,
    `gamma=${JSON.stringify(gammaAfterDelete)}`,
  );
  check('delete batch left no inline transform residue', isClean(removeResidue), JSON.stringify(removeResidue));

  /* ------------------------------------------------------------------ */
  /* Conditional rendering: `cond && <X/>` and one ternary branch        */
  /* ------------------------------------------------------------------ */
  const condAndHtml = `<p class="cond" data-test="cond-and">${escapeHtml(strings['cond.and'])}</p>`;
  const condBefore = await page.evaluate(() => ({
    hostChildren: document.querySelector('[data-test="cond-host-a"]')?.children.length ?? -1,
    present: document.querySelectorAll('[data-test="cond-and"]').length,
  }));

  await probeStart(['[data-test="cond-host-a"]']);
  const condOpen = await apply([
    {
      kind: 'create',
      parentSelector: '[data-test="cond-host-a"]',
      index: 0,
      html: condAndHtml,
      selector: '[data-test="cond-and"]',
    },
  ]);
  await page.waitForFunction(
    () => document.querySelectorAll('[data-test="cond-and"]').length === 1,
    null,
    { timeout: 30_000 },
  );
  await waitIdle(page);
  const condOpenSamples = await probeStop();
  const condOpenTasks = await batchTasks(condOpen.batchId);
  const condAfterOpen = await page.evaluate(() => ({
    count: document.querySelectorAll('[data-test="cond-and"]').length,
    text: document.querySelector('[data-test="cond-and"]')?.textContent ?? null,
    hostChildren: document.querySelector('[data-test="cond-host-a"]')?.children.length ?? -1,
  }));
  check(
    'cond && <X/> flipped false -> true with a create animation',
    condBefore.present === 0 &&
      condAfterOpen.count === 1 &&
      condAfterOpen.text === strings['cond.and'] &&
      condOpenTasks.length === 1 &&
      condOpenTasks[0].kind === 'create' &&
      condOpenTasks[0].status === 'done' &&
      sampleFlag(condOpenSamples ?? [], 'ghost'),
    `before=${condBefore.present} after=${condAfterOpen.count} · ${taskSummary(condOpenTasks)} · ghost=${sampleFlag(
      condOpenSamples ?? [],
      'ghost',
    )}`,
  );

  await probeStart(['[data-test="cond-host-a"]']);
  const condClose = await apply([
    { kind: 'delete', selector: '[data-test="cond-and"]', parentSelector: '[data-test="cond-host-a"]' },
  ]);
  await page.waitForFunction(
    () =>
      document.querySelectorAll('[data-test="cond-and"]').length === 0 &&
      (document.querySelector('[data-test="cond-host-a"]')?.children.length ?? 0) === 0,
    null,
    { timeout: 30_000 },
  );
  await waitIdle(page);
  const condCloseSamples = await probeStop();
  const condCloseTasks = await batchTasks(condClose.batchId);
  const condAfterClose = await page.evaluate(() => ({
    count: document.querySelectorAll('[data-test="cond-and"]').length,
    hostChildren: document.querySelector('[data-test="cond-host-a"]')?.children.length ?? -1,
  }));
  const condFx = await fxLeftovers();
  check(
    'cond && <X/> flipped true -> false with a delete animation',
    condAfterClose.count === 0 &&
      condCloseTasks.length === 1 &&
      condCloseTasks[0].kind === 'delete' &&
      condCloseTasks[0].status === 'done' &&
      sampleFlag(condCloseSamples ?? [], 'selection'),
    `after=${condAfterClose.count} · ${taskSummary(condCloseTasks)} · selection=${sampleFlag(
      condCloseSamples ?? [],
      'selection',
    )}`,
  );
  check(
    'conditional host is empty again: no residual node, no overlay leftover',
    condAfterClose.hostChildren === 0 &&
      condFx.mirrors === 0 &&
      condFx.ghosts === 0 &&
      condFx.selections === 0 &&
      condFx.badges === 0,
    `${JSON.stringify(condAfterClose)} · fx=${JSON.stringify(condFx)}`,
  );

  /* The ternary branch flips the other way: create one branch, delete the other. */
  const busyHtml = `<p class="cond busy" data-test="cond-tri-busy">${escapeHtml(strings['cond.busy'])}</p>`;
  await probeStart(['[data-test="cond-host-b"]']);
  const ternaryBatch = await apply([
    {
      kind: 'create',
      parentSelector: '[data-test="cond-host-b"]',
      index: 0,
      html: busyHtml,
      selector: '[data-test="cond-tri-busy"]',
    },
    { kind: 'delete', selector: '[data-test="cond-tri-idle"]', parentSelector: '[data-test="cond-host-b"]' },
  ]);
  await page.waitForFunction(
    () =>
      document.querySelectorAll('[data-test="cond-tri-busy"]').length === 1 &&
      document.querySelectorAll('[data-test="cond-tri-idle"]').length === 0,
    null,
    { timeout: 30_000 },
  );
  await waitIdle(page);
  const ternarySamples = await probeStop();
  const ternaryTasks = await batchTasks(ternaryBatch.batchId);
  const ternary = await page.evaluate(() => {
    const host = document.querySelector('[data-test="cond-host-b"]');
    return {
      busy: document.querySelectorAll('[data-test="cond-tri-busy"]').length,
      idle: document.querySelectorAll('[data-test="cond-tri-idle"]').length,
      hostChildren: host?.children.length ?? -1,
      texts: [...(host?.children ?? [])].map((el) => el.getAttribute('data-test')),
      busyText: document.querySelector('[data-test="cond-tri-busy"]')?.textContent ?? null,
    };
  });
  check(
    'ternary flipped true -> false / false -> true in one batch',
    ternary.busy === 1 &&
      ternary.idle === 0 &&
      ternary.busyText === strings['cond.busy'] &&
      ternaryTasks.length === 2 &&
      ternaryTasks.some((task) => task.kind === 'create' && task.status === 'done') &&
      ternaryTasks.some((task) => task.kind === 'delete' && task.status === 'done'),
    `${taskSummary(ternaryTasks)} · host=${ternary.texts.join(',')}`,
  );
  check(
    'ternary host holds exactly one branch afterwards (no residual node)',
    ternary.hostChildren === 1 && ternary.texts.join(',') === 'cond-tri-busy',
    `children=${ternary.hostChildren} · ${ternary.texts.join(',')}`,
  );
  check(
    'ternary flip drew both cues',
    sampleFlag(ternarySamples ?? [], 'ghost') && sampleFlag(ternarySamples ?? [], 'selection'),
    `ghost=${sampleFlag(ternarySamples ?? [], 'ghost')} selection=${sampleFlag(ternarySamples ?? [], 'selection')}`,
  );

  /* ------------------------------------------------------------------ */
  /* Reorder: swap the list order, same element instances                */
  /* ------------------------------------------------------------------ */
  await page.evaluate(() => {
    window.__identity = {};
    for (const el of document.querySelectorAll('.list > li')) window.__identity[el.dataset.item] = el;
  });
  const wantedOrder = ['gamma', 'epsilon', 'delta', 'alpha'];

  await probeStart(['[data-item="alpha"]', '.list']);
  const reorderBatch = await apply([
    {
      kind: 'reorder',
      parentSelector: '.list',
      items: wantedOrder.map((item) => `[data-item="${item}"]`),
    },
  ]);
  await page.waitForFunction(
    (wanted) => {
      const actual = [...document.querySelectorAll('.list > li')].map((el) => el.dataset.item);
      return actual.join(',') === wanted.join(',');
    },
    wantedOrder,
    { timeout: 30_000 },
  );
  await waitIdle(page);
  const reorderSamples = await probeStop();
  const reorderTasks = await batchTasks(reorderBatch.batchId);
  const reorderResult = await page.evaluate(
    (wanted) =>
      [...document.querySelectorAll('.list > li')].map((el) => ({
        item: el.dataset.item,
        same: el === window.__identity[el.dataset.item],
        wanted: wanted.includes(el.dataset.item),
      })),
    wantedOrder,
  );
  const alphaAfterReorder = motionReport(reorderSamples, '[data-item="alpha"]');
  check(
    'reorder produced the requested order',
    reorderResult.map((row) => row.item).join(',') === wantedOrder.join(','),
    reorderResult.map((row) => row.item).join(','),
  );
  check(
    'reorder ran as one task and moved the same element instances',
    reorderTasks.length === 1 &&
      reorderTasks[0].kind === 'reorder' &&
      reorderTasks[0].status === 'done' &&
      (reduced || reorderTasks[0].endedAt - reorderTasks[0].startedAt >= 350) &&
      reorderResult.every((row) => row.same),
    `${taskSummary(reorderTasks)} · identity=${reorderResult.every((row) => row.same)}`,
  );
  check(
    'reorder slid alpha to the end with one FLIP, no recreate',
    alphaAfterReorder.span > 10 && alphaAfterReorder.reversals === 0 && alphaAfterReorder.maxStep <= 48,
    JSON.stringify(alphaAfterReorder),
  );
  check(
    'reorder drew its op badge',
    sampleFlag(reorderSamples ?? [], 'badge'),
    `badge=${sampleFlag(reorderSamples ?? [], 'badge')}`,
  );

  /* ------------------------------------------------------------------ */
  /* HMR waits for the cursor replay (Fast Refresh)                      */
  /* ------------------------------------------------------------------ */
  await page.evaluate(() => {
    window.__hmrSentinel = 'alive';
    window.__hmrSample = { firstMirrorAt: null, textChangedAt: null, before: null, mirrors: [] };
    const el = document.querySelector('[data-test="react-hmr"]');
    window.__hmrSample.before = el?.textContent ?? null;
    const timer = setInterval(() => {
      const sample = window.__hmrSample;
      const node = document.querySelector('[data-test="react-hmr"]');
      const mirror = document.querySelector('[data-sw-mirror]');
      if (mirror && sample.firstMirrorAt === null) {
        sample.firstMirrorAt = performance.now();
      }
      if (mirror && sample.mirrors.length < 600 && sample.mirrors[sample.mirrors.length - 1] !== mirror.textContent) {
        sample.mirrors.push(mirror.textContent);
      }
      if (node && sample.before !== null && node.textContent !== sample.before && sample.textChangedAt === null) {
        sample.textChangedAt = performance.now();
      }
    }, 30);
    setTimeout(() => clearInterval(timer), 30_000);
    window.__writeAt = performance.now();
  });

  const edited = original.replace('第一版文案', '第二版文案已经更新');
  if (edited === original) throw new Error('fixture text marker "第一版文案" is missing');
  await writeFile(TSX, edited, 'utf8');

  await page.waitForFunction(
    () => document.querySelector('[data-test="react-hmr"]')?.textContent === '第二版文案已经更新',
    null,
    { timeout: 25_000 },
  );
  await page.waitForFunction(
    () =>
      window.__hmrTraffic.some(
        (entry) => entry.type === 'update' && entry.paths.some((p) => String(p).includes('App.tsx')),
      ),
    null,
    { timeout: 25_000 },
  );

  const hmr = await page.evaluate(() => {
    const sample = window.__hmrSample;
    const update = window.__hmrTraffic.find(
      (entry) => entry.type === 'update' && entry.paths.some((p) => String(p).includes('App.tsx')),
    );
    return {
      writeAt: window.__writeAt,
      updateAt: update?.at ?? null,
      firstMirrorAt: sample.firstMirrorAt,
      textChangedAt: sample.textChangedAt,
      mirrors: sample.mirrors,
      sentinel: window.__hmrSentinel,
      text: document.querySelector('[data-test="react-hmr"]')?.textContent ?? null,
      state: window.__cursorSwarm.getState(),
    };
  });

  // `lastBatch` is useless here: the device runs one service for every page, so
  // a neighbouring fixture's batch can land right behind ours. Search history.
  const recent = (await health()).recentBatches ?? [];
  const ownBatch = recent.find((batch) => batch.file === TSX_REL && batch.source === 'vite');
  check(
    'watcher batch came from the TSX',
    Boolean(ownBatch),
    ownBatch
      ? `file=${ownBatch.file} source=${ownBatch.source} id=${ownBatch.batchId}`
      : `recent=${recent.map((batch) => batch.file).join(',')}`,
  );
  check('HMR applied the new source text', hmr.text === '第二版文案已经更新', `text=${hmr.text}`);
  check('page was not fully reloaded', hmr.sentinel === 'alive');
  check('cursor replayed the HMR edit', hmr.firstMirrorAt !== null, `${Math.round(hmr.firstMirrorAt ?? -1)}ms`);
  check(
    'HMR waited for the typing animation, not merely for a timer',
    hmr.firstMirrorAt !== null && hmr.updateAt !== null && hmr.updateAt - hmr.firstMirrorAt >= 300,
    `mirror@${Math.round(hmr.firstMirrorAt ?? -1)}ms update@${Math.round(hmr.updateAt ?? -1)}ms text@${Math.round(hmr.textChangedAt ?? -1)}ms`,
  );
  check(
    'HMR was held for the animation (>= 600ms)',
    hmr.updateAt !== null && hmr.updateAt - hmr.writeAt >= 600,
    `${Math.round((hmr.updateAt ?? 0) - hmr.writeAt)}ms from write to update`,
  );
  check(
    'overlay reported this batch back to the service',
    Boolean(ownBatch) && hmr.state.reportedBatches.includes(ownBatch.batchId),
    `${hmr.state.reportedBatches.length} reported · ours=${ownBatch?.batchId ?? 'none'} · pending=${hmr.state.pendingBatches.join('|')}`,
  );
  // The local service broadcasts to every attached page, so only failures on
  // *this* fixture's own tasks count here.
  const ownFailures = hmr.state.queue.filter(
    (task) =>
      task.status === 'failed' &&
      (task.file === TSX_REL ||
        ['[data-sw-id="react-title"]', '[data-sw-id="react-mixed"]', '[data-sw-id="react-hmr"]'].includes(
          task.selector,
        )),
  );
  check(
    'HMR edit produced no failed task',
    ownFailures.length === 0,
    ownFailures.map((task) => `${task.selector}:${task.error}`).join(' | '),
  );
  const hmrMirrors = new Set(hmr.mirrors.filter((text) => typeof text === 'string' && text.length > 0));
  check(
    'JSX text change was typed character by character',
    hmrMirrors.size >= 5,
    `${hmrMirrors.size} distinct mirror states`,
  );

  /* ------------------------------------------------------------------ */
  /* HMR vs overlay: the final DOM must equal the source again            */
  /* ------------------------------------------------------------------ */
  // Structural ops edit a tree React owns, so React cannot drop the nodes it
  // no longer sees. The fixture remounts its subtree on `vite:afterUpdate`
  // for exactly this: after a hot update the page is React's truth again.
  await page.waitForFunction(
    () =>
      document.querySelectorAll('.list > li').length === 3 &&
      !document.querySelector('[data-test="cond-and"]') &&
      document.querySelectorAll('[data-test="cond-tri-busy"]').length === 0 &&
      Boolean(document.querySelector('[data-test="cond-tri-idle"]')),
    null,
    { timeout: 20_000 },
  );
  const sourceTruth = await page.evaluate(() => {
    const text = (selector) => document.querySelector(selector)?.textContent ?? null;
    const host = document.querySelector('[data-test="cond-host-b"]');
    return {
      title: text('[data-test="react-title"]'),
      hmr: text('[data-test="react-hmr"]'),
      state: text('[data-test="state-text"]'),
      count: text('[data-test="state-count"]'),
      items: [...document.querySelectorAll('.list > li')].map((el) => el.dataset.item),
      condAnd: document.querySelectorAll('[data-test="cond-and"]').length,
      triBusy: document.querySelectorAll('[data-test="cond-tri-busy"]').length,
      triIdle: document.querySelectorAll('[data-test="cond-tri-idle"]').length,
      hostBranches: [...(host?.children ?? [])].map((el) => el.getAttribute('data-test')),
      mirrors: document.querySelectorAll('[data-sw-mirror]').length,
      ghosts: document.querySelectorAll('.cs-create-ghost').length,
      selections: document.querySelectorAll('.cs-delete-selection').length,
      badges: document.querySelectorAll('.cs-op-badge').length,
      cursors: document.querySelectorAll('.cs-cursor').length,
      connected: window.__cursorSwarm.getState().connected,
      cursorCount: window.__cursorSwarm.getState().cursorCount,
    };
  });

  check(
    'after HMR the title is the source copy again (React owns the node)',
    sourceTruth.title === strings['hero.title'] && sourceTruth.hmr === '第二版文案已经更新',
    `title=${JSON.stringify(sourceTruth.title)} hmr=${JSON.stringify(sourceTruth.hmr)}`,
  );
  check(
    'after HMR the .map() list is back to the source list',
    sourceTruth.items.join(',') === 'alpha,beta,gamma',
    sourceTruth.items.join(','),
  );
  check(
    'after HMR no op-made node survived (conditional hosts are source-shaped)',
    sourceTruth.condAnd === 0 &&
      sourceTruth.triBusy === 0 &&
      sourceTruth.triIdle === 1 &&
      sourceTruth.hostBranches.join(',') === 'cond-tri-idle',
    `and=${sourceTruth.condAnd} busy=${sourceTruth.triBusy} idle=${sourceTruth.triIdle} host=${sourceTruth.hostBranches.join(',')}`,
  );
  check(
    'after HMR the state-driven line is composed from state again',
    sourceTruth.state === `${strings['state.label']}：${sourceTruth.count}`,
    `line=${JSON.stringify(sourceTruth.state)} count=${JSON.stringify(sourceTruth.count)}`,
  );
  check(
    'after HMR no animator or FX leftover is on the page',
    sourceTruth.mirrors === 0 &&
      sourceTruth.ghosts === 0 &&
      sourceTruth.selections === 0 &&
      sourceTruth.badges === 0,
    `mirror=${sourceTruth.mirrors} ghost=${sourceTruth.ghosts} selection=${sourceTruth.selections} badge=${sourceTruth.badges}`,
  );

  /* The swarm must keep working on the remounted tree. */
  const resumeText = strings['state.resume'];
  const resumeBatch = await apply([{ kind: 'text', selector: '[data-sw-id="react-title"]', text: resumeText }]);
  await page.waitForFunction(
    (target) => document.querySelector('[data-sw-id="react-title"]')?.textContent === target,
    resumeText,
    { timeout: 30_000 },
  );
  await waitIdle(page);
  const resumeTasks = await batchTasks(resumeBatch.batchId);
  check(
    'cursors keep taking tasks after the hot update',
    resumeTasks.length === 1 &&
      resumeTasks[0].kind === 'text' &&
      resumeTasks[0].status === 'done' &&
      sourceTruth.connected === true &&
      sourceTruth.cursorCount >= 8 &&
      sourceTruth.cursors >= 8,
    `${taskSummary(resumeTasks)} · cursors=${sourceTruth.cursorCount}/${sourceTruth.cursors} connected=${sourceTruth.connected}`,
  );

  await page.screenshot({ path: 'test/artifacts/05-react.png' });

  const realPageErrors = pageErrors.filter((message) => !message.includes('favicon'));
  const realConsoleErrors = consoleErrors.filter(
    (message) => !message.includes('favicon') && !message.includes('404'),
  );
  check('no page errors', realPageErrors.length === 0, realPageErrors.join(' | '));
  check('no console errors', realConsoleErrors.length === 0, realConsoleErrors.join(' | '));
} finally {
  if (!restored) {
    await writeFile(TSX, original, 'utf8');
    restored = true;
  }
  await browser.close();
  stopSpawned();
}

console.log('');
if (failures.length) {
  console.error(`REACT E2E FAILED · ${failures.length} check(s): ${failures.join(', ')}`);
  process.exit(1);
}
console.log('REACT E2E PASSED · all acceptance checks');

