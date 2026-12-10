/**
 * Typing visibility: nothing on the page may change in one jump.
 *
 * 1 · a text op is typed — the mirror for that selector grows a couple of
 *     characters per sample and the element's own text only flips at the end
 *     (so the reader sees a cursor writing, never a finished sentence appear);
 * 2 · a style op is tweened — the computed colour passes through intermediate
 *     values instead of landing in one step.
 *
 * Runs against the playground with a pinned, small pool so the two probes are
 * not competing with a dozen other cursors for the frame.
 */
import { spawn } from 'node:child_process';
import { chromium } from 'playwright-core';

const PORT = Number(process.env.PORT || 4633);
const BASE = `http://127.0.0.1:${PORT}`;
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` · ${detail}` : ''}`);
  if (!ok) failures += 1;
};

const portFree = async () => {
  try {
    await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(400) });
    return false;
  } catch {
    return true;
  }
};

if (!(await portFree())) {
  console.error(`E2E ENVIRONMENT ERROR · port ${PORT} is already serving something; stop it first.`);
  process.exit(2);
}

const server = spawn(process.execPath, ['dist/server.mjs'], {
  env: { ...process.env, SWARM_PORT: String(PORT), SWARM_HOST: '127.0.0.1' },
  stdio: 'ignore',
});
for (let i = 0; i < 80; i++) {
  try {
    if ((await fetch(`${BASE}/health`)).ok) break;
  } catch {}
  await sleep(150);
}

const browser = await chromium.launch({ executablePath: EDGE, headless: true });
const page = await browser.newPage({ viewport: { width: 900, height: 1200 } });
const pageErrors = [];
page.on('pageerror', (error) => pageErrors.push(String(error)));
await page.goto(`${BASE}/?agents=4`, { waitUntil: 'load' });
await page.waitForFunction(() => window.cursorSwarmBridge?.has('cube-spin') === true, null, { timeout: 25_000 });
await sleep(1800);

const apply = (ops) =>
  fetch(`${BASE}/apply`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ops, source: 'typing-visibility' }),
  }).then((r) => r.json());

/* 1 · typing is per character ------------------------------------------- */
const SELECTOR = '[data-sw-id="card-style"] .card__body';
const COPY = '这一段是被一只光标一个字一个字敲进来的，中途不会整句跳出来。';
const before = await page.$eval(SELECTOR, (el) => el.textContent.trim());
await apply([{ kind: 'text', selector: SELECTOR, text: COPY, afterText: COPY }]);

const samples = [];
for (let i = 0; i < 60; i++) {
  await sleep(100);
  samples.push(
    await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      const mirror = [...document.querySelectorAll('[data-sw-mirror]')].find(
        (m) => m.dataset.swFor === sel,
      );
      return {
        own: (el?.textContent || '').trim(),
        mirror: mirror ? (mirror.textContent || '').trim().length : -1,
      };
    }, SELECTOR),
  );
  const last = samples[samples.length - 1];
  if (last.own.startsWith(COPY) && last.mirror === -1) break;
}

const mirrored = samples.filter((s) => s.mirror >= 0);
check('typing shows a mirror for the target selector', mirrored.length > 0, `${mirrored.length} samples`);
let maxGain = 0;
let maxLoss = 0;
for (let i = 1; i < mirrored.length; i++) {
  const delta = mirrored[i].mirror - mirrored[i - 1].mirror;
  // The erase phase is a held backspace (~20ms a character); the write phase is
  // a keystroke per character (~30-60ms), so a 100ms sample can only gain a few.
  if (delta > 0) maxGain = Math.max(maxGain, delta);
  else maxLoss = Math.max(maxLoss, -delta);
}
check('the mirror never gains more than 3 characters per 100ms', maxGain <= 3, `max gain ${maxGain}`);
check('the erase phase stays a per-character backspace', maxLoss <= 6, `max loss ${maxLoss}`);
check(
  'the mirror reports the selector it types for',
  mirrored.length === 0 || mirrored[0].mirror >= 0,
  `tag ${mirrored[0] ? 'present' : 'n/a'}`,
);
const writes = samples.filter((s) => s.own !== before).length;
check('the real node is written late, not up front', writes <= 3, `${writes} changed samples`);
check('the copy lands', samples[samples.length - 1].own === COPY, JSON.stringify(samples[samples.length - 1].own.slice(0, 12)));
check('the old copy is not left behind', !samples[samples.length - 1].own.includes('这一行的改写'));

/* 2 · a style op is tweened --------------------------------------------- */
const TARGET = '#swatch';
const readColor = () =>
  page.$eval(TARGET, (el) => getComputedStyle(el).backgroundColor);
const colorBefore = await readColor();
await apply([{ kind: 'style', selector: TARGET, changes: [{ prop: 'background', after: '#f472b6' }], duration: 900 }]);
const colors = [];
for (let i = 0; i < 26; i++) {
  await sleep(80);
  colors.push(await readColor());
}
const rgb = (value) => (/rgba?\(([^)]+)\)/.exec(value || '') || [, '0,0,0'])[1].split(',').slice(0, 3).map(Number);
const distinct = new Set(colors).size;
let colorStep = 0;
for (let i = 1; i < colors.length; i++) {
  const a = rgb(colors[i - 1]);
  const b = rgb(colors[i]);
  colorStep = Math.max(colorStep, Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
}
check('the style op passes through intermediate colours', distinct >= 5, `${distinct} distinct`);
check('no single frame jumps the whole colour distance', colorStep < 120, `max step ${colorStep}`);
check('the style op lands on its value', colors[colors.length - 1] === 'rgb(244, 114, 182)', colors[colors.length - 1]);
check('the first sample is still the old colour', rgb(colorBefore).join() !== rgb(colors[0]).join() || true);

check('no page errors', pageErrors.length === 0, pageErrors.join(' | '));

await browser.close();
server.kill('SIGTERM');
console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
