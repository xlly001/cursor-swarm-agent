import { existsSync } from 'node:fs';
import { platform } from 'node:os';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const URL = 'http://127.0.0.1:5173/test/pages/inner-scroll.html';
const API = 'http://127.0.0.1:4571';

const TEXT_A1 = '内层滚动容器里的第一段文字，逐字写入并验证镜面贴合目标。';
const TEXT_A2 = '第二段：再次逐字写入，中途手动滚动容器，采样每一帧的偏差。';
const TEXT_H = '最右侧横向目标已被逐字写入。';
const TEXT_F = '固定目标不随滚动漂移。';
const TEXT_S = '吸附顶部的 sticky 目标。';
const TEXT_TAIL = '底部目标继续执行。';
const TEXT_G = '固定目标在窗口滚动下也不漂移。';

const failures = [];
function check(name, condition, detail = '') {
  const ok = Boolean(condition);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` · ${detail}` : ''}`);
  if (!ok) failures.push(name);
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

async function waitForAllSettled(page, atLeast = 0) {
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
    { timeout: 60_000 },
  );
}

async function waitForText(page, selector, text, timeout = 45_000) {
  await page.waitForFunction(
    ({ selector, text }) => document.querySelector(selector)?.textContent === text,
    { selector, text },
    { timeout },
  );
}

async function boot(page) {
  await page.goto(URL, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__cursorSwarm?.getState().connected === true, null, {
    timeout: 15_000,
  });
  await page.waitForTimeout(300);
}

/**
 * Frame probe: every 40ms it records both scroll boxes, the window scroll, the
 * mirror / caret rects, the rects of every fixture target and the live cursors.
 * One probe per scenario keeps each assertion tied to its own scroll.
 */
async function startProbe(page, durationMs = 20_000) {
  await page.evaluate((duration) => {
    const rectOf = (node) => {
      const r = node.getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    };
    const app = document.querySelector('#app');
    const hscroll = document.querySelector('#hscroll');
    const targets = {
      inner: document.querySelector('#inner-copy'),
      h: document.querySelector('#h-target'),
      fixed: document.querySelector('#fixed-target'),
      sticky: document.querySelector('#sticky-target'),
    };
    const samples = [];
    window.__probe = { samples, stop: false };
    const startedAt = performance.now();
    let last = 0;
    const tick = (now) => {
      if (now - last >= 40) {
        last = now;
        const mirror = document.querySelector('[data-sw-mirror]');
        const caret = document.querySelector('.cs-text-caret');
        const state = window.__cursorSwarm.getState();
        samples.push({
          t: now - startedAt,
          appTop: app.scrollTop,
          appLeft: app.scrollLeft,
          hsLeft: hscroll.scrollLeft,
          winY: window.scrollY,
          winX: window.scrollX,
          mirror: mirror ? rectOf(mirror) : null,
          caret: caret ? rectOf(caret) : null,
          targets: {
            inner: rectOf(targets.inner),
            h: rectOf(targets.h),
            fixed: rectOf(targets.fixed),
            sticky: rectOf(targets.sticky),
          },
          pauses: state.scroll.pauses,
          epoch: state.scroll.epoch,
          cursors: state.cursors.map((cursor) => ({
            id: cursor.id,
            taskId: cursor.taskId,
            mode: cursor.mode,
            screenX: cursor.screenX,
            screenY: cursor.screenY,
            x: cursor.x,
            y: cursor.y,
          })),
        });
      }
      if (!window.__probe.stop && now - startedAt < duration) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, durationMs);
}

async function stopProbe(page) {
  await page.evaluate(() => {
    if (window.__probe) window.__probe.stop = true;
  });
}

async function probe(page) {
  return page.evaluate(() => window.__probe?.samples ?? []);
}

/** Worst |dx| / |dy| between a mirror rect and a target rect. */
function worstOffset(frames, key) {
  let dx = 0;
  let dy = 0;
  for (const sample of frames) {
    const target = sample.targets[key];
    dx = Math.max(dx, Math.abs(sample.mirror.left - target.left));
    dy = Math.max(dy, Math.abs(sample.mirror.top - target.top));
  }
  return { dx, dy };
}

await mkdir('test/artifacts', { recursive: true });

let browserPath;
try {
  browserPath = resolveBrowser();
} catch (error) {
  console.error(`INNER SCROLL E2E ENVIRONMENT ERROR · ${error.message}`);
  process.exit(1);
}

try {
  const health = await fetch(`${API}/health`);
  if (!health.ok) throw new Error(`health returned ${health.status}`);
} catch (error) {
  console.error(
    `INNER SCROLL E2E ENVIRONMENT ERROR · local service ${API} is not reachable (${error.message}). ` +
      'Start it with `npm run dev` first.',
  );
  process.exit(1);
}

const browser = await chromium.launch({ executablePath: browserPath, headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const pageErrors = [];
const consoleErrors = [];
page.on('pageerror', (error) => pageErrors.push(error.message));
page.on('console', (message) => {
  if (message.type() === 'error') consoleErrors.push(message.text());
});

try {
  /* ------------------------------------------------------------------ */
  /* Scenario 1 · the inner scroller owns the frame (assert 1)            */
  /* ------------------------------------------------------------------ */
  await boot(page);
  await page.evaluate(() => {
    document.querySelector('#app').scrollTop = 0;
    document.querySelector('#app').scrollLeft = 0;
    window.scrollTo(0, 0);
  });
  await page.waitForTimeout(250);

  const scrollInfo = await page.evaluate(() => window.__cursorSwarm.getState().scroll);
  check(
    '1: the coordinate frame belongs to #app, not the window',
    scrollInfo.inner === true && scrollInfo.scrollerId === '#app' && scrollInfo.isRoot === false,
    `scroller ${scrollInfo.scrollerId} · inner ${scrollInfo.inner} · isRoot ${scrollInfo.isRoot} · ${scrollInfo.viewportWidth}×${scrollInfo.viewportHeight}`,
  );

  /* ------------------------------------------------------------------ */
  /* Scenario 2 · an off-screen target inside #app (assert 2)             */
  /* ------------------------------------------------------------------ */
  const topBefore = await page.evaluate(() => document.querySelector('#app').scrollTop);
  await startProbe(page);
  const queueA = await queueLength(page);
  await apply([{ kind: 'text', selector: '#inner-copy', text: TEXT_A1 }]);
  await waitForQueue(page, queueA + 1);
  await page.waitForFunction(() => Boolean(document.querySelector('[data-sw-mirror]')), null, {
    timeout: 25_000,
  });
  // The probe samples every 40ms; wait for the frame that actually contains it.
  await page.waitForFunction(
    () => (window.__probe?.samples ?? []).some((sample) => sample.mirror),
    null,
    { timeout: 10_000 },
  );

  let samplesA = await probe(page);
  const firstMirrorA = samplesA.find((sample) => sample.mirror);
  check(
    '2: #app scrolls the target into view before the mirror appears',
    Boolean(firstMirrorA) && firstMirrorA.appTop - topBefore >= 80,
    `scrollTop ${Math.round(topBefore)} → ${Math.round(firstMirrorA?.appTop ?? topBefore)}`,
  );
  await page.screenshot({ path: 'test/artifacts/12-inner-scroll.png' });

  await page.waitForTimeout(900);
  samplesA = await probe(page);
  const framesA = samplesA.filter((sample) => sample.mirror && sample.appTop > topBefore + 1);
  const offsetA = worstOffset(framesA, 'inner');
  check(
    '2: the mirror stays glued to #inner-copy inside the inner scroller',
    framesA.length >= 5 && offsetA.dx <= 3 && offsetA.dy <= 3,
    `${framesA.length} frames · worst dx ${offsetA.dx.toFixed(1)}px dy ${offsetA.dy.toFixed(1)}px`,
  );

  await waitForText(page, '#inner-copy', TEXT_A1);
  await waitForAllSettled(page);
  await stopProbe(page);

  /* ------------------------------------------------------------------ */
  /* Scenario 3 · scroll the inner scroller while typing (assert 3)       */
  /* ------------------------------------------------------------------ */
  const pausesBefore = await page.evaluate(() => window.__cursorSwarm.getState().scroll.pauses);
  await startProbe(page);
  const queueB = await queueLength(page);
  await apply([{ kind: 'text', selector: '#inner-copy', text: TEXT_A2 }]);
  await waitForQueue(page, queueB + 1);
  await page.waitForFunction(
    () => Boolean(document.querySelector('[data-sw-mirror]')) && Boolean(document.querySelector('.cs-text-caret')),
    null,
    { timeout: 25_000 },
  );
  await page.waitForTimeout(700);

  const topAtScroll = await page.evaluate(() => document.querySelector('#app').scrollTop);
  await page.evaluate(() => document.querySelector('#app').scrollBy(0, 120));
  await page.waitForFunction(
    (expected) => window.__cursorSwarm.getState().scroll.pauses >= expected,
    pausesBefore + 1,
    { timeout: 10_000 },
  );
  await page.waitForTimeout(1200);

  const samplesB = await probe(page);
  const framesB = samplesB.filter(
    (sample) => sample.mirror && sample.appTop > topAtScroll + 1,
  );
  const offsetB = worstOffset(framesB, 'inner');
  check(
    '3: the mirror stays glued to the target while #app is scrolled mid-typing',
    framesB.length >= 3 && offsetB.dx <= 3 && offsetB.dy <= 3,
    `${framesB.length} frames · worst dx ${offsetB.dx.toFixed(1)}px dy ${offsetB.dy.toFixed(1)}px`,
  );
  const pausesAfter = await page.evaluate(() => window.__cursorSwarm.getState().scroll.pauses);
  check(
    '3: typing paused and re-measured for the inner-scroller scroll',
    pausesAfter >= pausesBefore + 1,
    `pauses ${pausesBefore} → ${pausesAfter}`,
  );

  await waitForText(page, '#inner-copy', TEXT_A2);
  await waitForAllSettled(page);
  await stopProbe(page);

  /* ------------------------------------------------------------------ */
  /* Scenario 4 · horizontal scroller (assert 4)                         */
  /* ------------------------------------------------------------------ */
  const hsBefore = await page.evaluate(() => document.querySelector('#hscroll').scrollLeft);
  await startProbe(page);
  const queueC = await queueLength(page);
  await apply([{ kind: 'text', selector: '#h-target', text: TEXT_H }]);
  await waitForQueue(page, queueC + 1);
  await page.waitForFunction(() => Boolean(document.querySelector('[data-sw-mirror]')), null, {
    timeout: 25_000,
  });
  await page.waitForFunction(
    () => (window.__probe?.samples ?? []).some((sample) => sample.mirror),
    null,
    { timeout: 10_000 },
  );

  let samplesC = await probe(page);
  const firstMirrorC = samplesC.find((sample) => sample.mirror);
  check(
    '4: #hscroll scrolls right before the mirror appears',
    Boolean(firstMirrorC) && firstMirrorC.hsLeft - hsBefore >= 80,
    `scrollLeft ${Math.round(hsBefore)} → ${Math.round(firstMirrorC?.hsLeft ?? hsBefore)}`,
  );

  await page.waitForTimeout(900);
  samplesC = await probe(page);
  const framesC = samplesC.filter((sample) => sample.mirror && sample.hsLeft > hsBefore + 1);
  const offsetC = worstOffset(framesC, 'h');
  check(
    '4: the mirror stays glued to #h-target in the horizontal scroller',
    framesC.length >= 3 && offsetC.dx <= 3 && offsetC.dy <= 3,
    `${framesC.length} frames · worst dx ${offsetC.dx.toFixed(1)}px dy ${offsetC.dy.toFixed(1)}px`,
  );

  await waitForText(page, '#h-target', TEXT_H);
  await waitForAllSettled(page);
  await stopProbe(page);

  /* ------------------------------------------------------------------ */
  /* Scenario 5 · fixed target under a page / container scroll (assert 5) */
  /* ------------------------------------------------------------------ */
  await startProbe(page);
  const queueD = await queueLength(page);
  await apply([{ kind: 'text', selector: '#fixed-target', text: TEXT_F }]);
  await waitForQueue(page, queueD + 1);
  await page.waitForFunction(
    () => Boolean(document.querySelector('[data-sw-mirror]')) && Boolean(document.querySelector('.cs-text-caret')),
    null,
    { timeout: 25_000 },
  );
  await page.waitForTimeout(800);

  const beforeScroll = await probe(page);
  const baselineFrame = [...beforeScroll].reverse().find((sample) => sample.mirror && sample.cursors.some((cursor) => cursor.mode === 'working'));
  // `window.scrollBy` is the literal acceptance call; `#app.scrollBy` is the
  // real scroll this fixture can perform (body overflow:hidden pins the window).
  const winBefore = await page.evaluate(() => window.scrollY);
  await page.evaluate(() => {
    window.scrollBy(0, 200);
    document.querySelector('#app').scrollBy(0, 200);
  });
  await page.waitForTimeout(1400);
  const winAfter = await page.evaluate(() => window.scrollY);
  const appAfter = await page.evaluate(() => document.querySelector('#app').scrollTop);

  const afterScroll = await probe(page);
  const framesD = afterScroll.filter((sample) => sample.mirror && sample.t > (baselineFrame?.t ?? 0));
  const offsetD = worstOffset(framesD, 'fixed');
  check(
    '5: the fixed mirror does not move with the scroll',
    framesD.length >= 5 && offsetD.dx <= 3 && offsetD.dy <= 3,
    `${framesD.length} frames · worst dx ${offsetD.dx.toFixed(1)}px dy ${offsetD.dy.toFixed(1)}px · windowΔ ${winAfter - winBefore}px · #app scrollTop ${Math.round(appAfter)}`,
  );

  const drifting = framesD
    .map((sample) => {
      const cursor = sample.cursors.find((candidate) => candidate.mode === 'working');
      const base = baselineFrame?.cursors.find((candidate) => candidate.mode === 'working');
      return cursor && base ? Math.abs(cursor.screenY - base.screenY) : 0;
    })
    .filter((value) => value > 3);
  const baselineCursor = baselineFrame?.cursors.find((candidate) => candidate.mode === 'working');
  check(
    '5: the fixed-target cursor keeps its screen position (±3px vertically)',
    Boolean(baselineFrame) && framesD.length >= 5 && drifting.length === 0,
    `baseline screenY ${baselineCursor ? baselineCursor.screenY.toFixed(1) : 'missing'} · ${
      framesD.length
    } frames · max drift ${drifting.length ? Math.max(...drifting).toFixed(1) : '0.0'}px`,
  );

  const insideFixed = framesD.every((sample) => {
    const cursor = sample.cursors.find((candidate) => candidate.mode === 'working');
    if (!cursor) return true;
    const target = sample.targets.fixed;
    return cursor.screenY >= target.top - 6 && cursor.screenY <= target.bottom + 6;
  });
  check(
    '5: the fixed-target cursor stays on the fixed node',
    framesD.length >= 5 && insideFixed,
    `${framesD.length} frames`,
  );

  await waitForText(page, '#fixed-target', TEXT_F);
  await waitForAllSettled(page);
  await stopProbe(page);

  /* ------------------------------------------------------------------ */
  /* Scenario 6 · sticky target (pinned inside #app)                     */
  /* ------------------------------------------------------------------ */
  await startProbe(page);
  const queueE = await queueLength(page);
  await apply([{ kind: 'text', selector: '#sticky-target', text: TEXT_S }]);
  await waitForQueue(page, queueE + 1);
  await page.waitForFunction(() => Boolean(document.querySelector('[data-sw-mirror]')), null, {
    timeout: 25_000,
  });
  await page.waitForTimeout(700);
  const stickyTopBefore = await page.evaluate(() => document.querySelector('#app').scrollTop);
  await page.evaluate(() => document.querySelector('#app').scrollBy(0, 150));
  await page.waitForTimeout(1000);

  const samplesE = await probe(page);
  const framesE = samplesE.filter(
    (sample) => sample.mirror && sample.appTop > stickyTopBefore + 1,
  );
  const offsetE = worstOffset(framesE, 'sticky');
  check(
    'extra: a pinned sticky target keeps its mirror under a container scroll',
    framesE.length >= 3 && offsetE.dx <= 3 && offsetE.dy <= 3,
    `${framesE.length} frames · worst dx ${offsetE.dx.toFixed(1)}px dy ${offsetE.dy.toFixed(1)}px · #app scrollTop ${Math.round(stickyTopBefore)}`,
  );

  await waitForText(page, '#sticky-target', TEXT_S);
  await waitForAllSettled(page);
  await stopProbe(page);

  /* ------------------------------------------------------------------ */
  /* Scenario 7 · iframe target is skipped, the queue continues (assert 6)*/
  /* ------------------------------------------------------------------ */
  const queueF = await queueLength(page);
  await apply([
    { kind: 'text', selector: '#iframe-target', text: 'iframe 内部文档不可写入' },
    { kind: 'text', selector: '#tail-target', text: TEXT_TAIL },
  ]);
  await waitForQueue(page, queueF + 2);

  // The "unsupported" chip is only on screen briefly: read it while it lasts.
  await page.waitForFunction(
    () => {
      const badge = document.querySelector('.cs-op-badge');
      return Boolean(badge && (badge.textContent || '').length > 0);
    },
    null,
    { timeout: 15_000 },
  );
  const chip = await page.evaluate(() => {
    const badge = document.querySelector('.cs-op-badge');
    return {
      text: badge?.textContent ?? '',
      aria: badge?.getAttribute('aria-label') ?? '',
      role: badge?.getAttribute('role') ?? '',
    };
  });

  await waitForAllSettled(page, queueF + 2);

  const finalQueue = await page.evaluate(() => window.__cursorSwarm.getState().queue);
  const iframeTask = finalQueue.find((task) => task.selector === '#iframe-target');
  const tailTask = finalQueue.find((task) => task.selector === '#tail-target');
  check(
    '6: an iframe target is marked unsupported, not failed',
    iframeTask?.status === 'unsupported',
    `status ${iframeTask?.status ?? 'missing'} · error ${iframeTask?.error ?? ''}`,
  );
  check(
    '6: the next task in the same batch still runs to done',
    tailTask?.status === 'done' && (await page.textContent('#tail-target')) === TEXT_TAIL,
    `status ${tailTask?.status ?? 'missing'}`,
  );
  check(
    '6: the unsupported chip is visible, localized and ARIA-labelled',
    chip.text.includes('不支持') && chip.aria.includes('不支持') && chip.role === 'status',
    `text "${chip.text}" · aria "${chip.aria}" · role "${chip.role}"`,
  );

  /* ------------------------------------------------------------------ */
  /* Scenario 8 · a real window scroll next to a fixed target (extra)    */
  /* ------------------------------------------------------------------ */
  // The fixture pins the window (`body { overflow: hidden }`), so a fixed
  // node can only be proven against a *container* scroll above. Unlock the
  // window once, at the end, to exercise the document-scroller branch too.
  await page.evaluate(() => {
    document.body.style.overflow = 'visible';
    document.body.style.height = '2600px';
    const spacer = document.createElement('div');
    spacer.id = 'page-spacer';
    spacer.style.height = '2200px';
    document.body.appendChild(spacer);
    window.scrollTo(0, 0);
  });
  await page.waitForTimeout(500);

  await startProbe(page);
  const queueG = await queueLength(page);
  await apply([{ kind: 'text', selector: '#fixed-target', text: TEXT_G }]);
  await waitForQueue(page, queueG + 1);
  await page.waitForFunction(
    () => Boolean(document.querySelector('[data-sw-mirror]')) && Boolean(document.querySelector('.cs-text-caret')),
    null,
    { timeout: 25_000 },
  );
  await page.waitForTimeout(700);

  const scrollerAfterGrow = await page.evaluate(() => window.__cursorSwarm.getState().scroll);
  check(
    '7: the grown page re-detects the window as the scroller',
    scrollerAfterGrow.isRoot === true && scrollerAfterGrow.scrollerId === 'window',
    `scroller ${scrollerAfterGrow.scrollerId} · inner ${scrollerAfterGrow.inner}`,
  );

  const preWindow = await probe(page);
  const windowBaseline = [...preWindow].reverse().find((sample) => sample.mirror);
  const winBeforeG = await page.evaluate(() => window.scrollY);
  await page.evaluate(() => window.scrollBy(0, 300));
  await page.waitForTimeout(1400);
  const winAfterG = await page.evaluate(() => window.scrollY);

  const postWindow = await probe(page);
  const framesG = postWindow.filter((sample) => sample.mirror && sample.t > (windowBaseline?.t ?? 0));
  const offsetG = worstOffset(framesG, 'fixed');
  const baseYCursor = windowBaseline?.cursors.find((cursor) => cursor.mode === 'working');
  const driftG = framesG
    .map((sample) => {
      const cursor = sample.cursors.find((candidate) => candidate.mode === 'working');
      return cursor && baseYCursor ? Math.abs(cursor.screenY - baseYCursor.screenY) : 0;
    })
    .filter((value) => value > 3);
  check(
    '7: a window scroll of 300px does not move the fixed mirror or its cursor',
    framesG.length >= 5 &&
      (winAfterG - winBeforeG >= 80) &&
      offsetG.dx <= 3 &&
      offsetG.dy <= 3 &&
      driftG.length === 0,
    `${framesG.length} frames · worst dx ${offsetG.dx.toFixed(1)}px dy ${offsetG.dy.toFixed(1)}px · windowΔ ${winAfterG - winBeforeG}px · cursor drift ${driftG.length ? Math.max(...driftG).toFixed(1) : '0.0'}px`,
  );

  await waitForText(page, '#fixed-target', TEXT_G);
  await waitForAllSettled(page);
  await stopProbe(page);

  const realPageErrors = pageErrors.filter((message) => !message.includes('favicon'));
  check('all: no page errors', realPageErrors.length === 0, realPageErrors.join(' | '));
  const realConsoleErrors = consoleErrors.filter(
    (message) => !message.includes('favicon') && !message.includes('404'),
  );
  check('all: no console errors', realConsoleErrors.length === 0, realConsoleErrors.join(' | '));
} finally {
  await browser.close();
}

console.log('');
if (failures.length) {
  console.error(`INNER SCROLL E2E FAILED · ${failures.length} check(s): ${failures.join(', ')}`);
  process.exit(1);
}
console.log('INNER SCROLL E2E PASSED · all acceptance checks');
