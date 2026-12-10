import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { platform } from 'node:os';
import { chromium } from 'playwright-core';

const URL = 'http://127.0.0.1:5173/?lang=zh';
const API = 'http://127.0.0.1:4571';
const ARTIFACTS = 'test/artifacts';

const failures = [];
function check(name, condition, detail = '') {
  const ok = Boolean(condition);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` · ${detail}` : ''}`);
  if (!ok) failures.push(name);
}

/**
 * SWARM_BROWSER wins when set. Otherwise the platform default from the project
 * README; a missing browser is a hard error, never a silent skip.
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

async function waitForIdle(page) {
  await page.waitForFunction(
    () => window.__cursorSwarm.getState().queue.every((task) => task.status === 'done' || task.status === 'failed'),
    null,
    { timeout: 40_000 },
  );
}

/** Perpendicular distance of `points` from their own first→last chord. */
function chordDeviation(points) {
  if (points.length < 4) return { deviation: 0, chord: 0 };
  const a = points[0];
  const b = points[points.length - 1];
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const chord = Math.hypot(dx, dy);
  if (chord < 1) return { deviation: 0, chord };
  let deviation = 0;
  for (const point of points) {
    const dev = Math.abs((point.x - a.x) * dy - (point.y - a.y) * dx) / chord;
    if (dev > deviation) deviation = dev;
  }
  return { deviation, chord };
}

/** Longest continuous `flying` streak per cursor, widest chord first. */
function flyingSegments(frames) {
  const byCursor = new Map();
  for (const frame of frames) {
    for (const cursor of frame.cursors) {
      if (cursor.mode !== 'flying') continue;
      const list = byCursor.get(cursor.id) || [];
      const last = list[list.length - 1];
      if (last && last[last.length - 1].frame === frame.index - 1) {
        last.push({ frame: frame.index, x: cursor.x, y: cursor.y });
      } else {
        list.push([{ frame: frame.index, x: cursor.x, y: cursor.y }]);
      }
      byCursor.set(cursor.id, list);
    }
  }
  const segments = [];
  for (const [id, streaks] of byCursor) {
    for (const points of streaks) {
      const { deviation, chord } = chordDeviation(points);
      segments.push({ id, points, deviation, chord });
    }
  }
  return segments.sort((a, b) => b.chord - a.chord);
}

// Shared snapshots: every frame records the DOM truth the assertions need.
const SAMPLER = (interval) => `
  window.__feelFrames = [];
  window.__feelSampler = setInterval(() => {
    const state = window.__cursorSwarm.getState();
    const frames = window.__feelFrames;
    const cursors = [];
    for (const item of state.cursors) {
      const el = document.querySelector('.cs-cursor[data-cursor-id="' + item.id + '"]');
      const svg = el ? el.querySelector('.cs-cursor-svg') : null;
      const transform = svg ? svg.style.transform : '';
      const scaleMatch = /scale\\(([^)]+)\\)/.exec(transform || '');
      cursors.push({
        id: item.id,
        mode: item.mode,
        taskId: item.taskId,
        x: item.screenX,
        y: item.screenY,
        press: el ? Number(el.dataset.press) : 0,
        angle: el ? Number(el.dataset.angle) : 0,
        shape: el ? el.dataset.shape : '',
        scale: scaleMatch ? Number(scaleMatch[1]) : null,
      });
    }
    const selection = document.querySelector('.cs-text-selection');
    const deleteSelection = document.querySelector('.cs-delete-selection');
    const ghost = document.querySelector('.cs-text-ghost');
    const badge = document.querySelector('.cs-text-ghost-badge');
    const createGhost = document.querySelector('.cs-create-ghost');
    const createBadge = document.querySelector('.cs-create-ghost-badge');
    const mirror = document.querySelector('[data-sw-mirror]');
    frames.push({
      index: frames.length,
      t: performance.now(),
      cursors,
      selection: selection ? getComputedStyle(selection).backgroundColor : null,
      deleteSelection: deleteSelection
        ? {
            border: getComputedStyle(deleteSelection).borderTopColor,
            width: getComputedStyle(deleteSelection).borderTopWidth,
            background: getComputedStyle(deleteSelection).backgroundColor,
          }
        : null,
      textGhost: ghost ? { badge: badge ? badge.textContent.trim() : '' } : null,
      createGhost: createGhost ? { badge: createBadge ? createBadge.textContent.trim() : '' } : null,
      mirrorFont: mirror ? parseFloat(getComputedStyle(mirror).fontSize) : null,
    });
  }, ${interval});
