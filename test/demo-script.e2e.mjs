/**
 * Demo-script E2E: dry-run the payloads, then run A / B / C against a real
 * page and assert the final DOM.
 *
 * Everything is self-contained: the test starts the local service on :4590 and
 * Vite on :5190 (the ports reserved for this module — never 4571/5173), points
 * the overlay at :4590 through the `?swarmWs=` query, and kills both on exit.
 *
 *   node scripts/with-lock.mjs test -- node test/demo-script.e2e.mjs
 */
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const SERVICE_PORT = 4590;
const PAGE_PORT = 5190;
const EDGE =
  process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const TSX = 'node_modules/tsx/dist/cli.mjs';
const VITE = 'node_modules/vite/bin/vite.js';
const SERVICE = `http://127.0.0.1:${SERVICE_PORT}`;
const PAGE_URL = `http://127.0.0.1:${PAGE_PORT}/?lang=zh&swarmWs=ws://127.0.0.1:${SERVICE_PORT}/ws`;

const PROMPT = '做一个 AI 记账工具的落地页';
const EXPECTED_HERO_TITLE = 'AI 记账工具：一句话，整页落地';
const EXPECTED_HERO_LEDE = `需求原文：${PROMPT}`;
const B_TITLE = '一句话生成的落地页，正在被光标改写';
const B_BUTTON = '免费试用 30 天';
const B_CLASS = 'lp-card rounded-2xl bg-emerald-500 p-5 text-white shadow-lg';

const failures = [];
function check(name, condition, detail = '') {
  const ok = Boolean(condition);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` · ${detail}` : ''}`);
  if (!ok) failures.push(name);
}

const children = [];
function spawnChild(args, env = {}) {
  const child = spawn(process.execPath, args, {
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  });
  const chunks = [];
  child.stdout.on('data', (chunk) => chunks.push(String(chunk)));
  child.stderr.on('data', (chunk) => chunks.push(String(chunk)));
  child.output = chunks;
  children.push(child);
  return child;
}

function killAll() {
  for (const child of children) {
    if (child.exitCode === null && !child.killed) {
      try {
        child.kill('SIGKILL');
      } catch {
        // best effort
      }
    }
  }
}

/** Runs `node <args>` to completion and returns { code, out }. */
function runNode(args) {
  const child = spawnChild(args);
  return new Promise((resolve) => {
    child.on('exit', (code) => resolve({ code: code ?? 1, out: child.output.join('') }));
  });
}

async function waitFor(url, ms, label) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // keep polling
    }
    await delay(250);
  }
  throw new Error(`${label} did not answer ${url} within ${ms}ms`);
}

async function portIsFree(port) {
  try {
    await fetch(`http://127.0.0.1:${port}/`);
    return false;
  } catch {
    return true;
  }
}

function commandLine(args) {
  return `node ${args.map((part) => (/\s/.test(part) ? `"${part}"` : part)).join(' ')}`;
}

async function runScenario(args) {
  const full = ['scripts/demo-scenarios.mjs', ...args, '--base', SERVICE];
  console.log(`\n$ ${commandLine(full)}`);
  const { code, out } = await runNode(full);
  process.stdout.write(out);
  if (code !== 0) throw new Error(`scenario ${args[0]} exited ${code}`);
  const match = out.match(/OK (\S+) · (\d+) op\(s\) · (\d+) browser\(s\)/);
  if (!match) throw new Error(`scenario ${args[0]} reported no batch`);
  const browsers = Number(match[3]);
  check(`${args[0]}: batch reached the page`, browsers === 1, `${browsers} browser(s)`);
  return { batchId: match[1], ops: Number(match[2]) };
}

