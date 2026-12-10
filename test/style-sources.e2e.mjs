import { spawn } from 'node:child_process';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { platform } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';

/**
 * 06 · style sources.
 *
 * One fixture, three style sources, each driven by a *real* source edit:
 *   - `class` rename in a watched HTML file  → transition + chip, class lands
 *   - Tailwind utility swap (`bg-blue-500` → `bg-emerald-500`) → computed color
 *   - `app.css` rule edit → the matching nodes get a 360ms ring, nothing else flashes
 *
 * Own service (4585) and own Vite port (5185): the demo keeps 4571 / 5173.
 */
const PORT = 4585;
const APP_PORT = 5185;
const API = `http://127.0.0.1:${PORT}`;
const URL = `http://127.0.0.1:${APP_PORT}/?lang=zh`;

const FIXTURE = 'test/fixtures/style-sources';
const CSS_FILE = `${FIXTURE}/app.css`;
const SNIPPET = `${FIXTURE}/snippet.html`;
const ARTIFACTS = 'test/artifacts';
const PANEL = '[data-sw-id="panel"]';
const SWATCH = '[data-sw-id="swatch"]';
const NOTE = '[data-sw-id="panel-note"]';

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
  const candidates = defaults[platform()] || [];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    `No Microsoft Edge found for ${platform()}. Tried:\n${candidates.join('\n')}\n` +
      'Install Edge or set SWARM_BROWSER to the browser executable path.',
  );
}

async function isUp(url) {
  try {
    const response = await fetch(url);
    return response.ok;
  } catch {
    return false;
  }
}

async function waitFor(url, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isUp(url)) return;
    await delay(300);
  }
  throw new Error(`${label} did not come up at ${url} within ${timeoutMs}ms`);
}

const children = [];
function launch(script, args, env, logPath) {
  const out = createWriteStream(logPath, { flags: 'w' });
  const child = spawn(process.execPath, [script, ...args], {
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  });
  child.stdout.pipe(out);
  child.stderr.pipe(out);
  children.push(child);
  return child;
}

function stopChildren() {
  for (const child of children) {
    if (child.killed || child.exitCode !== null) continue;
    try {
      if (platform() === 'win32') {
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      } else {
        child.kill('SIGTERM');
      }
    } catch {
      // best effort
    }
  }
}

const mark = (page) => page.evaluate(() => ((window.__mark = performance.now()), window.__mark));
const since = (page, at) =>
  page.evaluate(
    (from) => window.__styleSamples.filter((sample) => sample.at > from),
    at,
  );

await mkdir(ARTIFACTS, { recursive: true });

const originalCss = await readFile(CSS_FILE, 'utf8');
const originalSnippet = await readFile(SNIPPET, 'utf8');
const cssEdited = originalCss.replace('color: #94a3b8;', 'color: #f87171;');
if (cssEdited === originalCss) throw new Error('fixture app.css has no ".panel__note color" marker');

const browserPath = resolveBrowser();

if (await isUp(`${API}/health`)) {
  console.log(`PASS  local service already listening on :${PORT}`);
} else {
  const tsxCli = path.resolve('node_modules/tsx/dist/cli.mjs');
  if (!existsSync(tsxCli)) throw new Error('tsx is missing; run "npm install" first');
  launch(tsxCli, ['server/index.ts'], { ...process.env, SWARM_PORT: String(PORT) }, `${ARTIFACTS}/06-style-server.log`);
  await waitFor(`${API}/health`, 20_000, 'local service');
  console.log(`PASS  local service started on :${PORT}`);
}

if (await isUp(`http://127.0.0.1:${APP_PORT}/`)) {
  console.log(`PASS  Vite already listening on :${APP_PORT}`);
} else {
  const viteCli = path.resolve('node_modules/vite/bin/vite.js');
  if (!existsSync(viteCli)) throw new Error('vite is missing; run "npm install" first');
  launch(
    viteCli,
    ['--config', `${FIXTURE}/vite.config.ts`],
    { ...process.env },
    `${ARTIFACTS}/06-style-vite.log`,
  );
  await waitFor(`http://127.0.0.1:${APP_PORT}/`, 30_000, 'style fixture');
  console.log(`PASS  style fixture started on :${APP_PORT}`);
}

const browser = await chromium.launch({ executablePath: browserPath, headless: true });
const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
const pageErrors = [];
const consoleErrors = [];
page.on('pageerror', (error) => pageErrors.push(error.message));
page.on('console', (message) => {
  if (message.type() === 'error') consoleErrors.push(message.text());
});

let restored = false;

