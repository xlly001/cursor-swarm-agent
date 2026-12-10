#!/usr/bin/env node
/**
 * Bridge E2E: the DOM → runtime bridge (module "bridge").
 *
 * what this proves, against a real browser and the real service:
 *
 *  1. the playground registers its runtime targets on `window.cursorSwarmBridge`
 *     before any op arrives;
 *  2. a `bridge` tween is driven by a cursor — it goes `working` while the value
 *     interpolates and the page's own `set()` lands the final value;
 *  3. a hex colour tween lands on the exact colour;
 *  4. `action: 'call'` reaches the page method and puts the scene back;
 *  5. an unregistered target settles without breaking the page.
 *
 * Usage: node scripts/with-lock.mjs test -- node test/bridge.e2e.mjs
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { bridgePayload } from '../cli/ops.mjs';

const PORT = 4593;
const BASE = `http://127.0.0.1:${PORT}`;
const ROOT = path.resolve(import.meta.dirname, '..');
const ARTIFACTS = path.join(ROOT, 'test', 'artifacts');
mkdirSync(ARTIFACTS, { recursive: true });

const EDGE_CANDIDATES = [
  process.env.EDGE_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/usr/bin/microsoft-edge',
].filter(Boolean);
const EDGE = EDGE_CANDIDATES.find((file) => existsSync(file));

const checks = [];
function check(label, ok, detail = '') {
  checks.push({ label, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` · ${detail}` : ''}`);
}

if (!EDGE) {
  console.error('BRIDGE E2E FAILED · Edge not found (set EDGE_PATH)');
  process.exit(1);
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A server left behind by an aborted run keeps the port and silently serves the
// *old* build: `/apply` answers 200, the new page never receives the op. Refuse
// to run in that state instead of reporting a mysterious failure.
await (async () => {
  try {
    const res = await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(1200) });
    if (res.ok) {
      console.error(`BRIDGE E2E FAILED · port ${PORT} is already served by another instance; stop it first`);
      process.exit(1);
    }
  } catch {
    /* free port */
  }
})();

const server = spawn(process.execPath, ['dist/server.mjs'], {
  cwd: ROOT,
  env: { ...process.env, SWARM_PORT: String(PORT), SWARM_HOST: '127.0.0.1' },
  stdio: ['ignore', 'ignore', 'ignore'],
});

for (let i = 0; i < 60; i += 1) {
  try {
    if ((await fetch(`${BASE}/health`)).ok) break;
  } catch {
    /* not ready */
  }
  await wait(250);
}

