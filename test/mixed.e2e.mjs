import { chromium } from 'playwright-core';
import { mkdir } from 'node:fs/promises';

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const URL = 'http://127.0.0.1:5173/test/fixtures/mixed.html?lang=zh';
const API = 'http://127.0.0.1:4571';
const TARGET = '[data-sw-id="mixed"]';
const PHASE1 = 'Hello brave new world and friends';
const PHASE2 = 'Hello';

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

async function queueLength(page) {
  return page.evaluate(() => window.__cursorSwarm.getState().queue.length);
}

async function waitForQueue(page, expected) {
  await page.waitForFunction(
    (n) => window.__cursorSwarm.getState().queue.length >= n,
    expected,
    { timeout: 30_000 },
  );
}

async function waitForIdle(page) {
  await page.waitForFunction(
    () => window.__cursorSwarm.getState().queue.every((task) => task.status === 'done' || task.status === 'failed'),
    null,
    { timeout: 30_000 },
  );
}

async function waitForMixedText(page, expected) {
  await page.waitForFunction(
    (text) => document.querySelector('#mixed')?.textContent === text,
    expected,
    { timeout: 30_000 },
  );
}

async function startProbe(page) {
  await page.evaluate(() => {
    if (window.__mixedTimer) clearInterval(window.__mixedTimer);
    window.__mixedProbe = { samples: [] };
    window.__mixedTimer = setInterval(() => {
      const host = document.querySelector('#mixed');
      const mirror = document.querySelector('[data-sw-mirror]');
      const inlineAnimating = Array.from(
        document.querySelectorAll('[data-sw-mirror] strong, [data-sw-mirror] em'),
      ).some((el) => el.getAnimations().length > 0);
      window.__mixedProbe.samples.push({
        t: performance.now(),
        hasMirror: Boolean(mirror),
        mirrorText: mirror ? mirror.textContent : null,
        mirrorStrong: Boolean(mirror && mirror.querySelector('strong')),
        mirrorEm: Boolean(mirror && mirror.querySelector('em')),
        realText: host ? host.textContent : null,
        hidden: host ? host.style.visibility : '',
        caret: Boolean(document.querySelector('.cs-text-caret')),
        highlightRects: document.querySelectorAll('.cs-text-highlight').length,
        inlineAnimating,
      });
    }, 40);
  });
}

async function stopProbe(page) {
  return page.evaluate(() => {
    if (window.__mixedTimer) {
      clearInterval(window.__mixedTimer);
      window.__mixedTimer = 0;
    }
    return window.__mixedProbe.samples;
  });
}

await mkdir('test/artifacts', { recursive: true });

