import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { platform } from 'node:os';
import { chromium } from 'playwright-core';

const BASE = 'http://127.0.0.1:5173';
const API = 'http://127.0.0.1:4571';
const URL = `${BASE}/?lang=en`;
/** 6 code points × 10 = 60 typed characters for the key-tick assertion. */
const TEXT_60 = '音效逐字测试'.repeat(10);
/** A different 60-char line, so the second op is a real edit, not a no-op. */
const TEXT_60_ON = '声音逐字验证'.repeat(10);
/** 5 code points × 4 = 20 characters after sound is switched off again. */
const TEXT_20 = '静音无键声'.repeat(4);
const CARD_ID = 'sfx-card';
const CARD_SELECTOR = `[data-sw-id="${CARD_ID}"]`;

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

async function waitForTask(page, taskId, timeout = 45_000) {
  await page.waitForFunction(
    (id) => {
      const task = window.__cursorSwarm.getState().queue.find((item) => item.id === id);
      return Boolean(task) && (task.status === 'done' || task.status === 'failed');
    },
    taskId,
    { timeout },
  );
}

/** Queue drained and no cursor working — the batch is really settled. */
async function waitForSettled(page, timeout = 30_000) {
  await page.waitForFunction(
    () => {
      const controls = window.__cursorSwarm.getState().controls;
      return controls.queuedCount === 0 && controls.runningCount === 0;
    },
    null,
    { timeout },
  );
}

function logEntries(logs, fn) {
  return logs.filter((entry) => entry.fn === fn);
}

await mkdir('test/artifacts', { recursive: true });

let browserPath;
try {
  browserPath = resolveBrowser();
} catch (error) {
  console.error(`SFX E2E ENVIRONMENT ERROR · ${error.message}`);
  process.exit(1);
}

try {
  const health = await fetch(`${API}/health`);
  if (!health.ok) throw new Error(`health returned ${health.status}`);
} catch (error) {
  console.error(
    `SFX E2E ENVIRONMENT ERROR · local service ${API} is not reachable (${error.message}). ` +
      'Start it with `npm run dev` first.',
  );
  process.exit(1);
}

