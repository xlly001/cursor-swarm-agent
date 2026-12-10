/**
 * Package smoke test: everything a *stranger* gets from npm, with no Vite.
 *
 *   node scripts/build-pkg.mjs && node test/package-smoke.mjs
 *
 * Starts `dist/server.mjs` (the built service), opens the service's own
 * `/` playground in a headless browser, posts text / style / card through the
 * public HTTP API, and asserts the page really changed. This is the gate that
 * proves `npx cursor-swarm-agent` works without the repo's dev tooling.
 *
 * CURSOR_SWARM_SKIP_BROWSER=1 runs only the HTTP half (CI without a browser).
 * CURSOR_SWARM_BROWSER=<path> picks an executable other than the default.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import net from 'node:net';

const SKIP_BROWSER = process.env.CURSOR_SWARM_SKIP_BROWSER === '1';
const CANDIDATES = [
  process.env.CURSOR_SWARM_BROWSER,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);
const EDGE = CANDIDATES.find((candidate) => existsSync(candidate));

const failures = [];

function check(name, condition, detail = '') {
  const ok = Boolean(condition);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` · ${detail}` : ''}`);
  if (!ok) failures.push(name);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitForHealth(api, deadlineMs = 15_000) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${api}/health`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) return await response.json();
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return null;
}

async function apply(api, ops) {
  const response = await fetch(`${api}/apply`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ops }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`apply failed: ${response.status} ${text}`);
  return JSON.parse(text);
}

const port = await freePort();
const API = `http://127.0.0.1:${port}`;

const service = spawn(process.execPath, ['dist/server.mjs'], {
  env: { ...process.env, SWARM_PORT: String(port) },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serviceLog = '';
service.stdout.on('data', (chunk) => {
  serviceLog += String(chunk);
});
service.stderr.on('data', (chunk) => {
  serviceLog += String(chunk);
});

const health = await waitForHealth(API);
check('service starts from dist/server.mjs', Boolean(health), health ? `port ${health.port}` : serviceLog.trim());

const pageResponse = await fetch(`${API}/`);
const pageHtml = await pageResponse.text();
check('GET / serves the playground', pageResponse.ok && pageHtml.includes('cursor-swarm'), `${pageResponse.status}`);
check('playground links the overlay bundle', pageHtml.includes('/overlay.js'));

const overlay = await fetch(`${API}/overlay.js`);
const overlayBody = await overlay.text();
check(
  'GET /overlay.js serves the IIFE bundle',
  overlay.ok && overlayBody.length > 50_000 && !overlayBody.includes('import('),
  `${Math.round(overlayBody.length / 1024)} KB`,
);

if (SKIP_BROWSER) {
  console.log('SKIP  browser half (CURSOR_SWARM_SKIP_BROWSER=1)');
} else if (!EDGE) {
  check('a Chromium-family browser is available', false, 'set CURSOR_SWARM_BROWSER to an executable');
} else {
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ executablePath: EDGE, headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(String(error)));

  try {
    await page.goto(`${API}/`, { waitUntil: 'domcontentloaded' });

    await page.waitForFunction(() => window.__cursorSwarm !== undefined, null, { timeout: 15_000 });
    check('overlay boots on the service page', true);

    await page.waitForFunction(
      () => window.__cursorSwarm.getState().connected === true,
      null,
      { timeout: 15_000 },
    );
    check('overlay connects to ws://…/ws on the same origin', true);

    const attached = await waitForHealth(API);
    check('service sees the page attached', (attached?.clients ?? 0) >= 1, `clients ${attached?.clients}`);

    const title = '陌生人是这样用起来的';
    const textBatch = await apply(API, [{ kind: 'text', selector: '#hero-title', text: title, afterText: title }]);
    check('POST /apply accepts a text op', textBatch.ok === true && textBatch.clients >= 1, textBatch.batchId);
    await page.waitForFunction(
      (expected) => document.querySelector('#hero-title')?.textContent === expected,
      title,
      { timeout: 20_000 },
    );
    check('cursor typed the new title into the real DOM', true);

    await apply(API, [{ kind: 'style', selector: '#swatch', changes: [{ prop: 'background', after: '#f472b6' }] }]);
    await page.waitForFunction(
      () => {
        const color = getComputedStyle(document.querySelector('#swatch')).backgroundColor;
        return color === 'rgb(244, 114, 182)';
      },
      null,
      { timeout: 20_000 },
    );
    check('cursor tweened the swatch colour', true);

    const cardId = 'card-smoke';
    await apply(API, [
      {
        kind: 'create',
        parentSelector: '#grid',
        index: 0,
        selector: `[data-sw-id="${cardId}"]`,
        html: `<article class="card card--new" data-sw-id="${cardId}"><div class="card__mark"></div><h3 class="card__title">smoke</h3><p class="card__body">inserted by POST /apply</p></article>`,
      },
    ]);
    await page.waitForSelector(`[data-sw-id="${cardId}"]`, { timeout: 20_000 });
    const firstChild = await page.evaluate(() =>
      document.querySelector('#grid')?.firstElementChild?.getAttribute('data-sw-id'),
    );
    check('card was inserted at index 0', firstChild === cardId, String(firstChild));

    await page.waitForFunction(
      () => window.__cursorSwarm.getState().queue.every((task) => task.status === 'done' || task.status === 'failed'),
      null,
      { timeout: 20_000 },
    );
    check('every task finished', true);

    await mkdir('test/artifacts', { recursive: true });
    await page.screenshot({ path: 'test/artifacts/14-playground.png' });

    check('no page errors', pageErrors.length === 0, pageErrors.join(' | '));
  } finally {
    await browser.close();
  }
}

service.kill();

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed:\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
console.log('\npackage smoke: all checks passed');
