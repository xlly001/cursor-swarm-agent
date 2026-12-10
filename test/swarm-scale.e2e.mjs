import { existsSync } from 'node:fs';
import { platform } from 'node:os';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const URL = 'http://127.0.0.1:5173/?lang=zh';
const API = 'http://127.0.0.1:4571';
const BENCH_SIZE = 80;
const MIN_AGENTS = 8;
const MAX_AGENTS = 48;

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

/** Interval table for a set of scheduler events, filtered by task-id prefix. */
function intervalsOf(events, prefix) {
  const assigns = events.filter(
    (event) => event.type === 'assign' && String(event.taskId).startsWith(prefix),
  );
  const ends = new Map(
    events
      .filter((event) => (event.type === 'done' || event.type === 'fail') && String(event.taskId).startsWith(prefix))
      .map((event) => [event.taskId, event.at]),
  );
  return assigns.map((event) => ({
    taskId: event.taskId,
    cursorId: event.cursorId,
    start: event.at,
    end: ends.get(event.taskId) ?? event.at,
  }));
}

await mkdir('test/artifacts', { recursive: true });

let browserPath;
try {
  browserPath = resolveBrowser();
} catch (error) {
  console.error(`SWARM SCALE E2E ENVIRONMENT ERROR · ${error.message}`);
  process.exit(1);
}

