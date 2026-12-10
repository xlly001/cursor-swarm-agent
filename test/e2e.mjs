import { chromium } from 'playwright-core';
import { mkdir, writeFile } from 'node:fs/promises';

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const URL = 'http://127.0.0.1:5173/?lang=zh';
const API = 'http://127.0.0.1:4571';
const CARD_ID = 'card-agent-e2e';
const CARD_SELECTOR = `[data-sw-id="${CARD_ID}"]`;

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

async function waitForText(page, selector, expected, timeout = 20_000) {
  await page.waitForFunction(
    ({ selector, expected }) => document.querySelector(selector)?.textContent === expected,
    { selector, expected },
    { timeout },
  );
}

await mkdir('test/artifacts', { recursive: true });
await writeFile('watch-test.html', '<div data-sw-id="watch-target">旧的监听文案</div>\n', 'utf8');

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
  await page.waitForFunction(() => document.documentElement.dataset.demoReady === 'true');

  /* ------------------------------------------------------------------ */
  /* 1. Idle flocking                                                    */
  /* ------------------------------------------------------------------ */
  const startState = await page.evaluate(() => window.__cursorSwarm.getState());
  check('at least 8 cursors mounted', startState.cursorCount >= 8, `found ${startState.cursorCount}`);
  const cursorEls = await page.locator('.cs-cursor').count();
  check('at least 8 cursor SVG elements in DOM', cursorEls >= 8, `found ${cursorEls}`);

  await page.waitForTimeout(1200);
  const movedState = await page.evaluate(() => window.__cursorSwarm.getState());
  const moved = movedState.cursors.filter((cursor, index) => {
    const before = startState.cursors[index];
    return Math.hypot(cursor.x - before.x, cursor.y - before.y) > 3;
  });
  check('idle cursors are flocking', moved.length >= 2, `${moved.length}/3 moved`);
  await page.screenshot({ path: 'test/artifacts/01-idle.png' });

  /* ------------------------------------------------------------------ */
  /* 2. Text typing                                                      */
  /* ------------------------------------------------------------------ */
  const textTarget = 'AI 正在改写这一行';
  const textQueue = await queueLength(page);
  await page.evaluate(() => {
    const el = document.querySelector('#hero-title');
    window.__textProbe = [];
    const timer = setInterval(() => {
      const mirror = document.querySelector('[data-sw-mirror]');
      window.__textProbe.push({
        t: performance.now(),
        text: el.textContent,
        visibility: el.style.visibility,
        mirror: mirror ? mirror.textContent : null,
        caret: Boolean(document.querySelector('.cs-text-caret')),
      });
    }, 40);
    setTimeout(() => clearInterval(timer), 25_000);
  });

  await apply([{ kind: 'text', selector: '#hero-title', text: textTarget }]);
  await waitForQueue(page, textQueue + 1);
  await page.waitForTimeout(700);
  await page.screenshot({ path: 'test/artifacts/02-typing-mid.png' });
  await waitForText(page, '#hero-title', textTarget);
  await waitForIdle(page);

  const textProbe = await page.evaluate(() => window.__textProbe);
  const mirrors = [...new Set(textProbe.map((sample) => sample.mirror).filter((value) => value !== null))];
  const hiddenSamples = textProbe.filter((sample) => sample.visibility === 'hidden' && sample.mirror !== null);
  const caretSamples = textProbe.filter((sample) => sample.caret);
  const mirrorTimeline = textProbe.filter((sample) => sample.mirror !== null);
  const typingSpan = mirrorTimeline.length
    ? mirrorTimeline[mirrorTimeline.length - 1].t - mirrorTimeline[0].t
    : 0;

  check('text ends at the requested string', (await page.textContent('#hero-title')) === textTarget);
  check('text is typed in many steps (no block swap)', mirrors.length >= 5, `${mirrors.length} distinct mirror states`);
  check('real node is hidden while typing', hiddenSamples.length > 0, `${hiddenSamples.length} hidden samples`);
  check('typing caret is visible', caretSamples.length > 0, `${caretSamples.length} caret samples`);
  check('typing lasts longer than 250ms', typingSpan > 250, `${Math.round(typingSpan)}ms`);
  const revealed = await page.evaluate(() => ({
    visibility: document.querySelector('#hero-title').style.visibility,
    mirror: Boolean(document.querySelector('[data-sw-mirror]')),
  }));
  check('real node is revealed after typing', !revealed.visibility && !revealed.mirror);

  /* ------------------------------------------------------------------ */
  /* 3. Card insertion + outline + FLIP                                  */
  /* ------------------------------------------------------------------ */
  const beforeGrid = await page.evaluate(() => ({
    count: document.querySelector('#grid').children.length,
    rects: [...document.querySelector('#grid').children].map((el) => {
      const rect = el.getBoundingClientRect();
      return { x: rect.x, y: rect.y };
    }),
  }));

  await page.evaluate((id) => {
    window.__cardProbe = { outlineFrames: 0, entranceFrames: 0, flipFrames: 0, cardFound: false };
    const started = performance.now();
    const tick = () => {
      const probe = window.__cardProbe;
      if (document.querySelector('.cs-create-outline')) probe.outlineFrames++;
      const card = document.querySelector(`[data-sw-id="${id}"]`);
      if (card) {
        probe.cardFound = true;
        if (card.getAnimations().length > 0) probe.entranceFrames++;
      }
      for (const sibling of document.querySelectorAll(`#grid > *:not([data-sw-id="${id}"])`)) {
        if (sibling.getAnimations().length > 0) probe.flipFrames++;
      }
      if (performance.now() - started < 7000) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, CARD_ID);

  const cardQueue = await queueLength(page);
  await apply([
    {
      kind: 'create',
      parentSelector: '#grid',
      index: 0,
      selector: CARD_SELECTOR,
      html: `<article class="card card--new" data-sw-id="${CARD_ID}" style="--accent: #7dd3fc">
  <div class="card__mark" aria-hidden="true"></div>
  <h3 class="card__title">端到端验证卡片</h3>
  <p class="card__body">描边、淡入与 FLIP 都应在浏览器里真实发生。</p>
</article>`,
    },
  ]);
  await waitForQueue(page, cardQueue + 1);

  for (let i = 0; i < 80; i++) {
    if (await page.locator('.cs-create-outline').count()) {
      await page.screenshot({ path: 'test/artifacts/03-card-outline.png' });
      break;
    }
    await page.waitForTimeout(25);
  }

  await page.waitForFunction(
    (selector) => Boolean(document.querySelector(selector)),
    CARD_SELECTOR,
    { timeout: 10_000 },
  );
  await waitForIdle(page);
  await page.waitForTimeout(250);
  await page.screenshot({ path: 'test/artifacts/04-card-done.png' });

  const cardProbe = await page.evaluate(() => window.__cardProbe);
  const cardState = await page.evaluate(
    ({ selector, cardId }) => ({
      count: document.querySelector('#grid').children.length,
      duplicates: document.querySelectorAll(selector).length,
      title: document.querySelector(`${selector} .card__title`)?.textContent,
      cardId: document.querySelector(selector)?.dataset.swId || cardId,
    }),
    { selector: CARD_SELECTOR, cardId: CARD_ID },
  );
  check('card is inserted at the requested index', cardState.count === beforeGrid.count + 1);
  check('card is not duplicated', cardState.duplicates === 1, `${cardState.duplicates} node(s)`);
  check('card content is correct', cardState.title === '端到端验证卡片');
  check('outline is drawn before entrance', cardProbe.outlineFrames > 0, `${cardProbe.outlineFrames} frames`);
  check('card scale/fade entrance runs', cardProbe.entranceFrames > 0, `${cardProbe.entranceFrames} frames`);
  check('siblings are FLIP-compensated', cardProbe.flipFrames > 0, `${cardProbe.flipFrames} frames`);

  /* ------------------------------------------------------------------ */
  /* 4. Style color chip                                                 */
  /* ------------------------------------------------------------------ */
  await page.evaluate(() => {
    window.__styleProbe = { chipFrames: 0 };
    const started = performance.now();
    const tick = () => {
      if (document.querySelector('.cs-style-chip')) window.__styleProbe.chipFrames++;
      if (performance.now() - started < 5000) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  const styleQueue = await queueLength(page);
  await apply([
    { kind: 'style', selector: '#swatch', changes: [{ prop: 'background', after: '#f472b6' }] },
  ]);
  await waitForQueue(page, styleQueue + 1);
  await page.waitForFunction(
    () => getComputedStyle(document.querySelector('#swatch')).backgroundColor === 'rgb(244, 114, 182)',
    null,
    { timeout: 10_000 },
  );
  await waitForIdle(page);
  const styleProbe = await page.evaluate(() => window.__styleProbe);
  check('color chip is dragged to the target', styleProbe.chipFrames > 0, `${styleProbe.chipFrames} frames`);
  check(
    'style change is applied',
    (await page.evaluate(() => getComputedStyle(document.querySelector('#swatch')).backgroundColor)) ===
      'rgb(244, 114, 182)',
  );

  /* ------------------------------------------------------------------ */
  /* 5. Concurrency: 3 cursors, distinct nodes                           */
  /* ------------------------------------------------------------------ */
  const eventStart = await page.evaluate(() => window.__cursorSwarm.getState().events.length);
  const concurrentOps = [
    { kind: 'text', selector: '#hero-title', text: '并发光标 A' },
    { kind: 'text', selector: '#hero-lede', text: '并发光标 B' },
    { kind: 'text', selector: '#panel-copy', text: '并发光标 C' },
  ];
  const concurrentQueue = await queueLength(page);
  await apply(concurrentOps);
  await waitForQueue(page, concurrentQueue + 3);
  await waitForText(page, '#hero-title', '并发光标 A');
  await waitForText(page, '#hero-lede', '并发光标 B');
  await waitForText(page, '#panel-copy', '并发光标 C');
  await waitForIdle(page);

  const concurrencyEvents = await page.evaluate(
    (start) => window.__cursorSwarm.getState().events.slice(start),
    eventStart,
  );
  const assigns = concurrencyEvents.filter((event) => event.type === 'assign');
  const doneMap = new Map(
    concurrencyEvents.filter((event) => event.type === 'done').map((event) => [event.taskId, event.at]),
  );
  const intervals = assigns.map((event) => ({
    taskId: event.taskId,
    cursorId: event.cursorId,
    selector: event.selector,
    start: event.at,
    end: doneMap.get(event.taskId) ?? event.at,
  }));
  const concurrency = maxOverlap(intervals);
  check('three cursors work at the same time', concurrency >= 3, `max overlap ${concurrency}`);
  check('work is spread over all 3 cursors', new Set(intervals.map((item) => item.cursorId)).size === 3);
  check(
    'concurrent tasks target distinct nodes',
    new Set(intervals.map((item) => item.selector)).size === 3,
  );

  /* ------------------------------------------------------------------ */
  /* 6. Same-node lock                                                   */
  /* ------------------------------------------------------------------ */
  const lockStart = await page.evaluate(() => window.__cursorSwarm.getState().events.length);
  const lockOps = [
    { kind: 'text', selector: '#watch-target', text: '锁定测试甲' },
    { kind: 'text', selector: '#watch-target', text: '锁定测试乙' },
  ];
  const lockQueue = await queueLength(page);
  await apply(lockOps);
  await waitForQueue(page, lockQueue + 2);
  await waitForText(page, '#watch-target', '锁定测试乙');
  await waitForIdle(page);

  const lockEvents = await page.evaluate(
    (start) => window.__cursorSwarm.getState().events.slice(start),
    lockStart,
  );
  const lockAssigns = lockEvents.filter((event) => event.type === 'assign');
  const lockDone = new Map(
    lockEvents.filter((event) => event.type === 'done').map((event) => [event.taskId, event.at]),
  );
  const lockIntervals = lockAssigns.map((event) => ({
    taskId: event.taskId,
    start: event.at,
    end: lockDone.get(event.taskId) ?? event.at,
  }));
  const overlap = maxOverlap(lockIntervals);
  check('same node is locked (no concurrent grab)', lockIntervals.length === 2 && overlap === 1, `overlap ${overlap}`);
  check(
    'both same-node tasks completed',
    lockIntervals.every((item) => lockDone.has(item.taskId)),
  );

  /* ------------------------------------------------------------------ */
  /* 7. Delete: red selection overlay, exit, sibling FLIP                */
  /* ------------------------------------------------------------------ */
  const DELETE_SELECTOR = CARD_SELECTOR;
  const gridCountBeforeDelete = await page.evaluate(() => document.querySelector('#grid').children.length);

  await page.evaluate((sel) => {
    window.__deleteProbe = { invertFrames: 0, overlayFrames: 0, exitFrames: 0, flipFrames: 0 };
    const started = performance.now();
    const tick = () => {
      const probe = window.__deleteProbe;
      const el = document.querySelector(sel);
      if (el) {
        if (el.style.filter.includes('invert')) probe.invertFrames++;
        if (el.getAnimations().length > 0) probe.exitFrames++;
      }
      // Module 08 replaced the invert with a red overlay; sample both so the
      // probe can prove the overlay appears and the filter never does.
      if (document.querySelector('.cs-delete-selection')) probe.overlayFrames++;
      for (const sibling of document.querySelectorAll('#grid > *')) {
        if (sibling === el) continue;
        if (sibling.getAnimations().length > 0) probe.flipFrames++;
      }
      if (performance.now() - started < 6000) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, DELETE_SELECTOR);

  const deleteQueue = await queueLength(page);
  await apply([{ kind: 'delete', selector: DELETE_SELECTOR, parentSelector: '#grid' }]);
  await waitForQueue(page, deleteQueue + 1);
  await page.waitForFunction((sel) => !document.querySelector(sel), DELETE_SELECTOR, { timeout: 15_000 });
  await waitForIdle(page);
  await page.waitForTimeout(120);

  const deleteProbe = await page.evaluate(() => window.__deleteProbe);
  const deleteState = await page.evaluate(
    ({ sel, before }) => ({
      gone: !document.querySelector(sel),
      count: document.querySelector('#grid').children.length,
      before,
      task:
        window.__cursorSwarm
          .getState()
          .queue.find((task) => task.kind === 'delete' && task.selector === sel) || null,
    }),
    { sel: DELETE_SELECTOR, before: gridCountBeforeDelete },
  );
  check('delete removes the node from the page', deleteState.gone);
  check(
    'delete leaves the parent child count consistent',
    deleteState.count === deleteState.before - 1,
    `${deleteState.count} vs ${deleteState.before - 1}`,
  );
  check(
    'delete marks the node with a red selection overlay',
    deleteProbe.overlayFrames > 0,
    `${deleteProbe.overlayFrames} frames`,
  );
  check(
    'delete never filter-inverts the node',
    deleteProbe.invertFrames === 0,
    `${deleteProbe.invertFrames} frames`,
  );
  check('delete plays an exit animation before removing', deleteProbe.exitFrames > 0, `${deleteProbe.exitFrames} frames`);
  check('delete FLIPs the surviving siblings', deleteProbe.flipFrames > 0, `${deleteProbe.flipFrames} frames`);
  check(
    'delete locks both the node and its parent',
    Boolean(deleteState.task) &&
      deleteState.task.locks.includes(`node:${DELETE_SELECTOR}`) &&
      deleteState.task.locks.includes('parent:#grid'),
    (deleteState.task?.locks || []).join(', '),
  );

  /* ------------------------------------------------------------------ */
  /* 8. Structure stage: two bins + a text leaf                          */
  /* ------------------------------------------------------------------ */
  const STAGE = '[data-sw-id="mv-stage"]';
  const BIN_A = '[data-sw-id="mv-bin-a"]';
  const BIN_B = '[data-sw-id="mv-bin-b"]';
  const MOVE_TARGET = '[data-sw-id="card-text"]';
  const LEAF = '[data-sw-id="mv-leaf"]';

  const stageQueue = await queueLength(page);
  await apply([
    {
      kind: 'create',
      parentSelector: '#grid',
      index: 0,
      selector: STAGE,
      html: `<section class="card" data-sw-id="mv-stage" style="--accent:#86efac">
  <span class="card__index">05</span>
  <div class="card__mark" aria-hidden="true"></div>
  <h3 class="card__title">结构操作舞台</h3>
  <p class="card__body">删除、移动与重排在这里真实发生。</p>
</section>`,
    },
    {
      kind: 'create',
      parentSelector: STAGE,
      index: 0,
      selector: BIN_A,
      html: `<div data-sw-id="mv-bin-a" style="min-height:84px;padding:6px;border:1px dashed rgba(134,239,172,.45);border-radius:10px"><span data-sw-id="mv-seed-a" style="display:block;height:16px;color:#94a3b8;font-size:11px">A</span></div>`,
    },
    {
      kind: 'create',
      parentSelector: STAGE,
      index: 1,
      selector: BIN_B,
      html: `<div data-sw-id="mv-bin-b" style="min-height:84px;padding:6px;border:1px dashed rgba(125,211,252,.45);border-radius:10px;margin-top:8px"><span data-sw-id="mv-seed-b" style="display:block;height:16px;color:#94a3b8;font-size:11px">B</span></div>`,
    },
    {
      kind: 'create',
      parentSelector: BIN_B,
      index: 1,
      selector: LEAF,
      html: `<p data-sw-id="mv-leaf" style="margin:0;color:#e2e8f0;font-size:12px;line-height:1.6">移动前文案</p>`,
    },
  ]);
  await waitForQueue(page, stageQueue + 4);
  await page.waitForFunction(
    ({ stage, binA, binB, leaf }) =>
      Boolean(
        document.querySelector(stage) &&
          document.querySelector(binA) &&
          document.querySelector(binB) &&
          document.querySelector(leaf),
      ),
    { stage: STAGE, binA: BIN_A, binB: BIN_B, leaf: LEAF },
    { timeout: 25_000 },
  );
  await waitForIdle(page);

  /* ------------------------------------------------------------------ */
  /* 9. Cross-parent move keeps element identity, FLIPs both parents     */
  /* ------------------------------------------------------------------ */
  await page.evaluate(({ target, dest }) => {
    const node = document.querySelector(target);
    if (node) node.dataset.probeId = 'probe-move-1';
    window.__moveProbe = { nodeFlip: 0, sourceFlip: 0, destFlip: 0 };
    const started = performance.now();
    const tick = () => {
      const probe = window.__moveProbe;
      const el = document.querySelector(target);
      if (el && el.getAnimations().length > 0) probe.nodeFlip++;
      for (const sibling of document.querySelectorAll('#grid > *')) {
        if (sibling === el) continue;
        if (sibling.getAnimations().length > 0) probe.sourceFlip++;
      }
      for (const sibling of document.querySelectorAll(`${dest} > *`)) {
        if (sibling === el) continue;
        if (sibling.getAnimations().length > 0) probe.destFlip++;
      }
      if (performance.now() - started < 6000) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, { target: MOVE_TARGET, dest: BIN_A });

  const moveQueue = await queueLength(page);
  await apply([
    { kind: 'move', selector: MOVE_TARGET, parentSelector: BIN_A, fromParentSelector: '#grid', index: 0 },
  ]);
  await waitForQueue(page, moveQueue + 1);
  await page.waitForFunction(
    ({ target, dest }) => document.querySelector(target)?.parentElement === document.querySelector(dest),
    { target: MOVE_TARGET, dest: BIN_A },
    { timeout: 20_000 },
  );
  await waitForIdle(page);
  await page.waitForTimeout(120);

  const moveState = await page.evaluate(
    ({ target }) => {
      const el = document.querySelector(target);
      return {
        parentId: el?.parentElement?.dataset.swId || null,
        index: el?.parentElement ? [...el.parentElement.children].indexOf(el) : -1,
        probeId: el?.dataset.probeId || null,
        task:
          window.__cursorSwarm
            .getState()
            .queue.find((task) => task.kind === 'move' && task.selector === target) || null,
      };
    },
    { target: MOVE_TARGET },
  );
  const moveProbe = await page.evaluate(() => window.__moveProbe);

  check(
    'move re-parents the node to the requested index',
    moveState.parentId === 'mv-bin-a' && moveState.index === 0,
    `parent ${moveState.parentId} · index ${moveState.index}`,
  );
  check(
    'move keeps the same DOM element (dataset.probeId survives)',
    moveState.probeId === 'probe-move-1',
    String(moveState.probeId),
  );
  check('move FLIPs the moving node', moveProbe.nodeFlip > 0, `${moveProbe.nodeFlip} frames`);
  check('move FLIPs siblings in the source parent', moveProbe.sourceFlip > 0, `${moveProbe.sourceFlip} frames`);
  check('move FLIPs siblings in the destination parent', moveProbe.destFlip > 0, `${moveProbe.destFlip} frames`);
  check(
    'move locks node, source parent and destination parent',
    Boolean(moveState.task) &&
      moveState.task.locks.includes(`node:${MOVE_TARGET}`) &&
      moveState.task.locks.includes('parent:#grid') &&
      moveState.task.locks.includes('parent:[data-sw-id="mv-bin-a"]'),
    (moveState.task?.locks || []).join(', '),
  );

  /* ------------------------------------------------------------------ */
  /* 10. Reorder: complete child order, identity kept, every child FLIPs */
  /* ------------------------------------------------------------------ */
  const orderSetup = await page.evaluate(() => {
    const children = [...document.querySelector('#grid').children];
    for (const child of children) {
      if (child.dataset.swId) child.dataset.probeId = `probe-order-${child.dataset.swId}`;
    }
    window.__reorderProbe = { flipFrames: 0 };
    const started = performance.now();
    const tick = () => {
      let flips = 0;
      for (const child of document.querySelectorAll('#grid > *')) {
        if (child.getAnimations().length > 0) flips++;
      }
      if (flips) window.__reorderProbe.flipFrames++;
      if (performance.now() - started < 6000) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    return {
      ids: children.map((child) => child.dataset.swId || null),
      stable: children.every((child) => Boolean(child.dataset.swId)),
    };
  });
  check(
    'reorder fixture has stable ids for every grid child',
    orderSetup.stable && orderSetup.ids.length >= 3,
    `${orderSetup.ids.length} child(ren)`,
  );

  const wantedOrder = [...orderSetup.ids].reverse();
  const reorderQueue = await queueLength(page);
  await apply([
    {
      kind: 'reorder',
      parentSelector: '#grid',
      items: wantedOrder.map((id) => `[data-sw-id="${id}"]`),
    },
  ]);
  await waitForQueue(page, reorderQueue + 1);
  await page.waitForFunction(
    (expected) => {
      const live = [...document.querySelector('#grid').children].map((child) => child.dataset.swId);
      return live.join('|') === expected.join('|');
    },
    wantedOrder,
    { timeout: 15_000 },
  );
  await waitForIdle(page);
  await page.waitForTimeout(120);

  const reorderState = await page.evaluate(() => {
    const children = [...document.querySelector('#grid').children];
    return {
      ids: children.map((child) => child.dataset.swId || null),
      identity:
        children.every((child) => child.dataset.probeId === `probe-order-${child.dataset.swId}`),
      task:
        window.__cursorSwarm
          .getState()
          .queue.find((task) => task.kind === 'reorder' && task.selector === '#grid') || null,
    };
  });
  const reorderProbe = await page.evaluate(() => window.__reorderProbe);

  check(
    'reorder applies the requested child order',
    reorderState.ids.join('|') === wantedOrder.join('|'),
    reorderState.ids.join('|'),
  );
  check('reorder keeps every node identity (dataset.probeId)', reorderState.identity);
  check('reorder FLIPs every child', reorderProbe.flipFrames > 0, `${reorderProbe.flipFrames} frames`);
  check(
    'reorder locks the parent and every participant',
    Boolean(reorderState.task) &&
      reorderState.task.locks.includes('parent:#grid') &&
      wantedOrder.every((id) => reorderState.task.locks.includes(`node:[data-sw-id="${id}"]`)),
    (reorderState.task?.locks || []).join(', '),
  );

  /* ------------------------------------------------------------------ */
  /* 11. Locks under contention                                          */
  /* ------------------------------------------------------------------ */
  const CX_ID = 'cx-card';
  const CX_SELECTOR = `[data-sw-id="${CX_ID}"]`;
  const CD_DELETE = '[data-sw-id="card-ops"]';

  const cdStart = await page.evaluate(() => window.__cursorSwarm.getState().events.length);
  const cdQueue = await queueLength(page);
  await apply([
    {
      kind: 'create',
      parentSelector: '#grid',
      index: 0,
      selector: CX_SELECTOR,
      html: `<article class="card" data-sw-id="${CX_ID}" style="--accent:#fbbf24">
  <span class="card__index">06</span>
  <div class="card__mark" aria-hidden="true"></div>
  <h3 class="card__title">并发新增</h3>
  <p class="card__body">与同一父节点上的删除互斥。</p>
</article>`,
    },
    { kind: 'delete', selector: CD_DELETE, parentSelector: '#grid' },
  ]);
  await waitForQueue(page, cdQueue + 2);
  await page.waitForFunction(
    ({ created, removed }) =>
      Boolean(document.querySelector(created)) && !document.querySelector(removed),
    { created: CX_SELECTOR, removed: CD_DELETE },
    { timeout: 25_000 },
  );
  await waitForIdle(page);

  const cdEvents = await page.evaluate(
    (start) => window.__cursorSwarm.getState().events.slice(start),
    cdStart,
  );
  const cdAssigns = cdEvents.filter(
    (event) =>
      event.type === 'assign' &&
      ((event.kind === 'create' && event.selector === CX_SELECTOR) ||
        (event.kind === 'delete' && event.selector === CD_DELETE)),
  );
  const cdDone = new Map(
    cdEvents.filter((event) => event.type === 'done').map((event) => [event.taskId, event.at]),
  );
  const cdIntervals = cdAssigns.map((event) => ({
    taskId: event.taskId,
    start: event.at,
    end: cdDone.get(event.taskId) ?? event.at,
  }));
  const cdOverlap = maxOverlap(cdIntervals);
  check(
    'delete + create on the same parent never overlap',
    cdAssigns.length === 2 && cdOverlap === 1,
    `overlap ${cdOverlap} across ${cdAssigns.length} task(s)`,
  );

  const MOVE_TEXT = '移动后的文案';
  const mtStart = await page.evaluate(() => window.__cursorSwarm.getState().events.length);
  const mtQueue = await queueLength(page);
  await apply([
    { kind: 'text', selector: LEAF, text: MOVE_TEXT },
    { kind: 'move', selector: LEAF, parentSelector: BIN_A, fromParentSelector: BIN_B, index: 1 },
  ]);
  await waitForQueue(page, mtQueue + 2);
  await page.waitForFunction(
    ({ leaf, binA, text }) =>
      document.querySelector(leaf)?.textContent === text &&
      document.querySelector(leaf)?.parentElement === document.querySelector(binA),
    { leaf: LEAF, binA: BIN_A, text: MOVE_TEXT },
    { timeout: 25_000 },
  );
  await waitForIdle(page);

  const mtEvents = await page.evaluate(
    (start) => window.__cursorSwarm.getState().events.slice(start),
    mtStart,
  );
  const mtAssigns = mtEvents.filter(
    (event) =>
      event.type === 'assign' &&
      event.selector === LEAF &&
      (event.kind === 'text' || event.kind === 'move'),
  );
  const mtDone = new Map(
    mtEvents.filter((event) => event.type === 'done').map((event) => [event.taskId, event.at]),
  );
  const mtIntervals = mtAssigns.map((event) => ({
    taskId: event.taskId,
    start: event.at,
    end: mtDone.get(event.taskId) ?? event.at,
  }));
  const mtOverlap = maxOverlap(mtIntervals);
  check(
    'move + text on the same node never overlap',
    mtAssigns.length === 2 && mtOverlap === 1,
    `overlap ${mtOverlap} across ${mtAssigns.length} task(s)`,
  );
  check('both same-node structure tasks completed', mtIntervals.every((item) => mtDone.has(item.taskId)));
  check(
    'text then move end in the moved state',
    (await page.evaluate(({ leaf, text }) => {
      const el = document.querySelector(leaf);
      return el ? `${el.textContent}|${el.parentElement?.dataset.swId}` : 'missing';
    }, { leaf: LEAF, text: MOVE_TEXT })) === `${MOVE_TEXT}|mv-bin-a`,
  );

  /* ------------------------------------------------------------------ */
  /* 12. Refresh reconnect                                               */
  /* ------------------------------------------------------------------ */
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__cursorSwarm?.getState().connected === true, null, {
    timeout: 15_000,
  });
  const afterReload = await page.evaluate(() => window.__cursorSwarm.getState());
  check('overlay reconnects after refresh', afterReload.connected && afterReload.cursorCount >= 8);

  /* ------------------------------------------------------------------ */
  /* 13. File watcher path (no Vite replay reload)                       */
  /* ------------------------------------------------------------------ */
  await page.evaluate(() => {
    window.__watcherSentinel = 'alive';
  });
  const watcherTarget = '文件监听第二次生效';
  await writeFile('watch-test.html', `<div data-sw-id="watch-target">${watcherTarget}</div>\n`, 'utf8');
  await waitForText(page, '#watch-target', watcherTarget, 20_000);
  const watcherState = await page.evaluate(() => ({
    sentinel: window.__watcherSentinel,
    connected: window.__cursorSwarm.getState().connected,
  }));
  const health = await fetch(`${API}/health`).then((response) => response.json());
  check('watcher operation stream reaches the page', watcherState.connected && (await page.textContent('#watch-target')) === watcherTarget);
  check('page did not full-reload during the watched edit', watcherState.sentinel === 'alive');
  check('watcher batch came from the file', health.lastBatch?.file === 'watch-test.html');

  /* A file write that removes a node must produce a real delete op. */
  await writeFile('watch-test.html', '<!-- cursor-swarm: node removed by module 01 -->\n', 'utf8');
  await page.waitForFunction(() => !document.querySelector('#watch-target'), null, { timeout: 20_000 });
  await page.waitForFunction(
    () => window.__cursorSwarm.getState().queue.some((task) => task.kind === 'delete'),
    null,
    { timeout: 20_000 },
  );
  await waitForIdle(page);
  const watcherDelete = await fetch(`${API}/health`).then((response) => response.json());
  const deleteFromFile = (watcherDelete.lastBatch?.ops || []).find((op) => op.kind === 'delete');
  check('file diff emits a delete op for a removed node', Boolean(deleteFromFile), JSON.stringify(deleteFromFile || null));
  check(
    'file-driven delete carries its parent selector',
    Boolean(deleteFromFile) && deleteFromFile.parentSelector === 'body',
    deleteFromFile?.parentSelector || 'missing',
  );

  /* ------------------------------------------------------------------ */
  /* 14. Console health                                                  */
  /* ------------------------------------------------------------------ */
  const realPageErrors = pageErrors.filter((message) => !message.includes('favicon'));
  const realConsoleErrors = consoleErrors.filter(
    (message) => !message.includes('favicon') && !message.includes('404'),
  );
  const failedTasks = await page.evaluate(() =>
    window.__cursorSwarm
      .getState()
      .queue.filter((task) => task.status === 'failed')
      .map((task) => `${task.kind}:${task.selector}`),
  );
  check('no task failed during the run', failedTasks.length === 0, failedTasks.join(', '));
  check('no page errors', realPageErrors.length === 0, realPageErrors.join(' | '));
  check('no console errors', realConsoleErrors.length === 0, realConsoleErrors.join(' | '));

  await page.screenshot({ path: 'test/artifacts/05-final.png' });
} finally {
  await browser.close();
}

console.log('');
if (failures.length) {
  console.error(`E2E FAILED · ${failures.length} check(s): ${failures.join(', ')}`);
  process.exit(1);
}
console.log('E2E PASSED · all acceptance checks');

function maxOverlap(intervals) {
  const points = [];
  for (const interval of intervals) {
    points.push({ t: interval.start, delta: 1 });
    points.push({ t: interval.end, delta: -1 });
  }
  points.sort((a, b) => a.t - b.t || a.delta - b.delta);
  let current = 0;
  let max = 0;
  for (const point of points) {
    current += point.delta;
    max = Math.max(max, current);
  }
  return max;
}