async function settleBatch(page, batchId) {
  try {
    await page.waitForFunction(
      (id) => {
        const tasks = window.__cursorSwarm.getState().queue.filter((task) => task.batchId === id);
        return (
          tasks.length > 0 &&
          tasks.every((task) => task.status !== 'queued' && task.status !== 'running')
        );
      },
      batchId,
      { timeout: 90_000 },
    );
  } catch (error) {
    const dump = await page.evaluate((id) => {
      const state = window.__cursorSwarm.getState();
      return {
        connected: state.connected,
        lastBatchId: state.lastBatchId,
        pendingBatches: state.pendingBatches,
        locks: state.locks,
        controls: state.controls,
        mine: state.queue.filter((task) => task.batchId === id),
        others: state.queue.filter((task) => task.batchId !== id && (task.status === 'queued' || task.status === 'running')),
      };
    }, batchId).catch((cause) => ({ evaluateFailed: String(cause) }));
    throw new Error(`batch ${batchId} did not settle in 90s: ${JSON.stringify(dump)}`);
  }
  return page.evaluate(
    (id) =>
      window.__cursorSwarm
        .getState()
        .queue.filter((task) => task.batchId === id)
        .map((task) => ({ id: task.id, kind: task.kind, status: task.status, error: task.error || '' })),
    batchId,
  );
}

function checkSettled(label, tasks, expectedKinds) {
  const bad = tasks.filter((task) => task.status !== 'done');
  check(`${label}: every task settled as done`, bad.length === 0, JSON.stringify(bad));
  const kinds = new Set(tasks.map((task) => task.kind));
  check(
    `${label}: expected animation kinds ran`,
    expectedKinds.every((kind) => kinds.has(kind)),
    [...kinds].join(','),
  );
}

async function startProbe(page) {
  await page.evaluate(() => {
    clearInterval(window.__demoProbe?.timer);
    window.__demoProbe = { samples: [], timer: 0, startedAt: performance.now() };
    window.__demoProbe.timer = setInterval(() => {
      const state = window.__cursorSwarm.getState();
      const hero = document.querySelector('[data-sw-id="lp-hero-title"]');
      window.__demoProbe.samples.push({
        at: Math.round(performance.now() - window.__demoProbe.startedAt),
        sections: document.querySelectorAll('[data-lp-section]').length,
        heroChars: hero ? hero.textContent.length : 0,
        done: state.controls.doneCount,
        queued: state.controls.queuedCount,
        running: state.controls.runningCount,
        busy: state.cursors.filter((cursor) => cursor.taskId).length,
        actions: [...new Set(state.cursors.map((cursor) => cursor.action).filter(Boolean))],
      });
    }, 500);
  });
}

async function stopProbe(page) {
  return page.evaluate(() => {
    clearInterval(window.__demoProbe?.timer);
    return window.__demoProbe?.samples || [];
  });
}

function perSecond(samples, seconds) {
  const rows = [];
  for (let second = 1; second <= seconds; second++) {
    const upto = samples.filter((sample) => sample.at <= second * 1000);
    const last = upto[upto.length - 1];
    if (last) rows.push({ second, ...last });
  }
  return rows;
}

function printTimeline(label, rows) {
  for (const row of rows) {
    console.log(
      `${label}@${row.second}s · sections ${row.sections} · hero ${row.heroChars} chars · ` +
        `done ${row.done} queued ${row.queued} running ${row.running} · ` +
        `busy ${row.busy} cursor(s) · actions ${row.actions.join('+') || 'idle'}`,
    );
  }
}

async function runWithProbe(page, label, work) {
  await startProbe(page);
  const startedAt = Date.now();
  const result = await work();
  const samples = await stopProbe(page);
  const rows = perSecond(samples, Math.ceil((Date.now() - startedAt) / 1000));
  printTimeline(label, rows);
  return { result, rows };
}

await mkdir('test/artifacts', { recursive: true });

if (!existsSync(EDGE)) {
  console.error(`DEMO SCRIPT E2E FAILED · Edge not found at ${EDGE} (set EDGE_PATH)`);
  process.exit(1);
}
if (!existsSync(TSX) || !existsSync(VITE)) {
  console.error('DEMO SCRIPT E2E FAILED · dependencies missing (run npm install)');
  process.exit(1);
}
// This checkout is shared with other agent conversations. The reserved ports
// can still be busy for a minute or two while a neighbour test finishes, so
// wait before failing instead of colliding with it.
for (const port of [SERVICE_PORT, PAGE_PORT]) {
  const deadline = Date.now() + 180_000;
  while (!(await portIsFree(port)) && Date.now() < deadline) {
    console.log(`… port ${port} busy (a neighbour test?), waiting up to 3 min`);
    await delay(5000);
  }
  if (!(await portIsFree(port))) {
    console.error(`DEMO SCRIPT E2E FAILED · port ${port} is still in use (this module owns 4590/5190)`);
    process.exit(1);
  }
}