try {
  await page.goto(URL, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__cursorSwarm?.getState().connected === true, null, {
    timeout: 25_000,
  });
  await page.waitForFunction(
    () =>
      document.documentElement.dataset.demoReady === 'true' &&
      document.querySelector('[data-sw-id="panel"]') &&
      document.querySelector('[data-sw-id="swatch"]'),
    null,
    { timeout: 20_000 },
  );
  await page.evaluate(() => {
    window.__styleSentinel = 'alive';
  });

  const start = await page.evaluate(() => ({
    cursors: window.__cursorSwarm.getState().cursorCount,
    panelClass: document.querySelector('[data-sw-id="panel"]').className,
    swatchBg: getComputedStyle(document.querySelector('[data-sw-id="swatch"]')).backgroundColor,
    noteColor: getComputedStyle(document.querySelector('[data-sw-id="panel-note"]')).color,
  }));
  check('at least 8 cursors mounted', start.cursors >= 8, `found ${start.cursors}`);
  check('panel starts on the before class', start.panelClass === 'panel accent-blue p-4', `class=${start.panelClass}`);
  check('swatch starts blue', start.swatchBg === 'rgb(59, 130, 246)', `bg=${start.swatchBg}`);
  check('note starts on the before color', start.noteColor === 'rgb(148, 163, 184)', `color=${start.noteColor}`);

  // One sampler for the whole run: every assertion below reads the same trace.
  await page.evaluate(() => {
    window.__styleSamples = [];
    window.__styleSampler = setInterval(() => {
      const panel = document.querySelector('[data-sw-id="panel"]');
      const swatch = document.querySelector('[data-sw-id="swatch"]');
      const note = document.querySelector('[data-sw-id="panel-note"]');
      window.__styleSamples.push({
        at: performance.now(),
        panelClass: panel ? panel.className : null,
        padTop: panel ? getComputedStyle(panel).paddingTop : null,
        noteColor: note ? getComputedStyle(note).color : null,
        swatchBg: swatch ? getComputedStyle(swatch).backgroundColor : null,
        chip: Boolean(document.querySelector('.cs-style-chip')),
        ring: Boolean(document.querySelector('.cs-style-ring')),
        anims: panel ? panel.getAnimations().length : 0,
      });
    }, 20);
    setTimeout(() => clearInterval(window.__styleSampler), 60_000);
  });

  /* ------------------------------------------------------------------ */
  /* 1. class rename (add / remove / replace) from a real source edit     */
  /* ------------------------------------------------------------------ */
  const classAt = await mark(page);
  let snippet = originalSnippet.replace(
    'class="panel accent-blue p-4"',
    'class="panel accent-emerald p-6 badge"',
  );
  await writeFile(SNIPPET, snippet, 'utf8');
  const expectedClass = 'panel accent-emerald p-6 badge';
  await page.waitForFunction(
    ({ selector, want }) => document.querySelector(selector)?.className === want,
    { selector: PANEL, want: expectedClass },
    { timeout: 20_000 },
  );
  // The class lands at the *start* of the 360ms transition: keep sampling past
  // the end of it so interpolation and the ring are actually observable.
  await page.waitForTimeout(800);
  const classSamples = await since(page, classAt);
  const classChips = classSamples.filter((sample) => sample.chip).length;
  const classRings = classSamples.filter((sample) => sample.ring).length;
  const classAnims = classSamples.filter((sample) => sample.anims > 0).length;
  const padValues = new Set(classSamples.map((sample) => sample.padTop).filter(Boolean));
  const padMid = [...padValues].filter((value) => value !== '16px' && value !== '24px');
  const finalClass = await page.evaluate(
    (selector) => document.querySelector(selector)?.className ?? null,
    PANEL,
  );

  check('class change lands exactly', finalClass === expectedClass, `class=${finalClass}`);
  check('class chip flew to the target', classChips > 0, `${classChips} sample(s)`);
  check('class change is visibly ringed', classRings > 0, `${classRings} sample(s)`);
  check(
    'class change runs a transition (chip or animation)',
    classAnims > 0 || classChips > 0,
    `${classAnims} animated sample(s) · ${classChips} chip sample(s)`,
  );
  check(
    'padding transition is interpolated (p-4 → p-6)',
    padMid.length > 0,
    `values=${[...padValues].join(',')}`,
  );
  const classBatch = (await (await fetch(`${API}/health`)).json()).recentBatches?.find(
    (batch) => batch.file === 'snippet.html',
  );
  check(
    'class op came from the watched HTML file',
    Boolean(classBatch) && classBatch.ops >= 1,
    classBatch ? `file=${classBatch.file} ops=${classBatch.ops}` : 'no snippet.html batch',
  );

  /* ------------------------------------------------------------------ */
  /* 2. Tailwind utility swap: bg-blue-500 → bg-emerald-500              */
  /* ------------------------------------------------------------------ */
  const twAt = await mark(page);
  snippet = snippet.replace('class="bg-blue-500"', 'class="bg-emerald-500"');
  await writeFile(SNIPPET, snippet, 'utf8');
  await page.waitForFunction(
    (selector) => getComputedStyle(document.querySelector(selector)).backgroundColor === 'rgb(16, 185, 129)',
    SWATCH,
    { timeout: 20_000 },
  );
  const twSamples = await since(page, twAt);
  const twColors = new Set(twSamples.map((sample) => sample.swatchBg).filter(Boolean));
  const twMid = [...twColors].filter(
    (value) => value !== 'rgb(59, 130, 246)' && value !== 'rgb(16, 185, 129)',
  );
  const twAnims = twSamples.filter((sample) => sample.anims > 0).length;
  const twState = await page.evaluate(
    (selector) => ({
      bg: getComputedStyle(document.querySelector(selector)).backgroundColor,
      className: document.querySelector(selector).className,
    }),
    SWATCH,
  );
  check(
    'tailwind swap lands the emerald background',
    twState.bg === 'rgb(16, 185, 129)',
    `bg=${twState.bg}`,
  );
  check('tailwind class landed', twState.className === 'bg-emerald-500', `class=${twState.className}`);
  check(
    'tailwind swap is interpolated, not instant',
    twMid.length > 0 || twAnims > 0,
    `${twMid.length} intermediate value(s) · ${twAnims} animated sample(s)`,
  );
  check('tailwind swap stays visibly acknowledged', twSamples.some((sample) => sample.chip), 'chip/ring');

  /* ------------------------------------------------------------------ */
  /* 3. stylesheet edit: only the changed selector is highlighted         */
  /* ------------------------------------------------------------------ */
  const cssAt = await mark(page);
  const cssStartedAt = Date.now();
  await writeFile(CSS_FILE, cssEdited, 'utf8');

  const ringSeen = await page
    .waitForFunction(() => Boolean(document.querySelector('.cs-style-ring')), null, { timeout: 2_000 })
    .then(() => true)
    .catch(() => false);
  await page.screenshot({ path: `${ARTIFACTS}/06-style.png` });

  const cssSeen = await page
    .waitForFunction(
      (selector) => getComputedStyle(document.querySelector(selector)).color === 'rgb(248, 113, 113)',
      NOTE,
      { timeout: Math.max(200, 2_000 - (Date.now() - cssStartedAt)) },
    )
    .then(() => true)
    .catch(() => false);
  const cssElapsed = Date.now() - cssStartedAt;
  const cssSamples = await since(page, cssAt);
  const noteState = await page.evaluate(
    (selector) => getComputedStyle(document.querySelector(selector)).color,
    NOTE,
  );
  const cssBatch = (await (await fetch(`${API}/health`)).json()).recentBatches?.find(
    (batch) => batch.file === 'app.css',
  );

  check(
    'stylesheet change reaches the target computed value',
    noteState === 'rgb(248, 113, 113)',
    `color=${noteState}`,
  );
  check('stylesheet change lands within 2s', cssSeen && cssElapsed <= 2_000, `${cssElapsed}ms from write`);
  check('stylesheet edit highlights the matching node', ringSeen, `${cssSamples.filter((s) => s.ring).length} ring sample(s)`);
  check(
    'stylesheet diff highlights only the changed selector',
    Boolean(cssBatch) && cssBatch.ops >= 1 && cssBatch.ops <= 6,
    cssBatch ? `file=${cssBatch.file} ops=${cssBatch.ops}` : 'no app.css batch',
  );

  const sentinel = await page.evaluate(() => window.__styleSentinel);
  check('page was not fully reloaded', sentinel === 'alive', `sentinel=${sentinel}`);

  const ownFailures = await page.evaluate(() =>
    window.__cursorSwarm
      .getState()
      .queue.filter(
        (task) => task.status === 'failed' && ['snippet.html', 'app.css'].includes(task.file),
      )
      .map((task) => `${task.selector}:${task.error}`),
  );
  check('style tasks produced no failures', ownFailures.length === 0, ownFailures.join(' | '));

  const realPageErrors = pageErrors.filter((message) => !message.includes('favicon'));
  const realConsoleErrors = consoleErrors.filter(
    (message) => !message.includes('favicon') && !message.includes('404'),
  );
  check('no page errors', realPageErrors.length === 0, realPageErrors.join(' | '));
  check('no console errors', realConsoleErrors.length === 0, realConsoleErrors.join(' | '));
} finally {
  if (!restored) {
    await writeFile(CSS_FILE, originalCss, 'utf8').catch(() => undefined);
    await writeFile(SNIPPET, originalSnippet, 'utf8').catch(() => undefined);
    restored = true;
  }
  await browser.close();
  stopChildren();
  await delay(300);
}

console.log('');
if (failures.length) {
  console.error(`STYLE SOURCES E2E FAILED · ${failures.length} check(s): ${failures.join(', ')}`);
  process.exit(1);
}
console.log('STYLE SOURCES E2E PASSED');