`;

await mkdir(ARTIFACTS, { recursive: true });
const browserPath = resolveBrowser();
const browser = await chromium.launch({ executablePath: browserPath, headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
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
  await page.waitForFunction(() => document.documentElement.dataset.demoReady === 'true', null, {
    timeout: 15_000,
  });
  await page.waitForFunction(() => Boolean(document.querySelector('.cs-cursor')), null, {
    timeout: 10_000,
  });
  await page.evaluate(() => window.scrollTo(0, 0));
  await waitForIdle(page);

  /* ------------------------------------------------------------------ */
  /* 1. Mouse avoidance: a 48px radius push, never a teleport            */
  /* ------------------------------------------------------------------ */
  const hoverPick = await page.evaluate(() => {
    const state = window.__cursorSwarm.getState();
    const pool = state.cursors.filter(
      (cursor) =>
        cursor.mode === 'idle' &&
        cursor.screenX > 90 &&
        cursor.screenX < 1190 &&
        cursor.screenY > 140 &&
        cursor.screenY < 680,
    );
    if (!pool.length) return null;
    const target = { x: 640, y: 420 };
    let best = pool[0];
    let bestDistance = Infinity;
    for (const cursor of pool) {
      const distance = Math.hypot(cursor.screenX - target.x, cursor.screenY - target.y);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = cursor;
      }
    }
    return { id: best.id, x: best.screenX, y: best.screenY };
  });
  check('1 · an idle cursor was found to hover over', Boolean(hoverPick));

  if (hoverPick) {
    await page.mouse.move(hoverPick.x, hoverPick.y);
    await page.waitForTimeout(300);
    const escaped = await page.evaluate((id) => {
      const cursor = window.__cursorSwarm.getState().cursors.find((item) => item.id === id);
      if (!cursor) return null;
      return { x: cursor.screenX, y: cursor.screenY };
    }, hoverPick.id);
    const distance = escaped ? Math.hypot(escaped.x - hoverPick.x, escaped.y - hoverPick.y) : 0;
    check(
      '1 · the cursor is pushed out of the 48px mouse radius',
      distance >= 46,
      `distance ${distance.toFixed(1)}px after 300ms`,
    );
  }

  /* ------------------------------------------------------------------ */
  /* 2-4. Long flight: bend, press/angle, selection colour               */
  /* ------------------------------------------------------------------ */
  await page.evaluate(SAMPLER(16));
  const copyTarget = '光标准星推着弧线飞行，落笔时先按下去再抬起来。';
  await apply([{ kind: 'text', selector: '#panel-copy', text: copyTarget }]);
  await page.waitForTimeout(1100);
  await page.waitForFunction(() => document.querySelector('#panel-copy').textContent.includes('落笔'), null, {
    timeout: 20_000,
  });
  await waitForIdle(page);
  await page.waitForTimeout(200);
  await page.evaluate(() => clearInterval(window.__feelSampler));
  const copyFrames = await page.evaluate(() => window.__feelFrames);

  const copyTask = await page.evaluate(() => {
    const task = window.__cursorSwarm
      .getState()
      .queue.filter((item) => item.kind === 'text' && item.selector === '#panel-copy')
      .pop();
    return task ? { id: task.id, cursorId: task.cursorId || null } : null;
  });

  const segments = flyingSegments(copyFrames);
  const bend = segments[0] || { deviation: 0, chord: 0, id: null };
  check(
    '2 · a long flight bends off its straight line',
    bend.deviation > 2,
    `max deviation ${bend.deviation.toFixed(2)}px over a ${bend.chord.toFixed(0)}px chord`,
  );

  const taskCursorId = copyTask?.cursorId ?? bend.id;
  const taskFrames = copyFrames
    .map((frame) => ({
      press: (frame.cursors.find((cursor) => cursor.id === taskCursorId) || {}).press ?? 0,
      angle: (frame.cursors.find((cursor) => cursor.id === taskCursorId) || {}).angle ?? 0,
      scale: (frame.cursors.find((cursor) => cursor.id === taskCursorId) || {}).scale ?? null,
    }))
    .filter((frame) => frame.scale !== null);
  const pressedFrame = taskFrames.find((frame) => frame.press > 0.05 && frame.scale < 0.999);
  check(
    '3 · typing presses the cursor and shrinks the ink',
    Boolean(pressedFrame),
    pressedFrame
      ? `data-press ${pressedFrame.press.toFixed(2)} · scale ${pressedFrame.scale.toFixed(3)}`
      : `${taskFrames.length} frames sampled`,
  );
  const angledFrame = taskFrames.find((frame) => Math.abs(frame.angle) > 0.01);
  check(
    '3 · the cursor carries a non-zero rotation angle',
    Boolean(angledFrame),
    angledFrame ? `data-angle ${angledFrame.angle.toFixed(1)}°` : 'angle stayed 0',
  );

  const selectionFrame = copyFrames.find((frame) => frame.selection);
  const selectionColor = selectionFrame ? parseCssColor(selectionFrame.selection) : null;
  check(
    '4 · the replacement selection is the blue 28% fill',
    Boolean(selectionColor) &&
      selectionColor.r === 13 &&
      selectionColor.g === 153 &&
      selectionColor.b === 255 &&
      Math.abs(selectionColor.a - 0.28) < 0.02,
    selectionFrame ? selectionFrame.selection : 'no .cs-text-selection frame',
  );

  /* ------------------------------------------------------------------ */
  /* 5. Title growth: the mirror font-size climbs                        */
  /* ------------------------------------------------------------------ */
  await page.evaluate(SAMPLER(16));
  const titleTarget = '字号一级一级长起来';
  await apply([{ kind: 'text', selector: '#hero-title', text: titleTarget }]);
  await page.waitForFunction(() => document.querySelector('#hero-title').textContent.includes('字号'), null, {
    timeout: 20_000,
  });
  await waitForIdle(page);
  await page.waitForTimeout(200);
  await page.evaluate(() => clearInterval(window.__feelSampler));
  const titleFrames = await page.evaluate(() => window.__feelFrames);

  const fontSizes = [...new Set(titleFrames.map((frame) => frame.mirrorFont).filter((size) => size !== null))];
  const maxFont = fontSizes.length ? Math.max(...fontSizes) : 0;
  check(
    '5 · the title mirror grows through several sizes',
    fontSizes.length >= 3 && maxFont > 18,
    `${fontSizes.length} sizes · ${fontSizes.map((size) => size.toFixed(1)).join(', ')}`,
  );
  const heroRealSize = await page.evaluate(() =>
    parseFloat(getComputedStyle(document.querySelector('#hero-title')).fontSize),
  );
  check(
    '5 · the real node keeps its authored font size',
    Math.abs(heroRealSize - maxFont) < 1,
    `node ${heroRealSize.toFixed(1)}px · mirror peak ${maxFont.toFixed(1)}px`,
  );

  /* ------------------------------------------------------------------ */
  /* 6. Delete: red selection overlay, never an invert filter            */
  /* ------------------------------------------------------------------ */
  await page.evaluate((selector) => {
    const frames = [];
    window.__deleteFeel = frames;
    const started = performance.now();
    const timer = setInterval(() => {
      const node = document.querySelector(selector);
      const overlay = document.querySelector('.cs-delete-selection');
      frames.push({
        t: performance.now(),
        filter: node ? node.style.filter : null,
        computedFilter: node ? getComputedStyle(node).filter : null,
        overlay: overlay
          ? {
              border: getComputedStyle(overlay).borderTopColor,
              width: getComputedStyle(overlay).borderTopWidth,
              background: getComputedStyle(overlay).backgroundColor,
            }
          : null,
      });
      if (performance.now() - started > 6000) clearInterval(timer);
    }, 30);
    window.__deleteFeelTimer = timer;
  }, '[data-sw-id="card-ops"]');

  await apply([{ kind: 'delete', selector: '[data-sw-id="card-ops"]', parentSelector: '#grid' }]);
  await page.waitForFunction(() => !document.querySelector('[data-sw-id="card-ops"]'), null, {
    timeout: 15_000,
  });
  await waitForIdle(page);
  await page.evaluate(() => clearInterval(window.__deleteFeelTimer));
  const deleteFrames = await page.evaluate(() => window.__deleteFeel);

  const inverted = deleteFrames.filter(
    (frame) => (frame.filter || '').includes('invert') || (frame.computedFilter || '').includes('invert'),
  );
  check(
    '6 · no frame ever inverts the deleted node',
    inverted.length === 0,
    `${deleteFrames.length} frames · ${inverted.length} with invert`,
  );
  const overlayFrames = deleteFrames.filter((frame) => frame.overlay);
  const redOverlay = overlayFrames.find(
    (frame) => parseCssColor(frame.overlay.border)?.r === 242 && frame.overlay.width === '2px',
  );
  check(
    '6 · a red selection overlay marks the delete',
    Boolean(redOverlay),
    redOverlay ? `${redOverlay.overlay.border} ${redOverlay.overlay.width}` : 'no .cs-delete-selection frame',
  );
  const lingeringFilter = await page.evaluate(
    () => document.querySelectorAll('#grid > *').length && Array.from(document.querySelectorAll('#grid > *')).some((node) => node.style.filter.includes('invert')),
  );
  check('6 · no surviving node keeps an invert filter', lingeringFilter === false);

  /* ------------------------------------------------------------------ */
  /* 7. Create: cross cursor draws a frame with a size badge             */
  /* ------------------------------------------------------------------ */
  await page.evaluate((selector) => {
    const frames = [];
    window.__createFeel = frames;
    const started = performance.now();
    const timer = setInterval(() => {
      const cross = Array.from(document.querySelectorAll('.cs-cursor')).some(
        (cursor) => cursor.dataset.shape === 'cross',
      );
      const ghost = document.querySelector('.cs-create-ghost');
      const badge = document.querySelector('.cs-create-ghost-badge');
      frames.push({
        t: performance.now(),
        cross,
        ghost: Boolean(ghost),
        badge: badge ? badge.textContent.trim() : '',
        width: ghost ? ghost.style.width : '',
        height: ghost ? ghost.style.height : '',
        node: Boolean(document.querySelector(selector)),
      });
      if (performance.now() - started > 6000) clearInterval(timer);
    }, 20);
    window.__createFeelTimer = timer;
  }, '[data-sw-id="card-feel"]');

  await apply([
    {
      kind: 'create',
      parentSelector: '#grid',
      index: 0,
      selector: '[data-sw-id="card-feel"]',
      html: `<article class="card card--new" data-sw-id="card-feel" style="--accent: #f0abfc">
  <div class="card__mark" aria-hidden="true"></div>
  <h3 class="card__title">手感验证卡片</h3>
  <p class="card__body">十字光标先画框，再填充显现。</p>