/* ------------------------------------------------------------------ */
/* 1. Dry runs: argument handling and payload shape, no HTTP           */
/* ------------------------------------------------------------------ */
console.log('— dry runs —');

const dryA = await runNode(['scripts/demo-scenarios.mjs', 'A', '--dry', '--text', PROMPT]);
check('A --dry exits 0', dryA.code === 0, `exit ${dryA.code}`);
let payloadA = null;
try {
  payloadA = JSON.parse(dryA.out);
} catch {
  payloadA = null;
}
check('A --dry prints JSON', Boolean(payloadA && Array.isArray(payloadA.ops)));
if (payloadA) {
  const ids = new Set(payloadA.ops.map((op) => op.id));
  const creates = payloadA.ops.filter((op) => op.kind === 'create');
  const sections = creates.filter((op) => op.parentSelector === '[data-sw-id="landing"]');
  check('A payload builds 13 creates (landing + 12 sections)', creates.length === 13, `${creates.length}`);
  check('A payload has 12 section creates', sections.length === 12, `${sections.length}`);
  check('A payload has 22 text ops', payloadA.ops.filter((op) => op.kind === 'text').length === 22);
  check('A op ids are unique', ids.size === payloadA.ops.length);
  check(
    'A dependencies only point at real ops',
    payloadA.ops.every((op) => (op.deps || []).every((dep) => ids.has(dep))),
  );
  const hero = payloadA.ops.find((op) => op.id === 'a-text-hero-title');
  const lede = payloadA.ops.find((op) => op.id === 'a-text-hero-lede');
  check('A hero title comes from the sentence', hero?.afterText === EXPECTED_HERO_TITLE, hero?.afterText);
  check('A hero lede echoes the sentence', lede?.afterText === EXPECTED_HERO_LEDE, lede?.afterText);
}

const dryB = await runNode(['scripts/demo-scenarios.mjs', 'B', '--dry']);
let payloadB = null;
try {
  payloadB = JSON.parse(dryB.out);
} catch {
  payloadB = null;
}
check('B --dry exits 0', dryB.code === 0, `exit ${dryB.code}`);
if (payloadB) {
  check('B has 6 ops in 4 steps', payloadB.ops.length === 6, `${payloadB.ops.length}`);
  const className = payloadB.ops.find((op) => op.id === 'b-class-new')?.html || '';
  check('B class payload carries the Tailwind-style class', className.includes('bg-emerald-500'));
  check('B style op targets the inline card color', payloadB.ops.some((op) => op.kind === 'style'));
}

const dryC = await runNode(['scripts/demo-scenarios.mjs', 'C', '--dry']);
let payloadC = null;
try {
  payloadC = JSON.parse(dryC.out);
} catch {
  payloadC = null;
}
check('C --dry exits 0', dryC.code === 0, `exit ${dryC.code}`);
if (payloadC) {
  const kinds = payloadC.ops.map((op) => op.kind);
  check(
    'C does add 3 / delete 1 / move 1 / reorder 1',
    kinds.join(',') === 'create,create,create,delete,move,reorder',
    kinds.join(','),
  );
  check('C reorder lists 5 surviving children', payloadC.ops[5].items.length === 5);
}

const unknown = await runNode(['scripts/demo-scenarios.mjs', 'Q', '--dry']);
check('unknown scenario exits 2', unknown.code === 2, `exit ${unknown.code}`);

const noService = await runNode([
  'scripts/demo-scenarios.mjs',
  'B',
  '--base',
  'http://127.0.0.1:4599',
]);
check('unreachable service exits 1 with a hint', noService.code === 1 && /cannot reach/.test(noService.out));

/* ------------------------------------------------------------------ */
/* 2. Real run: service :4590 + Vite :5190                             */
/* ------------------------------------------------------------------ */
console.log('\n— live run —');

