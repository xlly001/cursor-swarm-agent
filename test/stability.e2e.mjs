import { existsSync } from 'node:fs';
import { platform } from 'node:os';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';

/**
 * Module 10 · stability suite.
 *
 * Seven surfaces, each on its own fixture page, against its own service
 * (:4589) and its own Vite host (:5189):
 *   1. 1000-row list        — text row 500 + delete row 501, neighbours intact
 *   2. 50 images            — target between images, scroll + glue correct
 *   3. iframe               — unsupported chip, the rest of the batch continues
 *   4. Shadow DOM           — explicit strategy: open shadow root -> unsupported
 *   5. sticky header        — target behind the pinned header, scroll + glue
 *   6. error recovery       — removed target, WS drop + reconnect, thrown animation
 *   7. pressure             — `--minutes N` (default 5), 3 ops every 2s:
 *                             p95 frame time, heap peak, failed tasks, pageerrors
 *
 * Every number printed comes from the live page; nothing is assumed.
 */

const WEB = 'http://127.0.0.1:5189';
const API = 'http://127.0.0.1:4589';
const ARTIFACT = 'test/artifacts/10-stability.png';

const failures = [];
function check(name, condition, detail = '') {
  const ok = Boolean(condition);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` · ${detail}` : ''}`);
  if (!ok) failures.push(name);
}

function argMinutes() {
  const at = process.argv.indexOf('--minutes');
  const raw = at >= 0 ? Number(process.argv[at + 1]) : NaN;
  const minutes = Number.isFinite(raw) && raw > 0 ? Math.min(120, raw) : 5;
  return { minutes, explicit: at >= 0 };
}

/**
 * SWARM_BROWSER wins when set. Otherwise the platform default from the project
 * README; a missing Edge is a hard error, never a silent skip.
 */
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

/* ------------------------------------------------------------------ */
/* Fixture host: local service :4589 + Vite :5189                      */
/* ------------------------------------------------------------------ */

const children = [];
const logs = new Map();

function launch(script, args, env) {
  const child = spawn(process.execPath, [script, ...args], {
    cwd: process.cwd(),
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const lines = [];
  logs.set(child, lines);
  const push = (chunk) => {
    for (const line of String(chunk).split(/\r?\n/)) {
      if (!line.trim()) continue;
      lines.push(line);
      if (lines.length > 240) lines.shift();
    }
  };
  child.stdout.on('data', push);
  child.stderr.on('data', push);
  children.push(child);
  return child;
}

function logTail(child, count = 25) {
  const lines = logs.get(child) || [];
  return lines.slice(-count).join('\n');
}

async function reachable(url, timeoutMs = 1000) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return response.ok;
  } catch {
    return false;
  }
}

async function waitReachable(url, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await reachable(url)) return;
    await delay(250);
  }
  throw new Error(`${label} did not become reachable at ${url} within ${timeoutMs}ms`);
}

const tsxCli = path.resolve('node_modules/tsx/dist/cli.mjs');
const viteCli = path.resolve('node_modules/vite/bin/vite.js');

let ownService = null;
let ownVite = null;

async function startFixtures() {
  if (!existsSync(tsxCli) || !existsSync(viteCli)) {
    throw new Error('dependencies are missing: run "npm install" first');
  }

  if (await reachable(`${API}/health`)) {
    console.log(`[stability] reusing the local service already listening on :4589`);
  } else {
    ownService = launch(tsxCli, ['server/index.ts'], { SWARM_PORT: '4589', SWARM_HOST: '127.0.0.1' });
    try {
      await waitReachable(`${API}/health`, 30_000, 'stability service');
    } catch (error) {
      throw new Error(`${error.message}\nservice log:\n${logTail(ownService)}`);
    }
    console.log('[stability] local service on :4589 is up');
  }

  if (await reachable(`${WEB}/long-list.html`, 1500)) {
    console.log('[stability] reusing the fixture Vite already listening on :5189');
  } else {
    ownVite = launch(viteCli, ['--config', 'test/fixtures/stability/vite.config.ts'], {});
    try {
      await waitReachable(`${WEB}/long-list.html`, 45_000, 'stability Vite host');
    } catch (error) {
      throw new Error(`${error.message}\nvitest log:\n${logTail(ownVite)}`);
    }
    console.log('[stability] fixture Vite on :5189 is up');
  }
}

function stopFixtures() {
  for (const child of children) {
    if (!child.killed) {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
    }
  }
}

/* ------------------------------------------------------------------ */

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

const queueLength = (page) => page.evaluate(() => window.__cursorSwarm.getState().queue.length);
const readQueue = (page) => page.evaluate(() => window.__cursorSwarm.getState().queue);

async function waitForQueue(page, expected) {
  await page.waitForFunction((n) => window.__cursorSwarm.getState().queue.length >= n, expected, {
    timeout: 40_000,
  });
}

async function waitSettled(page, atLeast = 0, timeout = 90_000) {
  await page.waitForFunction(
    (n) => {
      const queue = window.__cursorSwarm.getState().queue;
      return (
        queue.length >= n &&
        queue.every(
          (task) => task.status === 'done' || task.status === 'failed' || task.status === 'unsupported',
        )
      );
    },
    atLeast,
    { timeout },
  );
}

async function waitForText(page, selector, text, timeout = 45_000) {
  await page.waitForFunction(
    ({ selector, text }) => document.querySelector(selector)?.textContent === text,
    { selector, text },
    { timeout },
  );
}

async function boot(page, fixture) {
  await page.goto(`${WEB}/${fixture}`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__cursorSwarm?.getState().connected === true, null, {
    timeout: 25_000,
  });
  await page.waitForTimeout(280);
}

const framesStart = (page) => page.evaluate(() => window.__stabilityFrames.gaps.length);

async function frameStats(page, since) {
  return page.evaluate((from) => {
    const gaps = window.__stabilityFrames.gaps.slice(from);
    if (!gaps.length) return { count: 0, p95: 0, maxGap: 0, mean: 0 };
    const sorted = [...gaps].sort((a, b) => a - b);
    const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
    let sum = 0;
    let maxGap = 0;
    for (const gap of gaps) {
      sum += gap;
      if (gap > maxGap) maxGap = gap;
    }
    return { count: gaps.length, p95, maxGap, mean: sum / gaps.length };
  }, since);
}

/**
 * Sample the fixed mirror against the live target for a bounded number of
 * frames. Resolves early on a timeout so a vanished mirror can never hang it.
 */
async function sampleGlue(page, selector, frames = 12, timeout = 4000) {
  return page.evaluate(
    ({ selector, frames, timeout }) =>
      new Promise((resolve) => {
        const target = document.querySelector(selector);
        const out = [];
        const started = performance.now();
        const tick = () => {
          const mirror = document.querySelector('[data-sw-mirror]');
          if (mirror && target) {
            const a = mirror.getBoundingClientRect();
            const b = target.getBoundingClientRect();
            out.push({
              dx: Math.abs(a.left - b.left),
              dy: Math.abs(a.top - b.top),
              visible: b.top >= -1 && b.bottom <= window.innerHeight + 1,
              targetTop: b.top,
              targetBottom: b.bottom,
            });
          }
          if (out.length >= frames || performance.now() - started > timeout) {
            resolve(out);
            return;
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
    { selector, frames, timeout },
  );
}

function worstOf(samples) {
  let dx = 0;
  let dy = 0;
  for (const sample of samples) {
    dx = Math.max(dx, sample.dx);
    dy = Math.max(dy, sample.dy);
  }
  return { dx, dy };
}

const taskOf = (queue, selector) => queue.find((task) => task.selector === selector);

const clamp1 = (value) => Math.round(value * 10) / 10;

/* ------------------------------------------------------------------ */

const { minutes, explicit } = argMinutes();
console.log(
  `[stability] pressure window: ${minutes} minute(s)${explicit ? ' (--minutes)' : ' (default; pass --minutes 30 for the full run)'}`,
);

let browserPath;
try {
  browserPath = resolveBrowser();
} catch (error) {
  console.error(`STABILITY E2E ENVIRONMENT ERROR · ${error.message}`);
  process.exit(1);
}

await mkdir('test/artifacts', { recursive: true });

process.on('exit', stopFixtures);

try {
  await startFixtures();
} catch (error) {
  console.error(`STABILITY E2E ENVIRONMENT ERROR · ${error.message}`);
  stopFixtures();
  process.exit(1);
}

const browser = await chromium.launch({
  executablePath: browserPath,
  headless: true,
  args: [
    '--enable-precise-memory-info',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
  ],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });

const pageErrors = [];
const consoleErrors = [];
page.on('pageerror', (error) => pageErrors.push(error.message));
page.on('console', (message) => {
  if (message.type() === 'error') consoleErrors.push(message.text());
});

// Frame sampler + socket tracker, installed before every document so each
// scenario measures its own page load: p95 / max frame gap and the page's own
// WebSocket instances (used by the reconnect scenario).
await page.addInitScript(() => {
  const gaps = [];
  const stats = { gaps, max: 0 };
  window.__stabilityFrames = stats;
  let last = 0;
  const tick = (now) => {
    if (last > 0) {
      const gap = now - last;
      gaps.push(gap);
      if (gap > stats.max) stats.max = gap;
    }
    last = now;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);

  const Native = window.WebSocket;
  const sockets = new Set();
  window.__stabilitySockets = sockets;
  window.WebSocket = class extends Native {
    constructor(...args) {
      super(...args);
      sockets.add(this);
      this.addEventListener('close', () => sockets.delete(this));
    }
  };
  window.__dropSockets = (keep) => {
    let dropped = 0;
    for (const socket of [...sockets]) {
      try {
        if (keep && socket.url === keep) continue;
        socket.close();
        dropped += 1;
      } catch {
        /* already closed */
      }
    }
    return dropped;
  };
});

try {
  /* ================================================================ */
  /* 1 · 1000-row list: edit row 500, delete row 501, keep the rest    */
  /* ================================================================ */
  await boot(page, 'long-list.html');

  const rows = await page.evaluate(() => document.querySelectorAll('#list .row').length);
  check('1: the fixture really holds 1000 rows', rows === 1000, `${rows} rows`);

  const listStart = await framesStart(page);
  const startedAt = Date.now();
  const queueA = await queueLength(page);
  await apply([
    { kind: 'text', selector: '[data-sw-id="row-500"]', text: '行 500 · 已更新为目标文本' },
    { kind: 'delete', selector: '[data-sw-id="row-501"]', parentSelector: '#list' },
  ]);
  await waitForQueue(page, queueA + 2);
  await waitSettled(page, queueA + 2, 60_000);
  const elapsed = Date.now() - startedAt;

  const after = await page.evaluate(() => {
    const read = (i) => document.querySelector(`[data-sw-id="row-${i}"]`)?.textContent ?? null;
    let neighbours = true;
    for (let i = 0; i < 1000; i++) {
      if (i === 500 || i === 501) continue;
      const el = document.querySelector(`[data-sw-id="row-${i}"]`);
      if (!el || el.textContent !== `行 ${i} · 原始文字`) {
        neighbours = false;
        break;
      }
    }
    return {
      r500: read(500),
      r501Missing: read(501) === null,
      count: document.querySelectorAll('#list .row').length,
      neighbours,
      scrollY: window.scrollY,
    };
  });

  const queueA2 = await readQueue(page);
  const rowTask = taskOf(queueA2, '[data-sw-id="row-500"]');
  const deleteTask = taskOf(queueA2, '[data-sw-id="row-501"]');
  const listFrames = await frameStats(page, listStart);

  check('1: row 500 carries the new text', after.r500 === '行 500 · 已更新为目标文本', `${after.r500}`);
  check('1: row 501 is gone', after.r501Missing && after.count === 999, `${after.count} rows left`);
  check(
    '1: no neighbouring row was touched',
    after.neighbours && after.count === 999,
    'rows 0-499 and 502-999 unchanged',
  );
  check(
    '1: both tasks settled done, not stuck',
    rowTask?.status === 'done' && deleteTask?.status === 'done' && elapsed < 30_000,
    `statuses ${rowTask?.status}/${deleteTask?.status} · ${Math.round(elapsed)}ms`,
  );
  check(
    '1: the 1000-row page scrolled to row 500 without a freeze',
    after.scrollY > 5000 && listFrames.maxGap < 250 && listFrames.p95 < 60,
    `scrollY ${Math.round(after.scrollY)} · p95 ${clamp1(listFrames.p95)}ms · max ${clamp1(listFrames.maxGap)}ms`,
  );

  /* ================================================================ */
  /* 2 · 50 images: target between images, scroll + locating           */
  /* ================================================================ */
  await boot(page, 'images.html');

  const images = await page.evaluate(() => ({
    count: document.images.length,
    decoded: [...document.images].filter((img) => img.complete && img.naturalWidth > 0).length,
    scrollY: window.scrollY,
  }));
  check('2: 50 images, every one decoded', images.count === 50 && images.decoded === 50, `${images.decoded}/${images.count} decoded`);

  const queueB = await queueLength(page);
  await apply([{ kind: 'text', selector: '#between-images', text: '图片之间的目标：逐字写入完成。' }]);
  await waitForQueue(page, queueB + 1);
  await page.waitForFunction(() => Boolean(document.querySelector('[data-sw-mirror]')), null, {
    timeout: 30_000,
  });

  const glueB = await sampleGlue(page, '#between-images', 14);
  const worstB = worstOf(glueB);
  check(
    '2: the mirror is glued to the target between images',
    glueB.length >= 10 && worstB.dx <= 3 && worstB.dy <= 3 && glueB.every((sample) => sample.visible),
    `${glueB.length} frames · worst dx ${clamp1(worstB.dx)}px dy ${clamp1(worstB.dy)}px`,
  );

  await waitForText(page, '#between-images', '图片之间的目标：逐字写入完成。');
  await waitSettled(page, queueB + 1);
  const scrolledImages = await page.evaluate(() => window.scrollY);
  check(
    '2: the page scrolled the target into the safe band',
    scrolledImages >= 800,
    `scrollY ${Math.round(scrolledImages)}`,
  );

  /* ================================================================ */
  /* 3 · iframe: unsupported chip + the rest of the batch runs         */
  /* ================================================================ */
  await boot(page, 'iframe.html');

  const iframeFixture = await page.evaluate(() => {
    const frame = document.querySelector('#frame');
    return { isIframe: frame instanceof HTMLIFrameElement, hasSource: Boolean(frame?.getAttribute('srcdoc')) };
  });
  check('3: the fixture holds a real cross-document iframe', iframeFixture.isIframe && iframeFixture.hasSource);

  const queueC = await queueLength(page);
  await apply([
    { kind: 'text', selector: '#frame', text: 'iframe 内部文档不可写入' },
    { kind: 'text', selector: '#tail', text: 'iframe 之后的任务：必须继续执行。' },
  ]);
  await waitForQueue(page, queueC + 2);

  await page.waitForFunction(
    () => {
      const badge = document.querySelector('.cs-op-badge');
      return Boolean(badge && (badge.textContent || '').length > 0);
    },
    null,
    { timeout: 25_000 },
  );
  const chipC = await page.evaluate(() => {
    const badge = document.querySelector('.cs-op-badge');
    return {
      text: badge?.textContent ?? '',
      aria: badge?.getAttribute('aria-label') ?? '',
      role: badge?.getAttribute('role') ?? '',
    };
  });

  await waitSettled(page, queueC + 2);
  const queueC2 = await readQueue(page);
  const frameTask = taskOf(queueC2, '#frame');
  const tailTask = taskOf(queueC2, '#tail');
  check(
    '3: the iframe target is unsupported, not failed',
    frameTask?.status === 'unsupported',
    `status ${frameTask?.status ?? 'missing'}`,
  );
  check(
    '3: the chip is localized, ARIA-labelled and explicit',
    chipC.text.includes('不支持') && chipC.aria.includes('不支持') && chipC.role === 'status',
    `text "${chipC.text}" · role ${chipC.role}`,
  );
  check(
    '3: the next task in the same batch still finishes',
    tailTask?.status === 'done' && (await page.textContent('#tail')) === 'iframe 之后的任务：必须继续执行。',
    `status ${tailTask?.status ?? 'missing'}`,
  );

  /* ================================================================ */
  /* 4 · Shadow DOM: explicit strategy, never a silent failure         */
  /* ================================================================ */
  await boot(page, 'shadow.html');

  const shadowFixture = await page.evaluate(() => {
    const host = document.querySelector('#shadow-host');
    const root = host?.shadowRoot;
    return {
      open: Boolean(root),
      inside: Boolean(root?.querySelector('#shadow-copy')),
      unreachable: document.querySelector('#shadow-copy') === null,
    };
  });
  check(
    '4: the fixture exposes an open shadow root that light DOM cannot reach',
    shadowFixture.open && shadowFixture.inside && shadowFixture.unreachable,
    `open ${shadowFixture.open} · inside ${shadowFixture.inside} · lightDOM miss ${shadowFixture.unreachable}`,
  );

  const queueD = await queueLength(page);
  await apply([
    { kind: 'text', selector: '[data-sw-id="shadow-copy"]', text: 'Shadow DOM 文本不应被写入' },
    { kind: 'text', selector: '#tail', text: 'Shadow DOM 之后的任务：必须继续执行。' },
  ]);
  await waitForQueue(page, queueD + 2);

  await page.waitForFunction(
    () => {
      const badge = document.querySelector('.cs-op-badge');
      return Boolean(badge && (badge.textContent || '').length > 0);
    },
    null,
    { timeout: 25_000 },
  );
  const chipD = await page.evaluate(() => {
    const badge = document.querySelector('.cs-op-badge');
    return {
      text: badge?.textContent ?? '',
      aria: badge?.getAttribute('aria-label') ?? '',
      role: badge?.getAttribute('role') ?? '',
    };
  });

  await waitSettled(page, queueD + 2);
  const queueD2 = await readQueue(page);
  const shadowTask = taskOf(queueD2, '[data-sw-id="shadow-copy"]');
  const tailD = taskOf(queueD2, '#tail');
  check(
    '4: the shadow target settles unsupported (never failed, never silent)',
    shadowTask?.status === 'unsupported',
    `status ${shadowTask?.status ?? 'missing'} · error ${shadowTask?.error ?? ''}`,
  );
  check(
    '4: the chip names Shadow DOM explicitly and is localized',
    chipD.text.includes('Shadow') &&
      chipD.aria.includes('Shadow') &&
      chipD.role === 'status' &&
      (chipD.text.includes('不支持') || chipD.text.includes('Unsupported')),
    `text "${chipD.text}" · aria "${chipD.aria}"`,
  );
  check(
    '4: the follow-up task still completes',
    tailD?.status === 'done' && (await page.textContent('#tail')) === 'Shadow DOM 之后的任务：必须继续执行。',
    `status ${tailD?.status ?? 'missing'}`,
  );

  /* ================================================================ */
  /* 5 · sticky header: coordinates and scroll under a pinned header   */
  /* ================================================================ */
  await boot(page, 'sticky.html');

  await page.evaluate(() => window.scrollTo({ top: 740, left: 0, behavior: 'instant' }));
  await page.waitForTimeout(220);
  const pinned = await page.evaluate(() => {
    const head = document.querySelector('#sticky-head').getBoundingClientRect();
    const target = document.querySelector('#under-sticky').getBoundingClientRect();
    return { headTop: head.top, headBottom: head.bottom, targetTop: target.top, scrollY: window.scrollY };
  });
  check(
    '5: the header is pinned and the target starts behind it',
    pinned.headTop <= 1 && pinned.targetTop < pinned.headBottom - 2,
    `headTop ${clamp1(pinned.headTop)}px · headBottom ${clamp1(pinned.headBottom)}px · targetTop ${clamp1(pinned.targetTop)}px`,
  );

  const queueE = await queueLength(page);
  await apply([{ kind: 'text', selector: '#under-sticky', text: 'sticky header 下方的目标：已写入并验证。' }]);
  await waitForQueue(page, queueE + 1);
  await page.waitForFunction(() => Boolean(document.querySelector('[data-sw-mirror]')), null, {
    timeout: 30_000,
  });

  const glueE = await sampleGlue(page, '#under-sticky', 12);
  const worstE = worstOf(glueE);
  const band = await page.evaluate(() => {
    const head = document.querySelector('#sticky-head').getBoundingClientRect();
    const target = document.querySelector('#under-sticky').getBoundingClientRect();
    return { headTop: head.top, headBottom: head.bottom, targetTop: target.top };
  });
  check(
    '5: the task scrolled the target out from under the pinned header',
    band.targetTop >= band.headBottom - 1 && band.headTop <= 1,
    `targetTop ${clamp1(band.targetTop)}px ≥ headBottom ${clamp1(band.headBottom)}px`,
  );
  check(
    '5: the mirror is glued to the target below the sticky header',
    glueE.length >= 10 && worstE.dx <= 3 && worstE.dy <= 3 && glueE.every((sample) => sample.visible),
    `${glueE.length} frames · worst dx ${clamp1(worstE.dx)}px dy ${clamp1(worstE.dy)}px`,
  );

  await page.evaluate(() => window.scrollBy(0, -200));
  const glueE2 = await sampleGlue(page, '#under-sticky', 12);
  const worstE2 = worstOf(glueE2);
  const stillPinned = await page.evaluate(() => document.querySelector('#sticky-head').getBoundingClientRect().top);
  check(
    '5: the header stays pinned and the mirror stays glued while typing',
    glueE2.length >= 10 && worstE2.dx <= 3 && worstE2.dy <= 3 && stillPinned <= 1,
    `${glueE2.length} frames · worst dx ${clamp1(worstE2.dx)}px dy ${clamp1(worstE2.dy)}px · headTop ${clamp1(stillPinned)}px`,
  );

  await waitForText(page, '#under-sticky', 'sticky header 下方的目标：已写入并验证。');
  await waitSettled(page, queueE + 1);

  // The pinned sticky node itself: viewport-anchored, no scroll may drag it.
  await page.evaluate(() => window.scrollTo({ top: 1200, left: 0, behavior: 'instant' }));
  await page.waitForTimeout(220);
  const cardPinned = await page.evaluate(() => document.querySelector('#sticky-card').getBoundingClientRect().top);
  check('5: the sticky card pins at top:20px', Math.abs(cardPinned - 20) <= 2, `cardTop ${clamp1(cardPinned)}px`);

  const queueE2 = await queueLength(page);
  await apply([{ kind: 'text', selector: '#sticky-card', text: '自身的 sticky 目标：已写入。' }]);
  await waitForQueue(page, queueE2 + 1);
  await page.waitForFunction(() => Boolean(document.querySelector('[data-sw-mirror]')), null, {
    timeout: 30_000,
  });
  const glueE3 = await sampleGlue(page, '#sticky-card', 10);
  const worstE3 = worstOf(glueE3);
  await page.evaluate(() => window.scrollBy(0, 150));
  const glueE4 = await sampleGlue(page, '#sticky-card', 10);
  const worstE4 = worstOf(glueE4);
  check(
    '5: a pinned sticky target keeps its mirror through a page scroll',
    glueE3.length >= 8 && glueE4.length >= 8 && worstE3.dx <= 3 && worstE3.dy <= 3 && worstE4.dx <= 3 && worstE4.dy <= 3,
    `worst ${clamp1(Math.max(worstE3.dx, worstE4.dx))}/${clamp1(Math.max(worstE3.dy, worstE4.dy))}px`,
  );
  await waitForText(page, '#sticky-card', '自身的 sticky 目标：已写入。');
  await waitSettled(page, queueE2 + 1);

  /* ================================================================ */
  /* 6 · error recovery                                                */
  /* ================================================================ */
  // 6a: the target is removed before its animation can start.
  await boot(page, 'long-list.html');
  await page.evaluate(() => document.querySelector('[data-sw-id="row-700"]')?.remove());
  const queueF = await queueLength(page);
  const recoveryStart = Date.now();
  await apply([
    { kind: 'text', selector: '[data-sw-id="row-700"]', text: '不应出现的文本' },
    { kind: 'text', selector: '[data-sw-id="row-702"]', text: '缺口之后的任务：已写入。' },
  ]);
  await waitForQueue(page, queueF + 2);
  await waitSettled(page, queueF + 2, 60_000);
  const queueF2 = await readQueue(page);
  const goneTask = taskOf(queueF2, '[data-sw-id="row-700"]');
  const nextTask = taskOf(queueF2, '[data-sw-id="row-702"]');
  check(
    '6a: a target removed before the animation fails cleanly',
    goneTask?.status === 'failed' && /not found/.test(goneTask?.error ?? ''),
    `status ${goneTask?.status ?? 'missing'} · ${goneTask?.error ?? ''}`,
  );
  check(
    '6a: the next task in the same batch still runs',
    nextTask?.status === 'done' &&
      (await page.textContent('[data-sw-id="row-702"]')) === '缺口之后的任务：已写入。',
    `status ${nextTask?.status ?? 'missing'} · ${Math.round(Date.now() - recoveryStart)}ms`,
  );

  // 6b: the socket drops; the overlay must reconnect within 2s and work again.
  const dropped = await page.evaluate(() => window.__dropSockets?.());
  await page.waitForFunction(() => window.__cursorSwarm.getState().connected === false, null, {
    timeout: 10_000,
  });
  const droppedAt = Date.now();
  await page.waitForFunction(() => window.__cursorSwarm.getState().connected === true, null, {
    timeout: 20_000,
  });
  const reconnectMs = Date.now() - droppedAt;
  check(
    '6b: the overlay reconnects within 2s after the socket drops',
    dropped > 0 && reconnectMs <= 2000,
    `${dropped} socket(s) closed · back in ${reconnectMs}ms`,
  );

  const queueG = await queueLength(page);
  await apply([{ kind: 'text', selector: '[data-sw-id="row-703"]', text: '重连之后的任务：已写入。' }]);
  await waitForQueue(page, queueG + 1);
  await waitSettled(page, queueG + 1, 60_000);
  const afterReconnect = await readQueue(page);
  check(
    '6b: batches flow again after the reconnect',
    taskOf(afterReconnect, '[data-sw-id="row-703"]')?.status === 'done' &&
      (await page.textContent('[data-sw-id="row-703"]')) === '重连之后的任务：已写入。',
    'row-703 done',
  );

  // 6c: the animation throws mid-flight; `finally` must clean up and the queue
  // must keep going. The fault is injected through the page's own Text node
  // (the animator writes `textNode.data` on every character), so the product
  // code is untouched and the error comes from the real typing loop.
  const queueH = await queueLength(page);
  await apply([{ kind: 'text', selector: '[data-sw-id="row-800"]', text: '注入失败后的最终文本' }]);
  await waitForQueue(page, queueH + 1);
  await page.waitForFunction(
    () => Boolean(document.querySelector('[data-sw-mirror]')) && Boolean(document.querySelector('.cs-text-caret')),
    null,
    { timeout: 30_000 },
  );
  const armed = await page.evaluate(() => {
    const span = document.querySelector('[data-sw-mirror] span');
    const node = span?.firstChild;
    const desc =
      Object.getOwnPropertyDescriptor(Text.prototype, 'data') ??
      Object.getOwnPropertyDescriptor(CharacterData.prototype, 'data');
    if (!(node instanceof Text) || !desc) return false;
    const get = desc.get;
    const set = desc.set;
    let fired = false;
    Object.defineProperty(node, 'data', {
      configurable: true,
      get() {
        return get.call(node);
      },
      set(value) {
        set.call(node, value);
        if (!fired) {
          fired = true;
          throw new Error('stability: injected animation fault');
        }
      },
    });
    return true;
  });
  check('6c: the fault is armed on the live typing mirror', armed);

  await page.waitForFunction(
    () => {
      const task = window.__cursorSwarm
        .getState()
        .queue.find((candidate) => candidate.selector === '[data-sw-id="row-800"]');
      return task && (task.status === 'failed' || task.status === 'done');
    },
    null,
    { timeout: 30_000 },
  );
  const queueI = await readQueue(page);
  const thrownTask = taskOf(queueI, '[data-sw-id="row-800"]');
  // `finally` removes every temp node synchronously except the fading chips:
  // the ghost / highlight boxes play their 120-140ms exit animation and remove
  // themselves when it finishes. Give that bounded window, then assert empty.
  const readLeftovers = () =>
    page.evaluate(() => {
      const target = document.querySelector('[data-sw-id="row-800"]');
      return {
        mirror: document.querySelectorAll('[data-sw-mirror]').length,
        caret: document.querySelectorAll('.cs-text-caret').length,
        ghost: document.querySelectorAll('.cs-text-ghost').length,
        highlight: document.querySelectorAll('.cs-text-highlight').length,
        text: target?.textContent ?? null,
        visibility: target?.style.visibility ?? '',
        ariaBusy: Boolean(target?.hasAttribute('aria-busy')),
      };
    });
  let leftovers = await readLeftovers();
  for (let attempt = 0; attempt < 30; attempt++) {
    if (!leftovers.mirror && !leftovers.caret && !leftovers.ghost && !leftovers.highlight) break;
    await delay(100);
    leftovers = await readLeftovers();
  }
  check(
    '6c: a thrown animation fails the task with the injected error',
    thrownTask?.status === 'failed' && /injected/.test(thrownTask?.error ?? ''),
    `status ${thrownTask?.status ?? 'missing'} · ${thrownTask?.error ?? ''}`,
  );
  check(
    '6c: finally removed every temporary node',
    leftovers.mirror === 0 && leftovers.caret === 0 && leftovers.ghost === 0 && leftovers.highlight === 0,
    `mirror ${leftovers.mirror} · caret ${leftovers.caret} · ghost ${leftovers.ghost} · highlight ${leftovers.highlight}`,
  );
  check(
    '6c: the target is left visible with the final text',
    leftovers.text === '注入失败后的最终文本' && leftovers.visibility !== 'hidden' && !leftovers.ariaBusy,
    `visibility "${leftovers.visibility}" · aria-busy ${leftovers.ariaBusy} · "${leftovers.text}"`,
  );

  const queueJ = await queueLength(page);
  await apply([{ kind: 'text', selector: '[data-sw-id="row-801"]', text: '失败之后的任务：已写入。' }]);
  await waitForQueue(page, queueJ + 1);
  await waitSettled(page, queueJ + 1, 60_000);
  const queueK = await readQueue(page);
  check(
    '6c: the next task after the throw completes',
    taskOf(queueK, '[data-sw-id="row-801"]')?.status === 'done' &&
      (await page.textContent('[data-sw-id="row-801"]')) === '失败之后的任务：已写入。',
    'row-801 done',
  );

  /* ================================================================ */
  /* 7 · pressure: N minutes, 3 ops every 2s                           */
  /* ================================================================ */
  await boot(page, 'long-list.html');
  const stressRows = await page.evaluate(() => document.querySelectorAll('#list .row').length);
  check('7: the pressure surface holds 1000 rows', stressRows === 1000, `${stressRows} rows`);

  /** Page errors already on record before the pressure window (6c excluded). */
  const errorsBefore = pageErrors.length;

  // Warm up for a few seconds so the first heavy scroll is not measured, then
  // force a GC and take the heap baseline (with `--enable-precise-memory-info`
  // the number is the renderer's real JS heap, not an estimate).
  await delay(3000);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('HeapProfiler.collectGarbage');
  const pressureStart = await framesStart(page);
  const baseline = await page.evaluate(() => ({
    failed: window.__cursorSwarm.getState().controls.failedCount,
    unsupported: window.__cursorSwarm.getState().controls.unsupportedCount,
    heap: performance.memory?.usedJSHeapSize ?? 0,
  }));

  const totalBatches = Math.max(1, Math.floor((minutes * 60) / 2));
  const deadline = Date.now() + minutes * 60_000;
  let batches = 0;
  let heapPeak = baseline.heap;
  let shotTaken = false;
  let maxQueued = 0;

  while (Date.now() < deadline) {
    const offset = (batches * 13) % 1000;
    const ops = [];
    for (let k = 0; k < 3; k++) {
      ops.push({
        kind: 'text',
        selector: `[data-sw-id="row-${(offset + k) % 1000}"]`,
        text: `压测第 ${batches} 批 · 第 ${k + 1} 条 · ${batches % 2 ? 'A 版' : 'B 版'}`,
      });
    }
    await apply(ops);
    batches += 1;

    const gauge = await page.evaluate(() => {
      const state = window.__cursorSwarm.getState();
      return {
        queued: state.controls.queuedCount + state.controls.runningCount,
        heap: performance.memory?.usedJSHeapSize ?? 0,
      };
    });
    if (gauge.heap > heapPeak) heapPeak = gauge.heap;
    if (gauge.queued > maxQueued) maxQueued = gauge.queued;

    if (!shotTaken && batches >= Math.floor(totalBatches / 2)) {
      await page.screenshot({ path: ARTIFACT });
      shotTaken = true;
    }

    if (Date.now() < deadline) await delay(2000);
  }

  // Let the last batches finish before reading the final heap.
  await waitSettled(page, 0, Math.max(90_000, minutes * 20_000));
  try {
    await cdp.send('HeapProfiler.collectGarbage');
  } finally {
    await cdp.detach();
  }
  await delay(300);

  const frames = await frameStats(page, pressureStart);
  const settled = await page.evaluate(() => {
    const state = window.__cursorSwarm.getState();
    const heap = performance.memory?.usedJSHeapSize ?? 0;
    return {
      failed: state.controls.failedCount,
      unsupported: state.controls.unsupportedCount,
      done: state.controls.doneCount,
      heap,
      queued: state.controls.queuedCount,
      running: state.controls.runningCount,
    };
  });
  const heapEnd = settled.heap;
  const heapStart = baseline.heap;
  const heapDelta = (heapEnd - heapStart) / (1024 * 1024);
  const heapPeakMb = heapPeak / (1024 * 1024);
  const failedDuring = settled.failed - baseline.failed;
  const unsupportedDuring = settled.unsupported - baseline.unsupported;
  const errorsDuring = pageErrors.length - errorsBefore;

  console.log('');
  console.log(
    `PRESSURE ${minutes}min · batches ${batches} · tasks ${batches * 3} · p95 ${clamp1(frames.p95)}ms · ` +
      `mean ${clamp1(frames.mean)}ms · max ${clamp1(frames.maxGap)}ms · frames ${frames.count} · ` +
      `heap ${(heapStart / (1024 * 1024)).toFixed(1)} → ${(heapEnd / (1024 * 1024)).toFixed(1)} MB (Δ ${heapDelta.toFixed(1)} MB, peak ${heapPeakMb.toFixed(1)} MB) · ` +
      `done ${settled.done} · failed ${failedDuring} · unsupported ${unsupportedDuring} · pageerror ${errorsDuring} · maxQueue ${maxQueued}`,
  );
  console.log('');

  check(
    '7: p95 frame time stays inside 25ms',
    frames.count > 100 && frames.p95 <= 25,
    `p95 ${clamp1(frames.p95)}ms over ${frames.count} frames`,
  );
  check(
    '7: no task failed during the pressure run',
    failedDuring === 0 && unsupportedDuring === 0,
    `failed ${failedDuring} · unsupported ${unsupportedDuring}`,
  );
  check('7: no page errors during the pressure run', errorsDuring === 0, `${errorsDuring} pageerror(s)`);
  check(
    '7: memory does not keep growing (Δ < 80MB)',
    heapDelta < 80,
    `Δ ${heapDelta.toFixed(1)} MB · peak ${heapPeakMb.toFixed(1)} MB`,
  );
  check(
    '7: the queue stayed bounded (no deadlock, no runaway backlog)',
    maxQueued <= 48 && settled.queued === 0 && settled.running === 0,
    `maxQueue ${maxQueued} · final queued ${settled.queued}`,
  );

  if (!existsSync(ARTIFACT)) {
    await page.screenshot({ path: ARTIFACT });
  }

  /* ================================================================ */
  const realPageErrors = pageErrors.filter((message) => !message.includes('favicon'));
  check('all: no page errors across the suite', realPageErrors.length === 0, realPageErrors.join(' | '));
  const realConsoleErrors = consoleErrors.filter(
    (message) => !message.includes('favicon') && !message.includes('404'),
  );
  check('all: no console errors across the suite', realConsoleErrors.length === 0, realConsoleErrors.join(' | '));
} finally {
  await browser.close();
  stopFixtures();
}

console.log('');
if (failures.length) {
  console.error(`STABILITY E2E FAILED · ${failures.length} check(s): ${failures.join(', ')}`);
  process.exit(1);
}
console.log('STABILITY E2E PASSED');