const browser = await chromium.launch({ executablePath: EDGE, headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const pageErrors = [];
const consoleErrors = [];
page.on('pageerror', (error) => pageErrors.push(error.message));
page.on('console', (message) => {
  if (message.type() === 'error') consoleErrors.push(message.text());
});

try {
  await page.goto(URL, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__cursorSwarm?.getState().connected === true, null, {
    timeout: 15_000,
  });

  const initial = await page.evaluate(() => {
    const host = document.querySelector('#mixed');
    return {
      text: host?.textContent,
      strong: Boolean(host?.querySelector('strong')),
      em: Boolean(host?.querySelector('em')),
    };
  });
  check(
    'fixture starts as "Hello world and friends" with strong + em',
    initial.text === 'Hello world and friends' && initial.strong && initial.em,
    JSON.stringify(initial),
  );

  /* ------------------------------------------------------------------ */
  /* Phase 1: deep insert across <strong> / <em>                         */
  /* ------------------------------------------------------------------ */
  await startProbe(page);
  const queue1 = await queueLength(page);
  const result1 = await apply([{ kind: 'text', selector: TARGET, mode: 'deep', afterText: PHASE1 }]);
  check('deep text op reached a browser', result1.broadcast === true, JSON.stringify(result1));
  await waitForQueue(page, queue1 + 1);
  await page.waitForTimeout(420);
  await page.screenshot({ path: 'test/artifacts/06-mixed-typing.png' });
  await waitForMixedText(page, PHASE1);
  await waitForIdle(page);
  await page.waitForTimeout(150);
  const samples1 = await stopProbe(page);

  const mirrorStates = [...new Set(samples1.map((s) => s.mirrorText).filter((t) => t !== null))];
  const mirrorStrongSamples = samples1.filter((s) => s.mirrorStrong);
  const hiddenSamples = samples1.filter((s) => s.hidden === 'hidden');
  const caretSamples = samples1.filter((s) => s.caret);
  const inlineSamples = samples1.filter((s) => s.inlineAnimating);
  const final1 = await page.evaluate(() => {
    const host = document.querySelector('#mixed');
    return {
      text: host?.textContent,
      strong: host?.querySelector('strong')?.textContent ?? null,
      em: host?.querySelector('em')?.textContent ?? null,
      mirror: Boolean(document.querySelector('[data-sw-mirror]')),
      visibility: host?.style.visibility ?? '',
      ids: document.querySelectorAll('[id="mixed"]').length,
      highlights: document.querySelectorAll('.cs-text-highlight').length,
    };
  });

  check('final text equals the requested string', final1.text === PHASE1, String(final1.text));
  check('inline structure survives (strong + em kept)', final1.strong === 'world' && final1.em === 'friends', JSON.stringify({ strong: final1.strong, em: final1.em }));
  check('mirror keeps the inline structure (strong present while typing)', mirrorStrongSamples.length > 0, `${mirrorStrongSamples.length} samples`);
  check('typing is character-by-character (>= 8 mirror states)', mirrorStates.length >= 8, `${mirrorStates.length} states`);
  check('real node is hidden during the deep animation', hiddenSamples.length > 0, `${hiddenSamples.length} samples`);
  check('typing caret is visible', caretSamples.length > 0, `${caretSamples.length} samples`);
  check('inline element flashes when the caret crosses it', inlineSamples.length > 0, `${inlineSamples.length} samples`);
  check('exactly one #mixed in the document (no duplicate ids)', final1.ids === 1, `${final1.ids} node(s)`);
  check('mirror is removed after typing', final1.mirror === false);
  check('real node visibility is restored', final1.visibility === '', `"${final1.visibility}"`);
  check('highlight boxes are cleaned up', final1.highlights === 0, `${final1.highlights} left`);

  /* ------------------------------------------------------------------ */
  /* Phase 2: delete across the inline boundary                          */
  /* ------------------------------------------------------------------ */
  await startProbe(page);
  const queue2 = await queueLength(page);
  await apply([{ kind: 'text', selector: TARGET, mode: 'deep', afterText: PHASE2 }]);
  await waitForQueue(page, queue2 + 1);
  await page.waitForTimeout(520);
  await page.screenshot({ path: 'test/artifacts/07-mixed-delete.png' });
  await waitForMixedText(page, PHASE2);
  await waitForIdle(page);
  await page.waitForTimeout(150);
  const samples2 = await stopProbe(page);

  const maxHighlightRects = samples2.reduce((max, s) => Math.max(max, s.highlightRects), 0);
  const final2 = await page.evaluate(() => {
    const host = document.querySelector('#mixed');
    return {
      text: host?.textContent,
      strong: host?.querySelector('strong')?.textContent ?? null,
      em: host?.querySelector('em')?.textContent ?? null,
      mirror: Boolean(document.querySelector('[data-sw-mirror]')),
      visibility: host?.style.visibility ?? '',
      ids: document.querySelectorAll('[id="mixed"]').length,
    };
  });

  check('cross-node delete highlight paints >= 2 rectangles', maxHighlightRects >= 2, `${maxHighlightRects} rects`);
  check('text after cross-node delete is "Hello"', final2.text === PHASE2, String(final2.text));
  check('strong survives the delete (empty)', final2.strong === '', JSON.stringify(final2.strong));
  check('em survives the delete (empty)', final2.em === '', JSON.stringify(final2.em));
  check('no mirror left after the delete', final2.mirror === false);
  check('visibility restored after the delete', final2.visibility === '', `"${final2.visibility}"`);
  check('still exactly one #mixed after the delete', final2.ids === 1, `${final2.ids} node(s)`);

  /* ------------------------------------------------------------------ */
  /* Console health                                                     */
  /* ------------------------------------------------------------------ */
  const realPageErrors = pageErrors.filter((message) => !message.includes('favicon'));
  const realConsoleErrors = consoleErrors.filter(
    (message) => !message.includes('favicon') && !message.includes('404'),
  );
  check('no page errors', realPageErrors.length === 0, realPageErrors.join(' | '));
  check('no business console errors', realConsoleErrors.length === 0, realConsoleErrors.join(' | '));
} finally {
  await browser.close();
}

console.log('');
if (failures.length) {
  console.error(`MIXED E2E FAILED · ${failures.length} check(s): ${failures.join(', ')}`);
  process.exit(1);
}
console.log('MIXED E2E PASSED · all acceptance checks');
