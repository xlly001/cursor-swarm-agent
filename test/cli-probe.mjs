import { spawn } from 'node:child_process';
import { chromium } from 'playwright-core';

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

function run(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'cli/swarm.ts', ...args], {
      shell: false,
      cwd: process.cwd(),
      // The CLI now defaults to 4587 (the `serve` port). This probe drives the
      // dev server, which owns 4571/5173, so the target has to be explicit.
      env: { ...process.env, SWARM_SERVER: process.env.SWARM_SERVER || 'http://127.0.0.1:4571' },
    });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk.toString()));
    child.stderr.on('data', (chunk) => (output += chunk.toString()));
    child.on('exit', (code) => {
      if (code === 0) resolve(output.trim());
      else reject(new Error(`exit ${code}: ${output}`));
    });
  });
}

const browser = await chromium.launch({ executablePath: EDGE, headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
await page.goto('http://127.0.0.1:5173/?lang=zh', { waitUntil: 'networkidle' });
await page.waitForFunction(() => window.__cursorSwarm?.getState().connected);

console.log('HEALTH\n' + (await run(['health'])));

console.log('DEMO\n' + (await run(['demo'])));
await page.waitForFunction(
  () =>
    document.querySelector('#hero-title')?.textContent === '这一页的每一层，都在被同时改写' &&
    document.querySelector('#hero-lede')?.textContent ===
      '不是录屏，也不是回放。每个字都由浏览器里的虚拟光标敲进去——八层，八只光标，一起动。' &&
    Boolean(document.querySelector('[data-sw-id="card-agent-demo"]')),
  null,
  { timeout: 30_000 },
);
await page.waitForFunction(
  () => getComputedStyle(document.querySelector('#swatch')).backgroundColor === 'rgb(244, 114, 182)',
  null,
  { timeout: 15_000 },
);
console.log('demo visible OK');

console.log(
  'TEXT\n' +
    (await run(['text', '--selector', '#panel-copy', '--text', 'CLI 单条文案写入成功'])),
);
for (let i = 0; i < 20; i++) {
  await page.waitForTimeout(1000);
  const state = await page.evaluate(() => ({
    text: document.querySelector('#panel-copy')?.textContent,
    mirror: document.querySelector('[data-sw-mirror]')?.textContent,
    cursors: window.__cursorSwarm.getState().cursors,
    queue: window.__cursorSwarm.getState().queue.slice(-6).map((task) => ({
      kind: task.kind,
      selector: task.selector,
      status: task.status,
      cursor: task.cursorId,
    })),
  }));
  console.log('WAIT', i, JSON.stringify(state));
  if (state.text === 'CLI 单条文案写入成功') break;
}
if ((await page.textContent('#panel-copy')) !== 'CLI 单条文案写入成功') {
  throw new Error('CLI text did not finish');
}

console.log(
  'CARD\n' +
    (await run([
      'card',
      '--parent',
      '#grid',
      '--title',
      'CLI 插入的卡片',
      '--body',
      '从命令行发起，经过 HTTP 与 WebSocket 到达浏览器。',
      '--index',
      '0',
      '--id',
      'card-agent-cli',
    ])),
);
await page.waitForFunction(
  () => Boolean(document.querySelector('[data-sw-id="card-agent-cli"]')),
  null,
  { timeout: 15_000 },
);

console.log(
  'STYLE\n' +
    (await run(['style', '--selector', '#swatch', '--prop', 'background', '--value', '#86efac'])),
);
await page.waitForFunction(
  () => getComputedStyle(document.querySelector('#swatch')).backgroundColor === 'rgb(134, 239, 172)',
  null,
  { timeout: 15_000 },
);

console.log('FINAL STATE', await page.evaluate(() => window.__cursorSwarm.getState().queue.map((task) => ({ kind: task.kind, status: task.status }))));
await page.screenshot({ path: 'test/artifacts/06-cli-demo.png' });
await browser.close();
console.log('CLI PROBE PASSED');