const browser = await chromium.launch({ executablePath: EDGE, headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const pageErrors = [];
const consoleErrors = [];
page.on('pageerror', (error) => pageErrors.push(error.message));
page.on('console', (message) => {
  // `Failed to load resource` is the browser's own 404 line (favicon etc.);
  // this suite is about the bridge, not about static assets.
  if (message.type() === 'error' && !/Failed to load resource/i.test(message.text())) {
    consoleErrors.push(message.text());
  }
});

try {
  await page.goto(`${BASE}/?agents=8`, { waitUntil: 'load' });
  await page.waitForFunction(() => window.__cursorSwarm?.getState().connected === true, null, { timeout: 20000 });
  // The intro panel is a DOM overlay above the page; it never intercepts the
  // ops, so the suite leaves it alone instead of clicking through the tour.
  await page.waitForFunction(() => window.cursorSwarmBridge?.has('cube-spin') === true, null, {
    timeout: 20000,
  });

  const targets = await page.evaluate(() => window.cursorSwarmBridge.list().map((entry) => entry.key));
  check('1: playground registers runtime targets', targets.length >= 3, targets.join(', '));

  // Let the intro formation land: during it every cursor is `flying` to its
  // slot, and a task would simply wait in the queue.
  await page.waitForFunction(
    () => window.__cursorSwarm.getState().cursors.some((cursor) => cursor.mode === 'idle'),
    null,
    { timeout: 15000 },
  );
  await wait(600);

  const apply = (payload) =>
    page.evaluate(async (body) => {
      const res = await fetch('/apply', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: await res.json().catch(() => ({})) };
    }, payload);

  const startTransform = await page.evaluate(
    () => document.getElementById('cube').style.transform || '',
  );

  const spin = await apply(
    bridgePayload({ selector: '#scene', target: 'cube-spin', prop: 'rotateY', to: 180, duration: 1200 }),
  );
  check('2a: bridge tween is accepted and broadcast', spin.status === 200 && spin.body.broadcast === true, `status ${spin.status}`);

  await wait(400);
  const probe = await page.evaluate(() => {
    const st = window.__cursorSwarm.getState();
    return {
      queue: st.queue.map((task) => `${task.kind}:${task.status}`),
      paused: st.controls?.paused,
      counters: st.controls,
      events: st.events.slice(-4).map((event) => `${event.type}:${event.kind ?? ''}`),
    };
  });
  check('2a2: the task reaches the page queue', probe.queue.includes('bridge:running') || probe.queue.includes('bridge:queued'), JSON.stringify(probe).slice(0, 300));

  let workingPeak = 0;
  const midValues = [];
  for (let i = 0; i < 14; i += 1) {
    await wait(200);
    const state = await page.evaluate(() => {
      const st = window.__cursorSwarm.getState();
      const working = st.cursors.filter((cursor) => cursor.mode === 'working');
      return {
        working: working.length,
        actions: [...new Set(working.map((cursor) => cursor.action))],
        transform: document.getElementById('cube').style.transform,
      };
    });
    workingPeak = Math.max(workingPeak, state.working);
    midValues.push(state.transform);
    if (i === 5) await page.screenshot({ path: path.join(ARTIFACTS, 'bridge-mid.png') });
  }
  const finalTransform = await page.evaluate(() => document.getElementById('cube').style.transform);
  const numeric = midValues
    .join(' ')
    .match(/rotateY\(([-0-9.]+)deg\)/g)
    ?.map((hit) => Number(hit.replace(/[^-0-9.]/g, ''))) ?? [];
  const progressed = numeric.some((value) => value > -24 && value < 180);

  check('2b: a cursor drives the tween (working while it runs)', workingPeak >= 1, `peak ${workingPeak}`);
  check('2c: the value interpolates instead of jumping', progressed, numeric.slice(0, 4).join(' → '));
  check('2d: the page lands the final value', /rotateY\(180deg\)/.test(finalTransform), finalTransform);
  check('2e: start pose differs from end pose', startTransform !== finalTransform, `${startTransform || '(none)'} → ${finalTransform}`);

  const color = await apply(
    bridgePayload({ target: 'cube-color', prop: 'color', to: '#f472b6', duration: 600 }),
  );
  await wait(1600);
  const painted = await page.evaluate(() =>
    document.getElementById('cube').style.getPropertyValue('--cube-accent').trim(),
  );
  check('3: hex colour tween lands on the exact value', color.status === 200 && painted === '#f472b6', painted);

  const reset = await apply(bridgePayload({ target: 'cube-reset', prop: 'reset', action: 'call' }));
  await wait(1400);
  const resetState = await page.evaluate(() => ({
    transform: document.getElementById('cube').style.transform,
    color: document.getElementById('cube').style.getPropertyValue('--cube-accent').trim(),
  }));
  check(
    '4: call() reaches the page method',
    reset.status === 200 && /rotateY\(-24deg\)/.test(resetState.transform) && resetState.color === '#7dd3fc',
    `${resetState.transform} · ${resetState.color}`,
  );

  const missing = await apply(bridgePayload({ target: 'not-registered', prop: 'x', to: 1 }));
  await wait(1200);
  const drained = await page.evaluate(() => {
    const st = window.__cursorSwarm.getState();
    return { queued: st.queue?.queued ?? 0, running: st.queue?.running ?? 0 };
  });
  check(
    '5: an unregistered target settles without wedging the queue',
    missing.status === 200 && drained.queued === 0 && drained.running === 0,
    JSON.stringify(drained),
  );

  check('6: no page errors', pageErrors.length === 0, pageErrors.join(' | ') || 'none');
  check('7: no console errors', consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | ') || 'none');
} finally {
  await browser.close().catch(() => undefined);
  server.kill('SIGTERM');
}

const failures = checks.filter((entry) => !entry.ok);
if (failures.length) {
  console.error(`\nBRIDGE E2E FAILED · ${failures.length} check(s): ${failures.map((f) => f.label).join(', ')}`);
  process.exit(1);
}
console.log('\nBRIDGE E2E PASSED · all acceptance checks');
