import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const PAGE_URL = 'http://127.0.0.1:5183/';
const URL = `${PAGE_URL}?lang=zh`;
const API = 'http://127.0.0.1:4583';
const SFC = 'test/fixtures/vue-app/src/App.vue';
const SFC_REL = 'src/App.vue';
const TSX_CLI = 'node_modules/tsx/dist/cli.mjs';
const VITE_CLI = 'node_modules/vite/bin/vite.js';
const FIXTURE_CONFIG = 'test/fixtures/vue-app/vite.config.ts';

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

/* -------------------------------------------------------------------------- */
/* Self-hosting: the suite runs on its own ports (4583 service / 5183 fixture) */
/* -------------------------------------------------------------------------- */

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
    console.log('reusing the local service already listening on :4583');
    return;
  }
  console.log('starting the local service on :4583 ...');
  spawnDetached([TSX_CLI, 'server/index.ts'], { SWARM_PORT: '4583', SWARM_HOST: '127.0.0.1' });
  if (!(await reachable(`${API}/health`, 25_000))) throw new Error('local service did not come up on :4583');
}

async function ensureFixture() {
  if (await reachable(PAGE_URL, 600)) {
    console.log('reusing the Vue fixture dev server already listening on :5183');
    return;
  }
  console.log('starting the Vue fixture dev server on :5183 ...');
  spawnDetached([VITE_CLI, '--config', FIXTURE_CONFIG]);
  if (!(await reachable(PAGE_URL, 45_000))) throw new Error('Vue fixture did not come up on :5183');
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

/* -------------------------------------------------------------------------- */
/* Helpers for the incremental (template / script / style / v-if / v-for) run  */
/* -------------------------------------------------------------------------- */

/** Source text currently on disk; every edit is applied to this, never to a stale copy. */
let current = '';

async function rewrite(next) {
  current = next;
  await writeFile(SFC, next, 'utf8');
}

function patched(from, to, label) {
  if (!current.includes(from)) throw new Error(`${label}: marker missing -> ${from.slice(0, 60)}`);
  const next = current.replace(from, to);
  if (next === current) throw new Error(`${label}: edit changed nothing`);
  return next;
}

async function applyPatch(from, to, label) {
  await rewrite(patched(from, to, label));
}

async function applyAndWait(ops) {
  const before = await page.evaluate(() => window.__cursorSwarm.getState().queue.length);
  const result = await apply(ops);
  await page.waitForFunction(
    (n) => window.__cursorSwarm.getState().queue.length > n,
    before,
    { timeout: 20_000 },
  );
  await waitIdle(page);
  return result;
}

/** Frame-level sampler for the animation checks (ghosts, selections, FLIP, ...). */
async function startProbe(intervalMs = 30) {
  await page.evaluate((interval) => {
    window.__vue04 = [];
    if (window.__vue04Timer) clearInterval(window.__vue04Timer);
    window.__vue04Timer = setInterval(() => {
      const out = window.__vue04;
      const tone = document.querySelector('[data-test="vue-style"]');
      const cs = tone ? getComputedStyle(tone) : null;
      out.push({
        ghost: document.querySelectorAll('.cs-create-ghost').length,
        selection: document.querySelectorAll('.cs-delete-selection').length,
        badge: document.querySelectorAll('.cs-op-badge').length,
        mirror: document.querySelectorAll('[data-sw-mirror]').length,
        ifCount: document.querySelectorAll('[data-test="vue-if"]').length,
        extra: document.querySelectorAll('[data-test="vue-extra"]').length,
        dynCount: document.querySelectorAll('[data-test="vf-dyn-item"]').length,
        dyn: [...document.querySelectorAll('[data-test="vf-dyn-item"]')].map((el) => ({
          text: el.textContent.trim(),
          x: Math.round(el.getBoundingClientRect().left * 100) / 100,
          anims: el.getAnimations().length,
        })),
        tone: cs ? { color: cs.color, size: cs.fontSize, anims: tone.getAnimations().length } : null,
        scriptText: document.querySelector('[data-test="vue-script-text"]')?.textContent ?? null,
      });
      if (out.length > 1400) clearInterval(window.__vue04Timer);
    }, interval);
  }, intervalMs);
}

async function readProbe() {
  return page.evaluate(() => {
    if (window.__vue04Timer) clearInterval(window.__vue04Timer);
    window.__vue04Timer = 0;
    return window.__vue04;
  });
}

/** Overlay leftovers / duplicate ids after a structural step. */
const artifacts = () =>
  page.evaluate(() => {
    const ids = [...document.querySelectorAll('[data-sw-id]')].map((el) => el.getAttribute('data-sw-id'));
    const duplicated = ids.filter((id, index) => ids.indexOf(id) !== index);
    return {
      ghost: document.querySelectorAll('.cs-create-ghost').length,
      selection: document.querySelectorAll('.cs-delete-selection').length,
      badge: document.querySelectorAll('.cs-op-badge').length,
      mirror: document.querySelectorAll('[data-sw-mirror]').length,
      duplicated,
    };
  });

const dynItems = () =>
  page.evaluate(() => [...document.querySelectorAll('[data-test="vf-dyn-item"]')].map((el) => el.textContent.trim()));

/** Monotone (no bounce) x trace for one node; `direction` is +1 / -1. */
function monotone(trace, direction, tolerance = 2) {
  let last = null;
  for (const x of trace) {
    if (last !== null) {
      const step = (x - last) * direction;
      if (step < -tolerance) return false;
    }
    last = x;
  }
  return true;
}

function xTraceOf(samples, text) {
  return samples
    .map((sample) => sample.dyn.find((item) => item.text === text))
    .filter(Boolean)
    .map((item) => item.x);
}

/**
 * Attributes of the tag that carries `marker`. Static markup is hoisted into
 * HTML strings, so the enclosing `<tag ...>` is the precise unit; a width
 * window is not, because a sibling's id sits a few characters away.
 */
function tagOf(code, marker) {
  const at = code.indexOf(marker);
  if (at < 0) return null;
  const open = code.lastIndexOf('<', at);
  const close = code.indexOf('>', at);
  if (open < 0 || close < 0) return null;
  return code.slice(open, close + 1);
}

/** Props object of the vnode that carries `marker` (dynamic / render-function vnodes). */
function propsOf(code, marker) {
  const at = code.indexOf(marker);
  if (at < 0) return null;
  const open = code.lastIndexOf('{', at);
  const close = code.indexOf('}', at);
  if (open < 0 || close < 0) return null;
  return code.slice(open, close + 1);
}

await mkdir('test/artifacts', { recursive: true });
await ensureService();
await ensureFixture();

const browser = await chromium.launch({ executablePath: EDGE, headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });

// Record Vite's own HMR websocket traffic: the `update` message is the exact
// moment React/Vue are allowed to patch the page.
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

const original = await readFile(SFC, 'utf8');
let restored = false;

try {
  await page.goto(URL, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__cursorSwarm?.getState().connected === true, null, {
    timeout: 20_000,
  });
  await page.waitForFunction(
    () => document.documentElement.dataset.demoReady === 'true' && document.querySelector('[data-test="auto-id-probe"]'),
    null,
    { timeout: 20_000 },
  );

  /* ------------------------------------------------------------------ */
  /* 1. Overlay + at least 8 cursors in a real Vue project               */
  /* ------------------------------------------------------------------ */
  const start = await page.evaluate(() => window.__cursorSwarm.getState());
  check('at least 8 cursors mounted', start.cursorCount >= 8, `found ${start.cursorCount}`);
  check('at least 8 cursor elements in DOM', (await page.locator('.cs-cursor').count()) >= 8);

  /* ------------------------------------------------------------------ */
  /* 2. Transform-level injection contract                               */
  /* ------------------------------------------------------------------ */
  const code = await page.evaluate(() => fetch('/src/App.vue').then((r) => r.text()));
  check('module served by Vite is the compiled SFC', code.includes('vf-item'), 'vf-item present');
  check(
    'auto-id-probe got an in-memory sw- id',
    /sw-[a-z0-9]{8,}/.test(code) && (tagOf(code, 'auto-id-probe') || '').includes('data-sw-id'),
    tagOf(code, 'auto-id-probe'),
  );
  check(
    'v-for list item was never injected',
    (propsOf(code, 'vf-item') || '').includes('data-sw-id') === false,
    propsOf(code, 'vf-item')?.replace(/\s+/g, ' '),
  );

  /* ------------------------------------------------------------------ */
  /* 3. Typing animation on a Vue-rendered node                          */
  /* ------------------------------------------------------------------ */
  const target = 'Vue 光标正在改写这一行';
  await page.evaluate(() => {
    window.__mirrorProbe = [];
    const el = document.querySelector('[data-sw-id="vue-title"]');
    const timer = setInterval(() => {
      window.__mirrorProbe.push({
        mirror: document.querySelector('[data-sw-mirror]')?.textContent ?? null,
        visibility: el?.style.visibility ?? '',
      });
      if (window.__mirrorProbe.length > 900) clearInterval(timer);
    }, 30);
  });

  const queuedBefore = await page.evaluate(() => window.__cursorSwarm.getState().queue.length);
  await apply([{ kind: 'text', selector: '[data-sw-id="vue-title"]', text: target }]);
  await page.waitForFunction(
    (n) => window.__cursorSwarm.getState().queue.length >= n,
    queuedBefore + 1,
    { timeout: 20_000 },
  );
  await page.waitForFunction(
    (t) => document.querySelector('[data-sw-id="vue-title"]')?.textContent === t,
    target,
    { timeout: 30_000 },
  );
  await waitIdle(page);

  const probe = await page.evaluate(() => window.__mirrorProbe);
  const mirrors = new Set(probe.map((s) => s.mirror).filter((v) => v !== null));
  const hidden = probe.filter((s) => s.visibility === 'hidden' && s.mirror !== null);
  check('vue-title ends at the requested text', (await textOf(page, '[data-sw-id="vue-title"]')) === target);
  check('vue-title is typed in many steps', mirrors.size >= 5, `${mirrors.size} distinct mirror states`);
  check('real node hides while typing', hidden.length > 0, `${hidden.length} hidden samples`);

  /* ------------------------------------------------------------------ */
  /* 4. Mixed content keeps <strong>                                    */
  /* ------------------------------------------------------------------ */
  const mixedTarget = '混合内容整体重写，加粗片段必须保留。';
  await apply([{ kind: 'text', selector: '[data-sw-id="vue-mixed"]', text: mixedTarget, mode: 'deep' }]);
  await page.waitForFunction(
    (t) => {
      const el = document.querySelector('[data-sw-id="vue-mixed"]');
      return el && el.textContent.replace(/\s+/g, ' ').trim() === t;
    },
    mixedTarget,
    { timeout: 30_000 },
  );
  await waitIdle(page);
  const mixed = await page.evaluate(() => ({
    strong: Boolean(document.querySelector('[data-sw-id="vue-mixed"] strong')),
    strongText: document.querySelector('[data-sw-id="vue-mixed"] strong')?.textContent ?? null,
    hasSwId: document.querySelector('[data-sw-id="vue-mixed"]')?.getAttribute('data-sw-id') ?? null,
  }));
  check('mixed node keeps its <strong> child', mixed.strong);
  check('mixed node keeps its manual id', mixed.hasSwId === 'vue-mixed', `id=${mixed.hasSwId}`);

  /* ------------------------------------------------------------------ */
  /* 5. Auto id vs dynamic list                                          */
  /* ------------------------------------------------------------------ */
  const injected = await page.evaluate(() => {
    const probeEl = document.querySelector('[data-test="auto-id-probe"]');
    const items = [...document.querySelectorAll('[data-test="vf-item"]')];
    return {
      probeId: probeEl?.getAttribute('data-sw-id') ?? null,
      itemCount: items.length,
      itemIds: items.map((el) => el.getAttribute('data-sw-id')),
    };
  });
  check('auto-id-probe carries a sw- id', Boolean(injected.probeId?.startsWith('sw-')), `id=${injected.probeId}`);
  check('v-for rendered 3 items', injected.itemCount === 3, `${injected.itemCount} item(s)`);
  check('v-for items have no auto id', injected.itemIds.every((id) => id === null), JSON.stringify(injected.itemIds));

  /* ------------------------------------------------------------------ */
  /* 6. HMR waits for the cursor replay                                  */
  /* ------------------------------------------------------------------ */
  await page.evaluate(() => {
    window.__hmrSentinel = 'alive';
    window.__hmrSample = { firstMirrorAt: null, textChangedAt: null, before: null };
    const el = document.querySelector('[data-test="vue-hmr"]');
    window.__hmrSample.before = el?.textContent ?? null;
    const timer = setInterval(() => {
      const sample = window.__hmrSample;
      const node = document.querySelector('[data-test="vue-hmr"]');
      if (document.querySelector('[data-sw-mirror]') && sample.firstMirrorAt === null) {
        sample.firstMirrorAt = performance.now();
      }
      if (node && sample.before !== null && node.textContent !== sample.before && sample.textChangedAt === null) {
        sample.textChangedAt = performance.now();
      }
    }, 30);
    setTimeout(() => clearInterval(timer), 30_000);
    window.__writeAt = performance.now();
  });

  const edited = original.replace('>第一版文案<', '>第二版文案<');
  if (edited === original) throw new Error('fixture text marker "第一版文案" is missing');
  const writeAtServer = Date.now();
  await writeFile(SFC, edited, 'utf8');

  await page.waitForFunction(
    () => document.querySelector('[data-test="vue-hmr"]')?.textContent === '第二版文案',
    null,
    { timeout: 25_000 },
  );
  // Let the HMR `update` frame land before reading the traffic log.
  await page.waitForFunction(
    () =>
      window.__hmrTraffic.some((entry) => entry.type === 'update' && entry.paths.some((p) => String(p).includes('App.vue'))),
    null,
    { timeout: 25_000 },
  );

  const hmr = await page.evaluate(() => {
    const sample = window.__hmrSample;
    const update = window.__hmrTraffic.find(
      (entry) => entry.type === 'update' && entry.paths.some((p) => String(p).includes('App.vue')),
    );
    return {
      writeAt: window.__writeAt,
      updateAt: update?.at ?? null,
      firstMirrorAt: sample.firstMirrorAt,
      textChangedAt: sample.textChangedAt,
      sentinel: window.__hmrSentinel,
      text: document.querySelector('[data-test="vue-hmr"]')?.textContent ?? null,
      state: window.__cursorSwarm.getState(),
    };
  });

  // `lastBatch` is useless here: the device runs one service for every page, so
  // a neighbouring fixture's batch can land right behind ours. Search history.
  const recent = (await health()).recentBatches ?? [];
  const ownBatch = recent.find((batch) => batch.file === SFC_REL && batch.source === 'vite');
  check(
    'watcher batch came from the SFC',
    Boolean(ownBatch),
    ownBatch
      ? `file=${ownBatch.file} source=${ownBatch.source} id=${ownBatch.batchId}`
      : `recent=${recent.map((batch) => batch.file).join(',')}`,
  );
  check('HMR applied the new source text', hmr.text === '第二版文案', `text=${hmr.text}`);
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
      (task.file === SFC_REL ||
        ['[data-sw-id="vue-title"]', '[data-sw-id="vue-mixed"]', '[data-sw-id="vue-hmr"]'].includes(
          task.selector,
        )),
  );
  check(
    'HMR edit produced no failed task',
    ownFailures.length === 0,
    ownFailures.map((task) => `${task.selector}:${task.error}`).join(' | '),
  );

  await page.screenshot({ path: 'test/artifacts/07-vue-final.png' });

  /* ================================================================== */
  /* 7. Module 04 · template / script / style / v-if / v-for            */
  /* ================================================================== */

  // The file on disk now holds the second version of the HMR line; every edit
  // below is applied on top of that, never on a stale copy.
  current = edited;

  /* ------------------------------------------------------------------ */
  /* 7a. template: removing an element animates a delete                 */
  /* ------------------------------------------------------------------ */
  // The source diff sees the markup removal itself, so this is the product's
  // own path: write, the watcher/HMR diff emits the delete op, the overlay
  // plays it, and only then may Vite patch the component.
  await startProbe(30);
  const extraTarget = await page.evaluate(() => {
    const node = document.querySelector('[data-test="vue-extra"]');
    const parent = node?.parentElement;
    return node && parent
      ? { id: node.getAttribute('data-sw-id'), parentId: parent.getAttribute('data-sw-id') }
      : null;
  });
  check('template delete: fixture ships the removable element', Boolean(extraTarget), JSON.stringify(extraTarget));
  await applyPatch(
    `\n    <p class="extra" data-sw-id="vue-extra" data-test="vue-extra" data-i18n="extra.line">\n      模板里的临时一行\n    </p>`,
    '',
    'template delete',
  );
  await page.waitForFunction(
    () => document.querySelectorAll('[data-test="vue-extra"]').length === 0,
    null,
    { timeout: 25_000 },
  );
  await waitIdle(page);
  await page.waitForTimeout(400);
  const templateDelete = await readProbe();
  const templateDeleteArtifacts = await artifacts();
  const templateTasks = await page.evaluate(() =>
    window.__cursorSwarm
      .getState()
      .queue.filter((task) => String(task.selector).includes('vue-extra'))
      .map((task) => `${task.kind}:${task.status}`),
  );
  check(
    'template delete: the cursor marked the node before it left',
    templateDelete.filter((sample) => sample.selection > 0).length > 0,
    `${templateDelete.filter((sample) => sample.selection > 0).length} frame(s) with a red selection · ${templateTasks.join('/')}`,
  );
  check(
    'template delete: page and source agree (element gone, not duplicated)',
    (await page.evaluate(() => document.querySelectorAll('[data-test="vue-extra"]').length)) === 0 &&
      !(await readFile(SFC, 'utf8')).includes('vue-extra'),
  );
  check(
    'template delete: the delete task completed (no failed replay)',
    templateTasks.every((task) => task.endsWith(':done')),
    templateTasks.join('/'),
  );
  check(
    'template delete: no temporary overlay node left',
    templateDeleteArtifacts.ghost === 0 &&
      templateDeleteArtifacts.selection === 0 &&
      templateDeleteArtifacts.badge === 0 &&
      templateDeleteArtifacts.mirror === 0 &&
      templateDeleteArtifacts.duplicated.length === 0,
    JSON.stringify(templateDeleteArtifacts),
  );

  /* ------------------------------------------------------------------ */
  /* 7b. script: a ref-driven text keeps updating the real page          */
  /* ------------------------------------------------------------------ */
  const SCRIPT_V1 = '脚本驱动的第一版文案';
  const SCRIPT_V2 = '脚本驱动的第二版文案';
  await startProbe(30);
  await applyPatch("ref(t('script.text'))", `ref('${SCRIPT_V2}')`, 'script ref text');
  await page.waitForFunction(
    (expected) => document.querySelector('[data-test="vue-script-text"]')?.textContent === expected,
    SCRIPT_V2,
    { timeout: 25_000 },
  );
  // One more sample after the patch lands: a 30ms sampler can easily miss the
  // single frame in which the condition becomes true.
  await page.waitForTimeout(150);
  const scriptLanded = await readProbe();
  const scriptStates = [...new Set(scriptLanded.map((sample) => sample.scriptText).filter(Boolean))];
  const scriptVisible = scriptStates.includes(SCRIPT_V2);
  check(
    'script edit: the new ref value reached the real page (not just the file)',
    scriptVisible,
    `states=${scriptStates.join(' → ')} · text=${await textOf(page, '[data-test="vue-script-text"]')}`,
  );

  await startProbe(30);
  await applyAndWait([
    { kind: 'text', selector: '[data-sw-id="vue-script-text"]', beforeText: SCRIPT_V1, afterText: SCRIPT_V2 },
  ]);
  const scriptTyped = await readProbe();
  check(
    'script edit: the cursor retypes the ref-driven node character by character',
    scriptTyped.filter((sample) => sample.mirror > 0).length >= 5,
    `${scriptTyped.filter((sample) => sample.mirror > 0).length} frame(s) with a text mirror`,
  );
  check(
    'script edit: the ref-driven node ends on the source value',
    (await textOf(page, '[data-test="vue-script-text"]')) === SCRIPT_V2,
  );

  /* ------------------------------------------------------------------ */
  /* 7c. style: an SFC <style> block change animates the target          */
  /* ------------------------------------------------------------------ */
  await startProbe(25);
  await applyPatch(
    'color: rgb(125, 211, 252);\n  font-size: 13px;',
    'color: rgb(250, 204, 21);\n  font-size: 17px;',
    'style block',
  );
  await page.waitForTimeout(900);
  const styleSamples = await readProbe();
  const transitioning = styleSamples.filter((sample) => sample.tone && sample.tone.anims > 0).length;
  const between = styleSamples.filter(
    (sample) =>
      sample.tone &&
      sample.tone.color !== 'rgb(125, 211, 252)' &&
      sample.tone.color !== 'rgb(250, 204, 21)',
  ).length;
  const styleFinal = await page.evaluate(() => {
    const el = document.querySelector('[data-test="vue-style"]');
    const cs = getComputedStyle(el);
    return { color: cs.color, size: cs.fontSize, inline: el.getAttribute('style') };
  });
  check(
    'style block: the element transitions instead of snapping',
    transitioning > 0 && between > 0,
    `${transitioning} animating frame(s), ${between} intermediate frame(s)`,
  );
  check(
    'style block: colour + size come from the SFC <style> block, not an inline attribute',
    styleFinal.color === 'rgb(250, 204, 21)' && styleFinal.size === '17px' && styleFinal.inline === null,
    JSON.stringify(styleFinal),
  );

  /* ------------------------------------------------------------------ */
  /* 7d. v-if false -> true: create animation, no duplicate node          */
  /* ------------------------------------------------------------------ */
  await applyPatch('const showConditional = ref(false);', 'const showConditional = ref(true);', 'v-if on');
  await page.waitForFunction(
    () => document.querySelectorAll('[data-test="vue-if"]').length === 1,
    null,
    { timeout: 25_000 },
  );
  const ifNode = await page.evaluate(() => {
    const node = document.querySelector('[data-test="vue-if"]');
    const parent = node.parentElement;
    return {
      html: node.outerHTML,
      id: node.getAttribute('data-sw-id'),
      parentId: parent.getAttribute('data-sw-id'),
      index: [...parent.children].indexOf(node),
    };
  });
  check(
    'v-if false->true: the framework rendered exactly one node',
    (await page.evaluate(() => document.querySelectorAll('[data-test="vue-if"]').length)) === 1,
    JSON.stringify(ifNode).slice(0, 90),
  );
  await startProbe(25);
  await applyAndWait([
    {
      kind: 'create',
      parentSelector: `[data-sw-id="${ifNode.parentId}"]`,
      index: ifNode.index,
      html: ifNode.html,
      selector: `[data-sw-id="${ifNode.id}"]`,
    },
  ]);
  const ifCreate = await readProbe();
  const ifCreateArtifacts = await artifacts();
  check(
    'v-if false->true: the cursor drew the create frame',
    ifCreate.filter((sample) => sample.ghost > 0).length > 0,
    `${ifCreate.filter((sample) => sample.ghost > 0).length} frame(s) with a create ghost`,
  );
  check(
    'v-if false->true: exactly one node afterwards (no temporary node)',
    (await page.evaluate(() => document.querySelectorAll('[data-test="vue-if"]').length)) === 1 &&
      ifCreateArtifacts.ghost === 0 &&
      ifCreateArtifacts.duplicated.length === 0,
    JSON.stringify(ifCreateArtifacts),
  );

  /* ------------------------------------------------------------------ */
  /* 7e. v-if true -> false: delete animation, nothing left behind        */
  /* ------------------------------------------------------------------ */
  await startProbe(25);
  await applyAndWait([
    { kind: 'delete', selector: '[data-sw-id="vue-if"]', parentSelector: '[data-sw-id="vue-if-slot"]' },
  ]);
  await applyPatch('const showConditional = ref(true);', 'const showConditional = ref(false);', 'v-if off');
  await page.waitForFunction(
    () => document.querySelectorAll('[data-test="vue-if"]').length === 0,
    null,
    { timeout: 25_000 },
  );
  await page.waitForTimeout(400);
  const ifDelete = await readProbe();
  const ifDeleteArtifacts = await artifacts();
  check(
    'v-if true->false: the cursor marked the node with a delete selection',
    ifDelete.filter((sample) => sample.selection > 0).length > 0,
    `${ifDelete.filter((sample) => sample.selection > 0).length} frame(s)`,
  );
  check(
    'v-if true->false: no node and no selection left on the page',
    (await page.evaluate(() => document.querySelectorAll('[data-test="vue-if"]').length)) === 0 &&
      ifDeleteArtifacts.selection === 0 &&
      ifDeleteArtifacts.badge === 0,
    JSON.stringify(ifDeleteArtifacts),
  );

  /* ------------------------------------------------------------------ */
  /* 7f. v-for: delete one item                                          */
  /* ------------------------------------------------------------------ */
  const dynBefore = await dynItems();
  check('v-for: script-driven list starts at 3 items', dynBefore.length === 3, dynBefore.join('|'));
  await startProbe(25);
  await applyAndWait([
    { kind: 'delete', selector: '[data-sw-id="vfl-two"]', parentSelector: '[data-sw-id="vf-dyn-list"]' },
  ]);
  await applyPatch("ref(['one', 'two', 'three'])", "ref(['one', 'three'])", 'v-for delete');
  await page.waitForTimeout(900);
  const dynDelete = await readProbe();
  const dynDeleteArtifacts = await artifacts();
  check(
    'v-for delete: the cursor marked the removed item',
    dynDelete.filter((sample) => sample.selection > 0).length > 0,
    `${dynDelete.filter((sample) => sample.selection > 0).length} frame(s)`,
  );
  check(
    'v-for delete: the page keeps the surviving items in source order',
    (await dynItems()).join('|') === 'one|three' && dynDeleteArtifacts.duplicated.length === 0,
    `${(await dynItems()).join('|')} · ${JSON.stringify(dynDeleteArtifacts)}`,
  );

  /* ------------------------------------------------------------------ */
  /* 7g. v-for: swap one pair (move / FLIP, no jitter)                    */
  /* ------------------------------------------------------------------ */
  await startProbe(25);
  await applyAndWait([
    {
      kind: 'reorder',
      parentSelector: '[data-sw-id="vf-dyn-list"]',
      items: ['[data-sw-id="vfl-three"]', '[data-sw-id="vfl-one"]'],
    },
  ]);
  await applyPatch("ref(['one', 'three'])", "ref(['three', 'one'])", 'v-for swap');
  await page.waitForTimeout(900);
  const dynSwap = await readProbe();
  const flipFrames = dynSwap.filter((sample) => sample.dyn.some((item) => item.anims > 0)).length;
  const threeTrace = xTraceOf(dynSwap, 'three');
  const oneTrace = xTraceOf(dynSwap, 'one');
  check(
    'v-for reorder: FLIP ran on the swapped items',
    flipFrames > 0,
    `${flipFrames} frame(s) with an animation`,
  );
  check(
    'v-for reorder: each swapped item travels one way only (no jitter)',
    monotone(threeTrace, -1) && monotone(oneTrace, +1),
    `three ${threeTrace[0]}→${threeTrace[threeTrace.length - 1]} · one ${oneTrace[0]}→${oneTrace[oneTrace.length - 1]} (${threeTrace.length} samples)`,
  );
  check(
    'v-for reorder: final order matches the source',
    (await dynItems()).join('|') === 'three|one',
    (await dynItems()).join('|'),
  );

  /* ------------------------------------------------------------------ */
  /* 7h. v-for: add two items (create, no duplicate ids)                  */
  /* ------------------------------------------------------------------ */
  await applyPatch("ref(['three', 'one'])", "ref(['three', 'one', 'four', 'five'])", 'v-for add');
  await page.waitForFunction(
    () => document.querySelectorAll('[data-test="vf-dyn-item"]').length === 4,
    null,
    { timeout: 25_000 },
  );
  await startProbe(25);
  for (const wanted of ['four', 'five']) {
    const added = await page.evaluate((text) => {
      const node = [...document.querySelectorAll('[data-test="vf-dyn-item"]')].find((el) => el.textContent.trim() === text);
      if (!node) return null;
      const parent = node.parentElement;
      return {
        html: node.outerHTML,
        id: node.getAttribute('data-sw-id'),
        parentId: parent.getAttribute('data-sw-id'),
        index: [...parent.children].indexOf(node),
      };
    }, wanted);
    if (!added) throw new Error(`v-for add: "${wanted}" never appeared on the page`);
    await applyAndWait([
      {
        kind: 'create',
        parentSelector: `[data-sw-id="${added.parentId}"]`,
        index: added.index,
        html: added.html,
        selector: `[data-sw-id="${added.id}"]`,
      },
    ]);
  }
  const dynAdd = await readProbe();
  const dynAddArtifacts = await artifacts();
  const addTasks = await page.evaluate(() =>
    window.__cursorSwarm
      .getState()
      .queue.filter((task) => task.kind === 'create' && ['vfl-four', 'vfl-five'].some((id) => String(task.selector).includes(id)))
      .map((task) => task.status),
  );
  check(
    'v-for add: two items were appended by the script edit',
    (await dynItems()).join('|') === 'three|one|four|five',
    (await dynItems()).join('|'),
  );
  check(
    'v-for add: two create animations completed',
    addTasks.length === 2 && addTasks.every((status) => status === 'done') && dynAdd.filter((s) => s.ghost > 0).length > 0,
    `${addTasks.join('/')} · ${dynAdd.filter((s) => s.ghost > 0).length} ghost frame(s)`,
  );
  check(
    'v-for add: no duplicate id and no temporary node',
    dynAddArtifacts.duplicated.length === 0 &&
      dynAddArtifacts.ghost === 0 &&
      dynAddArtifacts.badge === 0 &&
      dynAddArtifacts.mirror === 0,
    JSON.stringify(dynAddArtifacts),
  );

  /* ------------------------------------------------------------------ */
  /* 7i. HMR keeps working after the structural work                      */
  /* ------------------------------------------------------------------ */
  await startProbe(30);
  await applyPatch('data-i18n="hmr.text">第二版文案<', 'data-i18n="hmr.text">第三版文案<', 'final text');
  await page.waitForFunction(
    () => document.querySelector('[data-test="vue-hmr"]')?.textContent === '第三版文案',
    null,
    { timeout: 25_000 },
  );
  await waitIdle(page);
  await page.waitForTimeout(300);
  const finalHmr = await readProbe();
  const afterFinal = await page.evaluate(() => ({
    sentinel: window.__hmrSentinel,
    hmr: document.querySelector('[data-test="vue-hmr"]')?.textContent ?? null,
    dyn: [...document.querySelectorAll('[data-test="vf-dyn-item"]')].map((el) => el.textContent.trim()),
    vif: document.querySelectorAll('[data-test="vue-if"]').length,
    cursors: window.__cursorSwarm.getState().cursorCount,
    connected: window.__cursorSwarm.getState().connected,
    tone: (() => {
      const el = document.querySelector('[data-test="vue-style"]');
      const cs = el ? getComputedStyle(el) : null;
      return cs ? `${cs.color}/${cs.fontSize}` : null;
    })(),
  }));
  check(
    'cursor still takes a new HMR task after the structural work',
    finalHmr.filter((sample) => sample.mirror > 0).length >= 5,
    `${finalHmr.filter((sample) => sample.mirror > 0).length} typing frame(s)`,
  );
  check('the last HMR did not reload the page', afterFinal.sentinel === 'alive');
  check(
    'page final state matches the edited source',
    afterFinal.hmr === '第三版文案' &&
      afterFinal.dyn.join('|') === 'three|one|four|five' &&
      afterFinal.vif === 0 &&
      afterFinal.tone === 'rgb(250, 204, 21)/17px',
    JSON.stringify(afterFinal),
  );
  check('cursors are still mounted after every hot update', afterFinal.cursors >= 8 && afterFinal.connected);

  await page.screenshot({ path: 'test/artifacts/04-vue.png' });

  /* ------------------------------------------------------------------ */
  /* 8. Console health                                                   */
  /* ------------------------------------------------------------------ */
  const realPageErrors = pageErrors.filter((message) => !message.includes('favicon'));
  const realConsoleErrors = consoleErrors.filter(
    (message) => !message.includes('favicon') && !message.includes('404'),
  );
  check('no page errors (including the module-04 section)', realPageErrors.length === 0, realPageErrors.join(' | '));
  check('no console errors', realConsoleErrors.length === 0, realConsoleErrors.join(' | '));

  void writeAtServer;
} finally {
  if (!restored) {
    await writeFile(SFC, original, 'utf8');
    restored = true;
  }
  await browser.close();
  stopSpawned();
}

console.log('');
if (failures.length) {
  console.error(`VUE E2E FAILED · ${failures.length} check(s): ${failures.join(', ')}`);
  process.exit(1);
}
console.log('VUE E2E PASSED · all acceptance checks');