const browser = await chromium.launch({ executablePath: browserPath, headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const pageErrors = [];
const consoleErrors = [];
const consoleWarnings = [];
page.on('pageerror', (error) => pageErrors.push(error.message));
page.on('console', (message) => {
  if (message.type() === 'error') consoleErrors.push(message.text());
  if (message.type() === 'warning') consoleWarnings.push(message.text());
});

try {
  await page.goto(URL, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__cursorSwarm?.getState().connected === true, null, {
    timeout: 15_000,
  });
  await page.waitForFunction(() => document.documentElement.dataset.demoReady === 'true', null, {
    timeout: 15_000,
  });
  await page.waitForFunction(() => Boolean(document.querySelector('.cs-hud')), null, { timeout: 10_000 });
  // HUD entrance transition, so the sound button is clickable at opacity 1.
  await page.waitForTimeout(600);

  /* ------------------------------------------------------------------ */
  /* 6a · no AudioContext before the first explicit enable               */
  /* ------------------------------------------------------------------ */
  const boot = await page.evaluate(() => ({
    audioCreated: window.__swarmAudioCreated === true,
    logArray: Array.isArray(window.__swarmSfxLog),
    logLength: Array.isArray(window.__swarmSfxLog) ? window.__swarmSfxLog.length : -1,
    sound: window.__cursorSwarm.getState().hud.sound,
    sfx: window.__cursorSwarm.getState().sfx,
  }));
  check('6: sound starts muted in the HUD', boot.sound === false, `sound ${boot.sound}`);
  check('6: AudioContext is not created on load', boot.audioCreated === false && boot.sfx.audioCreated === false, `created ${boot.audioCreated}`);
  check('1: the sfx log exists and starts empty', boot.logArray === true && boot.logLength === 0, `log ${boot.logLength}`);

  /* ------------------------------------------------------------------ */
  /* 1 · muted run stays completely silent                               */
  /* ------------------------------------------------------------------ */
  await apply([{ id: 'sfx-muted-text', kind: 'text', selector: '#hero-lede', text: TEXT_60 }]);
  await waitForTask(page, 'sfx-muted-text');
  await waitForSettled(page);
  await page.waitForTimeout(250);
  const mutedLog = await page.evaluate(() => window.__swarmSfxLog);
  check('1: a full text op while muted writes no sfx log', mutedLog.length === 0, `${mutedLog.length} entries`);

  /* ------------------------------------------------------------------ */
  /* 6b · the HUD click is the gesture that creates the context          */
  /* ------------------------------------------------------------------ */
  await page.click('.cs-hud [data-action="sound"]');
  await page.waitForTimeout(250);
  const enabled = await page.evaluate(() => ({
    sound: window.__cursorSwarm.getState().hud.sound,
    label: (document.querySelector('.cs-hud [data-action="sound"]')?.textContent || '').trim(),
    audioCreated: window.__swarmAudioCreated === true,
    contextState: window.__swarmSfx?.context?.state || '',
    log: window.__swarmSfxLog,
  }));
  check('2: the HUD button turns sound on', enabled.sound === true && enabled.label === 'Sound on', `${enabled.sound} · "${enabled.label}"`);
  check('2: turning sound on writes a HUD entry to the log', logEntries(enabled.log, 'hud').length === 1 && enabled.log[0].fn === 'hud' && enabled.log[0].args[0].sound === true, JSON.stringify(enabled.log[0]));
  check('6: AudioContext is created only after the first enable', enabled.audioCreated === true && enabled.contextState !== '', `created ${enabled.audioCreated} · state ${enabled.contextState}`);

  /* ------------------------------------------------------------------ */
  /* 2 · 60 typed characters → at least 20 key ticks, panned             */
  /* ------------------------------------------------------------------ */
  await apply([{ id: 'sfx-text-60', kind: 'text', selector: '#hero-lede', text: TEXT_60_ON }]);
  await page.waitForTimeout(700);
  await page.screenshot({ path: 'test/artifacts/11-sfx.png' });
  await waitForTask(page, 'sfx-text-60');
  await waitForSettled(page);
  await page.waitForTimeout(250);

  const typingLog = await page.evaluate(() => window.__swarmSfxLog);
  const keys = logEntries(typingLog, 'key');
  const pans = keys.map((entry) => entry.pan);
  const panOk = pans.every((pan) => typeof pan === 'number' && pan >= -1 && pan <= 1);
  const distinctPans = new Set(pans.map((pan) => Math.round(pan * 1000)));
  check('2: a 60-char text op logs at least 20 key ticks', keys.length >= 20, `${keys.length} key entries`);
  check('2: every key pan is inside [-1, 1]', keys.length > 0 && panOk, pans.slice(0, 5).map((pan) => pan?.toFixed?.(3) ?? pan).join(' | '));
  check('2: the keys span at least 3 distinct pans', distinctPans.size >= 3, `${distinctPans.size} distinct`);
  check('2: the replay log stays capped at 200 entries', typingLog.length <= 200, `${typingLog.length} entries`);

  /* ------------------------------------------------------------------ */
  /* 3 · create → place + snap                                           */
  /* ------------------------------------------------------------------ */
  await page.evaluate(() => {
    window.__swarmSfxLog.length = 0;
  });
  await apply([
    {
      id: 'sfx-create',
      kind: 'create',
      parentSelector: '#grid',
      index: 0,
      selector: CARD_SELECTOR,
      html: `<article class="card" data-sw-id="${CARD_ID}">
  <span class="card__index">08</span>
  <div class="card__mark" aria-hidden="true"></div>
  <h3 class="card__title">音效卡片</h3>
  <p class="card__body">创建落点与画框完成各有一声。</p>
</article>`,
    },
  ]);
  await waitForTask(page, 'sfx-create');
  await waitForSettled(page);
  await page.waitForTimeout(250);
  const createLog = await page.evaluate(() => window.__swarmSfxLog);
  check('3: creating a card logs a place and a snap', logEntries(createLog, 'place').length >= 1 && logEntries(createLog, 'snap').length >= 1, `place ${logEntries(createLog, 'place').length} · snap ${logEntries(createLog, 'snap').length}`);
  check('3: the created card really exists', await page.evaluate((selector) => Boolean(document.querySelector(selector)), CARD_SELECTOR));

  /* ------------------------------------------------------------------ */
  /* 4 · delete → snap, batch finale exactly once, then silence          */
  /* ------------------------------------------------------------------ */
  await page.evaluate(() => {
    window.__swarmSfxLog.length = 0;
  });
  await apply([{ id: 'sfx-delete', kind: 'delete', selector: CARD_SELECTOR, parentSelector: '#grid' }]);
  await waitForTask(page, 'sfx-delete');
  await waitForSettled(page);
  await page.waitForTimeout(350);

  const deleteLog = await page.evaluate(() => window.__swarmSfxLog);
  const finales = logEntries(deleteLog, 'finale');
  check('4: deleting the card logs a snap', logEntries(deleteLog, 'snap').length >= 1, `${logEntries(deleteLog, 'snap').length} snap(s)`);
  check('4: the settled batch plays exactly one finale', finales.length === 1, `${finales.length} finale(s)`);

  const beforeSilence = deleteLog.length;
  await page.waitForTimeout(1500);
  const silentLog = await page.evaluate(() => window.__swarmSfxLog);
  check(
    '4: after the finale the engine is silent',
    logEntries(silentLog, 'finale').length === 1 && silentLog.length === beforeSilence,
    `${silentLog.length} entries (was ${beforeSilence})`,
  );

  /* ------------------------------------------------------------------ */
  /* 5 · switching sound off stops new key ticks                         */
  /* ------------------------------------------------------------------ */
  await page.click('.cs-hud [data-action="sound"]');
  await page.waitForTimeout(200);
  const soundOff = await page.evaluate(() => ({
    sound: window.__cursorSwarm.getState().hud.sound,
    label: (document.querySelector('.cs-hud [data-action="sound"]')?.textContent || '').trim(),
  }));
  check('5: the HUD button turns sound off again', soundOff.sound === false && soundOff.label === 'Muted', `${soundOff.sound} · "${soundOff.label}"`);

  await page.evaluate(() => {
    window.__swarmSfxLog.length = 0;
  });
  await apply([{ id: 'sfx-muted-again', kind: 'text', selector: '#hero-lede', text: TEXT_20 }]);
  await waitForTask(page, 'sfx-muted-again');
  await waitForSettled(page);
  await page.waitForTimeout(250);
  const afterOff = await page.evaluate(() => window.__swarmSfxLog);
  check('5: no key tick is logged while muted', logEntries(afterOff, 'key').length === 0, `${logEntries(afterOff, 'key').length} key entries`);

  /* ------------------------------------------------------------------ */
  /* 6c · browser health: no page errors, no autoplay warnings            */
  /* ------------------------------------------------------------------ */
  const realPageErrors = pageErrors.filter((message) => !message.includes('favicon'));
  const realConsoleErrors = consoleErrors.filter((message) => !message.includes('favicon') && !message.includes('404'));
  const autoplayWarnings = consoleWarnings.filter((message) => /audio|autoplay|user gesture/i.test(message));
  check('6: no page errors', realPageErrors.length === 0, realPageErrors.join(' | '));
  check('6: no console errors', realConsoleErrors.length === 0, realConsoleErrors.join(' | '));
  check('6: no autoplay warning', autoplayWarnings.length === 0, autoplayWarnings.join(' | '));
} finally {
  await browser.close();
}

console.log('');
if (failures.length) {
  console.error(`SFX E2E FAILED · ${failures.length} check(s): ${failures.join(', ')}`);
  process.exit(1);
}
console.log('SFX E2E PASSED · all acceptance checks');