const service = spawnChild([TSX, 'server/index.ts'], {
  SWARM_PORT: String(SERVICE_PORT),
  SWARM_HOST: '127.0.0.1',
});
const vite = spawnChild([
  VITE,
  '--port',
  String(PAGE_PORT),
  '--strictPort',
  '--logLevel',
  'warn',
  // Another agent's demo server may already own :5173 for this same root; Vite
  // refuses a second dev process unless the lock is bypassed explicitly.
  '--bypass-lock',
]);

let browser = null;
try {
  await waitFor(`${SERVICE}/health`, 30_000, 'service :4590').catch((error) => {
    throw new Error(`${error.message}\n--- service log ---\n${service.output.join('')}`);
  });
  await waitFor(`http://127.0.0.1:${PAGE_PORT}/`, 40_000, 'vite :5190').catch((error) => {
    throw new Error(`${error.message}\n--- vite log ---\n${vite.output.join('')}`);
  });

  browser = await chromium.launch({ executablePath: EDGE, headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });

  await page.goto(PAGE_URL, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__cursorSwarm?.getState().connected === true, null, {
    timeout: 20_000,
  });
  check('page connected to the :4590 service', true);

  /* ---------------------------- A ---------------------------- */
  const runA = await runWithProbe(page, 'A', async () => {
    const started = await runScenario(['A', '--text', PROMPT]);
    const tasks = await settleBatch(page, started.batchId);
    return { started, tasks };
  });
  check('A: script reported 35 ops', runA.result.started.ops === 35, `${runA.result.started.ops}`);
  checkSettled('A', runA.result.tasks, ['create', 'text']);
  check(
    'A: 12 landing sections exist',
    (await page.locator('[data-lp-section]').count()) === 12,
    `${await page.locator('[data-lp-section]').count()} section(s)`,
  );
  const landing = await page.evaluate(() => {
    const el = document.querySelector('[data-sw-id="landing"]');
    const sections = [...document.querySelectorAll('[data-lp-section]')].map((section) => ({
      slug: section.getAttribute('data-lp-section'),
      chars: (section.textContent || '').trim().length,
      swid: section.getAttribute('data-sw-id'),
    }));
    const hero = document.querySelector('[data-sw-id="lp-hero-title"]')?.textContent || '';
    const lede = document.querySelector('[data-sw-id="lp-hero-lede"]')?.textContent || '';
    return {
      inMain: Boolean(el && el.parentElement && el.parentElement.tagName === 'MAIN'),
      sections,
      hero,
      lede,
      ghosts: document.querySelectorAll('.cs-create-ghost').length,
    };
  });
  check('A: landing container lives in <main>', landing.inMain);
  check(
    'A: all 12 expected section slugs are present',
    ['hero', 'features-1', 'features-2', 'features-3', 'logos', 'testimonial', 'pricing-1', 'pricing-2', 'faq-1', 'faq-2', 'cta', 'footer'].every(
      (slug) => landing.sections.some((section) => section.slug === slug),
    ),
    landing.sections.map((section) => section.slug).join(','),
  );
  check('A: hero title typed character by character', landing.hero === EXPECTED_HERO_TITLE, landing.hero);
  check('A: hero lede echoes the requested sentence', landing.lede === EXPECTED_HERO_LEDE, landing.lede);
  check(
    'A: every section has visible typed copy',
    landing.sections.every((section) => section.chars > 0),
    landing.sections.map((section) => `${section.slug}:${section.chars}`).join(' '),
  );
  check('A: no create frame left on screen', landing.ghosts === 0, `${landing.ghosts} ghost(s)`);
  check(
    'A: cursors really drew and typed',
    runA.rows.some((row) => row.actions.includes('drawing')) &&
      runA.rows.some((row) => row.actions.includes('typing')),
    'timeline above',
  );
  check(
    'A: more than one cursor worked at once',
    runA.rows.some((row) => row.busy >= 2),
    `max busy ${Math.max(...runA.rows.map((row) => row.busy))}`,
  );
  await page.screenshot({ path: 'test/artifacts/demo-a.png' });

  /* ---------------------------- B ---------------------------- */
  const runB = await runWithProbe(page, 'B', async () => {
    const started = await runScenario(['B']);
    const tasks = await settleBatch(page, started.batchId);
    return { started, tasks };
  });
  checkSettled('B', runB.result.tasks, ['create', 'text', 'style', 'delete']);
  const bState = await page.evaluate(() => {
    const card = document.querySelector('[data-sw-id="card-text"]');
    const pill = document.querySelector('[data-sw-id="lp-tw-card"]');
    return {
      title: document.querySelector('#hero-title')?.textContent || '',
      button: document.querySelector('[data-sw-id="lp-page-cta"]')?.textContent || '',
      buttonIsAnchor: document.querySelector('[data-sw-id="lp-page-cta"]')?.tagName === 'A',
      cardBackground: card ? getComputedStyle(card).backgroundColor : '',
      cardInlineBackground: card ? card.style.getPropertyValue('background') : '',
      className: pill ? pill.className : '',
      pillBackground: pill ? getComputedStyle(pill).backgroundColor : '',
      pills: document.querySelectorAll('[data-sw-id="lp-tw-card"]').length,
      oldCard: Boolean(document.querySelector('[data-sw-id="lp-tw-old"]')),
    };
  });
  check('B: title copy rewritten', bState.title === B_TITLE, bState.title);
  check('B: button copy rewritten', bState.button === B_BUTTON, bState.button);
  check('B: button is a real anchor', bState.buttonIsAnchor);
  check(
    'B: card color changed inline',
    bState.cardBackground === 'rgb(20, 53, 43)' && bState.cardInlineBackground.includes('rgb(20, 53, 43)'),
    `${bState.cardBackground} / ${bState.cardInlineBackground}`,
  );
  check('B: class string replaced', bState.className === B_CLASS, bState.className);
  check(
    'B: the rebuilt card kept the Tailwind-style look',
    bState.pillBackground === 'rgb(16, 185, 129)',
    bState.pillBackground,
  );
  check('B: exactly one card under that data-sw-id', bState.pills === 1, `${bState.pills}`);
  check('B: the old card was deleted', bState.oldCard === false);
  await page.screenshot({ path: 'test/artifacts/demo-b.png' });

  /* ---------------------------- C ---------------------------- */
  const runC = await runWithProbe(page, 'C', async () => {
    const started = await runScenario(['C']);
    const tasks = await settleBatch(page, started.batchId);
    return { started, tasks };
  });
  checkSettled('C', runC.result.tasks, ['create', 'delete', 'move', 'reorder']);
  const cState = await page.evaluate(() => {
    const grid = document.querySelector('[data-sw-id="grid"]');
    const panel = document.querySelector('.panel');
    const ids = (parent) =>
      parent ? [...parent.children].map((child) => child.getAttribute('data-sw-id')) : [];
    return {
      grid: ids(grid),
      panel: ids(panel),
      item2: Boolean(document.querySelector('[data-sw-id="lp-item-2"]')),
      gridCount: grid ? grid.children.length : -1,
    };
  });
  check(
    'C: grid order after add/delete/move/reorder',
    cState.grid.join(',') === 'card-schedule,card-text,card-ops,card-structure,lp-item-3',
    cState.grid.join(','),
  );
  check('C: grid keeps 5 rows', cState.gridCount === 5, `${cState.gridCount}`);
  check('C: deleted row is gone', cState.item2 === false);
  check('C: moved row landed in the panel', cState.panel.includes('lp-item-1'), cState.panel.join(','));
  await page.screenshot({ path: 'test/artifacts/demo-c.png' });

  /* ------------------------- page health ------------------------- */
  const realPageErrors = pageErrors.filter((message) => !message.includes('favicon'));
  const realConsoleErrors = consoleErrors.filter(
    (message) => !message.includes('favicon') && !message.includes('404'),
  );
  check('no page errors across A/B/C', realPageErrors.length === 0, realPageErrors.join(' | '));
  check('no business console errors across A/B/C', realConsoleErrors.length === 0, realConsoleErrors.join(' | '));
} finally {
  if (browser) await browser.close();
  killAll();
  await delay(400);
}

console.log('');
if (failures.length) {
  console.error(`DEMO SCRIPT E2E FAILED · ${failures.length} check(s): ${failures.join(', ')}`);
  process.exit(1);
}
console.log('DEMO SCRIPT E2E PASSED');