</article>`,
    },
  ]);
  await page.waitForFunction(() => Boolean(document.querySelector('[data-sw-id="card-feel"]')), null, {
    timeout: 15_000,
  });
  // Mid-drag: cross cursor, blue frame and the W × H badge are all on screen.
  await page.waitForTimeout(1000);
  await page.screenshot({ path: `${ARTIFACTS}/08-feel.png` });
  await waitForIdle(page);
  await page.evaluate(() => clearInterval(window.__createFeelTimer));
  const createFrames = await page.evaluate(() => window.__createFeel);

  const crossFrame = createFrames.find((frame) => frame.cross);
  check(
    '7 · a cross cursor draws the create frame',
    Boolean(crossFrame),
    `${createFrames.filter((frame) => frame.cross).length} cross frames`,
  );
  const ghostFrames = createFrames.filter((frame) => frame.ghost);
  const cardRect = await page.evaluate(() => {
    const node = document.querySelector('[data-sw-id="card-feel"]');
    if (!node) return null;
    const rect = node.getBoundingClientRect();
    return { width: Math.round(rect.width), height: Math.round(rect.height) };
  });
  const badgeFrames = ghostFrames
    .map((frame) => {
      const match = /^(\d+)\s*×\s*(\d+)$/.exec(frame.badge);
      return match ? { w: Number(match[1]), h: Number(match[2]), badge: frame.badge } : null;
    })
    .filter(Boolean);
  const finalBadge = badgeFrames[badgeFrames.length - 1] || null;
  check(
    '7 · the create ghost box shows a real W × H badge',
    Boolean(finalBadge) &&
      finalBadge.w > 20 &&
      finalBadge.h > 20 &&
      Boolean(cardRect) &&
      // The frame hugs the node while it is still at its entrance scale (0.98).
      Math.abs(finalBadge.w - cardRect.width) / cardRect.width < 0.04 &&
      Math.abs(finalBadge.h - cardRect.height) / cardRect.height < 0.04,
    finalBadge && cardRect
      ? `badge "${finalBadge.badge}" · node ${cardRect.width} × ${cardRect.height}`
      : 'no sized badge frame',
  );
  const midDrag = ghostFrames.find(
    (frame) => parseFloat(frame.width) > 4 && parseFloat(frame.height) > 4,
  );
  check(
    '7 · the create frame grows with the drag',
    Boolean(midDrag) && ghostFrames.length > 3,
    midDrag ? `${ghostFrames.length} frames · mid ${midDrag.width}` : 'ghost never grew',
  );
} catch (error) {
  console.error('\nFAILED with an exception:\n');
  console.error(error && error.stack ? error.stack : error);
  failures.push('exception');
} finally {
  await browser.close();
}

console.log(`\npage errors: ${pageErrors.length}${pageErrors.length ? `\n${pageErrors.join('\n')}` : ''}`);
console.log(
  `console errors: ${consoleErrors.length}${consoleErrors.length ? `\n${consoleErrors.join('\n')}` : ''}`,
);
check('no pageerror during the feel run', pageErrors.length === 0, pageErrors.join(' | '));

if (failures.length) {
  console.log(`\nFEEL E2E FAILED · ${failures.length} check(s): ${failures.join('; ')}`);
  process.exit(1);
}
console.log('\nFEEL E2E PASSED · all acceptance checks');
process.exit(0);

function parseCssColor(value) {
  if (!value) return null;
  const match = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,/\s]+([\d.]+))?\s*\)/i.exec(value);
  if (!match) return null;
  return {
    r: Number(match[1]),
    g: Number(match[2]),
    b: Number(match[3]),
    a: match[4] === undefined ? 1 : Number(match[4]),
  };
}