try {
  const health = await fetch(`${API}/health`);
  if (!health.ok) throw new Error(`health returned ${health.status}`);
} catch (error) {
  console.error(
    `SWARM SCALE E2E ENVIRONMENT ERROR · local service ${API} is not reachable (${error.message}). ` +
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

  const boot = await page.evaluate(() => window.__cursorSwarm.getState());
  check(
    'pool starts at the MIN of 8 agents',
    boot.cursorCount >= MIN_AGENTS && boot.swarm.active >= MIN_AGENTS,
    `cursorCount ${boot.cursorCount} · active ${boot.swarm.active}`,
  );
  check(
    'pool bounds are 8 / 48',
    boot.swarm.min === MIN_AGENTS && boot.swarm.max === MAX_AGENTS,
    `${boot.swarm.min} / ${boot.swarm.max}`,
  );

  /* ------------------------------------------------------------------ */
  /* C · scoring: the picked cursor has the smallest score of that task  */
  /* ------------------------------------------------------------------ */
  const SCORE_TASK = 'score-probe';
  await apply([{ id: SCORE_TASK, kind: 'text', selector: '#hero-title', text: '评分探针一次' }]);
  await page.waitForFunction(
    (taskId) => window.__cursorSwarm.getState().events.some((event) => event.type === 'assign' && event.taskId === taskId),
    SCORE_TASK,
    { timeout: 20_000 },
  );

  const scorePick = await page.evaluate((taskId) => {
    const record = window.__cursorSwarm.getState().swarm.lastAssignments.find((item) => item.taskId === taskId);
    if (!record) return null;
    const minScore = Math.min(...record.candidates.map((candidate) => candidate.score));
    const pickedFromTable = record.candidates.find((candidate) => candidate.cursorId === record.cursorId) || null;
    return {
      cursorId: record.cursorId,
      score: record.score,
      distance: record.distance,
      viewportPriority: record.viewportPriority,
      candidates: record.candidates,
      minScore,
      pickedFromTable,
    };
  }, SCORE_TASK);

  const epsilon = 1e-6;
  check('C: the assignment was recorded', Boolean(scorePick), scorePick ? scorePick.cursorId : 'missing');
  check(
    'C: every idle cursor was scored',
    Boolean(scorePick) && scorePick.candidates.length >= MIN_AGENTS,
    scorePick ? `${scorePick.candidates.length} candidates` : 'none',
  );
  check(
    'C: picked cursor scored the minimum over all idle cursors',
    Boolean(scorePick) &&
      scorePick.pickedFromTable &&
      Math.abs(scorePick.pickedFromTable.score - scorePick.minScore) <= epsilon &&
      scorePick.candidates.every((candidate) => candidate.score >= scorePick.minScore - epsilon),
    scorePick
      ? `picked ${scorePick.score.toFixed(2)} · min ${scorePick.minScore.toFixed(2)} · distance ${scorePick.distance.toFixed(
          1,
        )}px · priority ${scorePick.viewportPriority}`
      : 'missing',
  );

  await page.waitForFunction(
    (taskId) => {
      const task = window.__cursorSwarm.getState().queue.find((item) => item.id === taskId);
      return !task || task.status === 'done' || task.status === 'failed';
    },
    SCORE_TASK,
    { timeout: 30_000 },
  );
  await waitForIdle(page);

  /* ------------------------------------------------------------------ */
  /* A · 80-task pressure: peak concurrency 8..48, pool grew, all done   */
  /* ------------------------------------------------------------------ */
  const selectors = await page.evaluate((n) => window.__cursorSwarm.enqueueBench(n), BENCH_SIZE);
  check(
    'A: enqueueBench() created 80 distinct targets',
    Array.isArray(selectors) && selectors.length === BENCH_SIZE && new Set(selectors).size === BENCH_SIZE,
    `${Array.isArray(selectors) ? selectors.length : 0} selector(s)`,
  );

  const benchOps = selectors.map((selector, index) => ({
    id: `bench-${index}`,
    kind: 'text',
    selector,
    text: `ok-${index}`,
  }));

  await apply(benchOps);
  await page.waitForFunction(
    (n) => {
      const tasks = window.__cursorSwarm
        .getState()
        .queue.filter((task) => String(task.id).startsWith('bench-'));
      return tasks.length >= n && tasks.every((task) => task.status === 'done' || task.status === 'failed');
    },
    BENCH_SIZE,
    { timeout: 120_000 },
  );

  const stress = await page.evaluate(() => {
    const state = window.__cursorSwarm.getState();
    return {
      events: state.events,
      swarm: state.swarm,
      failed: state.queue
        .filter((task) => String(task.id).startsWith('bench-') && task.status === 'failed')
        .map((task) => `${task.id}:${task.error || ''}`),
      done: state.queue.filter((task) => String(task.id).startsWith('bench-') && task.status === 'done').length,
      hud: document.querySelector('.cs-hud-count')?.textContent || '',
    };
  });

  // Evidence frame while the pool is still at its peak size.
  await page.screenshot({ path: 'test/artifacts/07-swarm-scale.png' });

  const benchIntervals = intervalsOf(stress.events, 'bench-');
  const peak = maxOverlap(benchIntervals);
  check(
    'A: all 80 bench tasks ran',
    benchIntervals.length === BENCH_SIZE,
    `${benchIntervals.length} assignment(s)`,
  );
  check(
    'A: peak concurrency is inside 8..48',
    peak >= MIN_AGENTS && peak <= MAX_AGENTS,
    `peak ${peak}`,
  );
  check('A: no bench task failed', stress.failed.length === 0, stress.failed.join(', ') || 'none');
  check(
    'A: all 80 bench tasks ended done',
    stress.done === BENCH_SIZE,
    `${stress.done}/${BENCH_SIZE} done`,
  );
  check(
    'A: the pool grew past the initial cast',
    stress.swarm.spawned >= MIN_AGENTS && stress.swarm.spawned > MIN_AGENTS,
    `spawned ${stress.swarm.spawned} · retired ${stress.swarm.retired} · want ${stress.swarm.want}`,
  );
  check(
    'A: peak used more agents than the initial cast',
    peak > MIN_AGENTS,
    `peak ${peak} vs initial ${MIN_AGENTS}`,
  );
  check(
    'A: HUD shows the live agent count, not a fixed 3',
    Number(stress.hud) >= MIN_AGENTS && Number(stress.hud) !== 3,
    `hud "${stress.hud}" · active ${stress.swarm.active}`,
  );

  const benchTexts = await page.evaluate((sels) => sels.map((s) => document.querySelector(s)?.textContent), selectors);
  check(
    'A: every bench node holds its own final text',
    benchTexts.length === BENCH_SIZE && benchTexts.every((text, index) => text === `ok-${index}`),
    `${benchTexts.filter((text, index) => text === `ok-${index}`).length}/${BENCH_SIZE} correct`,
  );

  /* ------------------------------------------------------------------ */
  /* B · dependency latch: B cannot start before A ended                 */
  /* ------------------------------------------------------------------ */
  const gateStart = await page.evaluate(() => window.__cursorSwarm.getState().events.length);
  await apply([
    { id: 'gate-a', kind: 'text', selector: '#hero-title', text: '依赖门闩甲' },
    { id: 'gate-b', kind: 'text', selector: '#hero-title', text: '依赖门闩乙', deps: ['gate-a'] },
  ]);
  await page.waitForFunction(
    () => {
      const state = window.__cursorSwarm.getState();
      return ['gate-a', 'gate-b'].every((id) => {
        const task = state.queue.find((item) => item.id === id);
        return task && (task.status === 'done' || task.status === 'failed');
      });
    },
    null,
    { timeout: 40_000 },
  );
  await waitForIdle(page);

  const gate = await page.evaluate((start) => {
    const state = window.__cursorSwarm.getState();
    const events = state.events.slice(start);
    const assignA = events.find((event) => event.type === 'assign' && event.taskId === 'gate-a');
    const doneA = events.find((event) => event.type === 'done' && event.taskId === 'gate-a');
    const assignB = events.find((event) => event.type === 'assign' && event.taskId === 'gate-b');
    const taskB = state.queue.find((task) => task.id === 'gate-b');
    return {
      aStartedAt: assignA ? assignA.at : null,
      aEndedAt: doneA ? doneA.at : null,
      bStartedAt: assignB ? assignB.at : null,
      bStatus: taskB ? taskB.status : 'missing',
      bDeps: taskB ? taskB.deps : [],
      text: document.querySelector('#hero-title')?.textContent,
    };
  }, gateStart);

  check('B: op A ran', Boolean(gate.aStartedAt && gate.aEndedAt), `A ${gate.aStartedAt} → ${gate.aEndedAt}`);
  check('B: op B ran after the gate opened', Boolean(gate.bStartedAt), `B starts ${gate.bStartedAt}`);
  check(
    'B: B.startedAt >= A.endedAt',
    gate.bStartedAt !== null && gate.aEndedAt !== null && gate.bStartedAt >= gate.aEndedAt,
    `B ${gate.bStartedAt} vs A end ${gate.aEndedAt}`,
  );
  check('B: B declares its dependency on A', Array.isArray(gate.bDeps) && gate.bDeps.includes('gate-a'), JSON.stringify(gate.bDeps));
  check('B: the gated text is the final text', gate.text === '依赖门闩乙', String(gate.text));

  /* ------------------------------------------------------------------ */
  /* D · idle retirement: active drops below the peak, never under 8     */
  /* ------------------------------------------------------------------ */
  await page.waitForTimeout(4000);
  const idle = await page.evaluate(() => ({
    swarm: window.__cursorSwarm.getState().swarm,
    cursorCount: window.__cursorSwarm.getState().cursorCount,
    hud: document.querySelector('.cs-hud-count')?.textContent || '',
  }));

  check(
    'D: active dropped below the peak',
    idle.swarm.active < peak,
    `active ${idle.swarm.active} · peak ${peak}`,
  );
  check('D: the pool never goes under MIN', idle.swarm.active >= MIN_AGENTS, `active ${idle.swarm.active}`);
  check(
    'D: retired agents actually left the pool',
    idle.swarm.retired > 0 || idle.swarm.active === MIN_AGENTS,
    `retired ${idle.swarm.retired} · active ${idle.swarm.active} · spawned ${idle.swarm.spawned}`,
  );
  check(
    'D: want shrank back to MIN when idle',
    idle.swarm.want === MIN_AGENTS,
    `want ${idle.swarm.want} · backlog ${idle.swarm.backlog}`,
  );
  check(
    'D: HUD follows the live count',
    Number(idle.hud) === idle.swarm.active && Number(idle.hud) >= MIN_AGENTS,
    `hud "${idle.hud}" · active ${idle.swarm.active}`,
  );
  check(
    'D: the DOM pool matches active + leaving',
    idle.cursorCount === idle.swarm.active + idle.swarm.leaving,
    `dom ${idle.cursorCount} · active ${idle.swarm.active} · leaving ${idle.swarm.leaving}`,
  );

  /* ------------------------------------------------------------------ */
  /* Console health                                                      */
  /* ------------------------------------------------------------------ */
  const realPageErrors = pageErrors.filter((message) => !message.includes('favicon'));
  const realConsoleErrors = consoleErrors.filter(
    (message) => !message.includes('favicon') && !message.includes('404'),
  );
  check('no page errors', realPageErrors.length === 0, realPageErrors.join(' | '));
  check('no console errors', realConsoleErrors.length === 0, realConsoleErrors.join(' | '));
} finally {
  await browser.close();
}

console.log('');
if (failures.length) {
  console.error(`SWARM SCALE E2E FAILED · ${failures.length} check(s): ${failures.join(', ')}`);
  process.exit(1);
}
console.log('SWARM SCALE E2E PASSED · all acceptance checks');
