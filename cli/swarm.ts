#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import {
  bridgePayload,
  cardPayload,
  deletePayload,
  demoDelay,
  demoPayload,
  demoWavePayload,
  filePayload,
  getHealth,
  movePayload,
  postApply,
  reorderPayload,
  resolveServer,
  stylePayload,
  textPayload,
} from './ops.mjs';

const SERVER = resolveServer();

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    selector: { type: 'string', short: 's' },
    text: { type: 'string', short: 't' },
    parent: { type: 'string', short: 'p' },
    'from-parent': { type: 'string' },
    'to-parent': { type: 'string' },
    'to-index': { type: 'string' },
    child: { type: 'string', multiple: true },
    order: { type: 'string' },
    title: { type: 'string' },
    body: { type: 'string' },
    id: { type: 'string' },
    accent: { type: 'string' },
    index: { type: 'string' },
    prop: { type: 'string' },
    value: { type: 'string', short: 'v' },
    target: { type: 'string' },
    from: { type: 'string' },
    to: { type: 'string' },
    duration: { type: 'string' },
    action: { type: 'string' },
    args: { type: 'string' },
    json: { type: 'string' },
    file: { type: 'string' },
    before: { type: 'string' },
    after: { type: 'string' },
    'before-file': { type: 'string' },
    'after-file': { type: 'string' },
    lang: { type: 'string' },
    loop: { type: 'boolean' },
    waves: { type: 'string' },
    gap: { type: 'string' },
    bridge: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
});

const command = positionals[0] || '';
const lang = values.lang === 'en' ? 'en' : 'zh';

if (!command || command === 'help' || values.help) {
  printUsage();
  process.exit(0);
}

try {
  if (command === 'text') await cmdText();
  else if (command === 'card') await cmdCard();
  else if (command === 'style') await cmdStyle();
  else if (command === 'delete') await cmdDelete();
  else if (command === 'move') await cmdMove();
  else if (command === 'reorder') await cmdReorder();
  else if (command === 'bridge') await cmdBridge();
  else if (command === 'demo') await cmdDemo();
  else if (command === 'file') await cmdFile();
  else if (command === 'apply') await cmdApply();
  else if (command === 'health') await cmdHealth();
  else if (command === 'serve') await cmdServe();
  else {
    printUsage();
    process.exitCode = 2;
  }
} catch (error) {
  console.error(`\n[cursor-swarm] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}

async function cmdText(): Promise<void> {
  await send(textPayload({ selector: values.selector, text: values.text, before: values.before }));
}

async function cmdCard(): Promise<void> {
  await send(
    cardPayload({
      parent: values.parent,
      title: values.title,
      body: values.body,
      id: values.id,
      accent: values.accent,
      index: values.index,
      lang,
    }),
  );
}

async function cmdStyle(): Promise<void> {
  await send(stylePayload({ selector: values.selector, prop: values.prop, value: values.value }));
}

async function cmdDelete(): Promise<void> {
  await send(deletePayload({ selector: values.selector, parent: values.parent }));
}

async function cmdMove(): Promise<void> {
  await send(
    movePayload({
      selector: values.selector,
      fromParent: values['from-parent'],
      toParent: values['to-parent'] || values.parent,
      toIndex: values['to-index'],
    }),
  );
}

async function cmdReorder(): Promise<void> {
  const children = values.child || [];
  await send(
    reorderPayload({
      parent: values.parent,
      order: children.length ? children : values.order,
    }),
  );
}

async function cmdBridge(): Promise<void> {
  const args = values.args === undefined ? undefined : parseArgsValue(values.args);
  const action =
    values.action === 'set' || values.action === 'call' || values.action === 'tween'
      ? values.action
      : undefined;
  await send(
    bridgePayload({
      selector: values.selector,
      target: String(values.target ?? ''),
      prop: String(values.prop ?? ''),
      from: values.from,
      to: values.to,
      duration: values.duration,
      action,
      args,
    }),
  );
}

/** --args '[1,"a"]' (JSON) or --args 1,a (comma separated). */
function parseArgsValue(raw: string): unknown[] {
  const text = raw.trim();
  if (!text) return [];
  if (text.startsWith('[')) {
    const parsed = JSON.parse(text) as unknown;
    return Array.isArray(parsed) ? parsed : [parsed];
  }
  return text.split(',').map((part) => {
    const trimmed = part.trim();
    const n = Number(trimmed);
    return trimmed !== '' && Number.isFinite(n) ? n : trimmed;
  });
}

async function cmdDemo(): Promise<void> {
  const requested = Number(values.waves);
  const waves = requested > 0 ? requested : values.loop ? 0 : 1;
  const gap = Number(values.gap) >= 0 ? Number(values.gap) : 1200;
  let stop = false;
  const onSignal = (): void => {
    stop = true;
  };
  process.on('SIGINT', onSignal);
  try {
    for (let i = 0; waves === 0 || i < waves; i++) {
      if (stop) break;
      const payload = i === 0 ? demoPayload(lang) : demoWavePayload(lang, i, { bridge: values.bridge });
      await send(payload);
      if (waves !== 0 && i + 1 >= waves) break;
      // The next wave goes in before this one finishes typing, so the queue
      // never empties and no cursor drops back into its idle orbit.
      await new Promise((resolve) => setTimeout(resolve, demoDelay(payload, gap)));
    }
  } finally {
    process.off('SIGINT', onSignal);
  }
}

async function cmdFile(): Promise<void> {
  await send(
    await filePayload({
      file: values.file ?? '',
      before: values.before,
      after: values.after,
      beforeFile: values['before-file'],
      afterFile: values['after-file'],
      source: 'cli-file',
    }),
  );
}

async function cmdApply(): Promise<void> {
  let payload: unknown;
  if (values.file) {
    payload = JSON.parse(await readFile(values.file, 'utf8'));
  } else if (values.json) {
    payload = JSON.parse(values.json);
  } else {
    throw new Error('apply needs --json <json> or --file <json file>');
  }
  const body = Array.isArray(payload) ? { ops: payload } : payload;
  await send(body as Record<string, unknown>);
}

async function cmdHealth(): Promise<void> {
  const data = await getHealth(SERVER);
  console.log(JSON.stringify(data, null, 2));
}

/**
 * One command for a published install:
 *   - dist/server.mjs exists → start the bundled service, which also serves
 *     `static/playground.html` at `/` and `dist/overlay.js` at `/overlay.js`;
 *   - otherwise → fall back to the source-tree Vite demo runner.
 */
async function cmdServe(): Promise<void> {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const bundled = path.join(root, 'dist', 'server.mjs');
  const target = existsSync(bundled) ? bundled : path.join(root, 'scripts', 'serve.mjs');
  console.log(`[cursor-swarm] serving via ${path.relative(root, target)}`);
  const child = spawn(process.execPath, [target, ...positionals.slice(1)], {
    cwd: process.cwd(),
    stdio: 'inherit',
    env: process.env,
  });
  await new Promise<void>((resolve) => {
    child.on('error', (error) => {
      console.error(`[cursor-swarm] ${error.message}`);
      process.exitCode = 1;
      resolve();
    });
    child.on('exit', (code) => {
      process.exitCode = code ?? 0;
      resolve();
    });
  });
}

async function send(body: Record<string, unknown>): Promise<void> {
  const result = await postApply(SERVER, body);
  console.log(
    `OK ${result.batchId || ''} · ${result.ops ?? 0} op(s) · ` +
      (result.broadcast ? `${result.clients} browser(s)` : 'no browser attached'),
  );
  if (!result.broadcast) {
    console.log(`Open http://127.0.0.1:5173 first, then run this command again.`);
  }
}

function printUsage(): void {
  console.log(`
cursor-swarm CLI

  npm run swarm -- text  --selector "#hero-title" --text "新的文案"
  npm run swarm -- card  --parent "#grid" --title "标题" --body "说明" [--accent "#f472b6"]
  npm run swarm -- style --selector "#swatch" --prop background --value "#f472b6"
  npm run swarm -- delete --selector '[data-sw-id="card-text"]' --parent "#grid"
  npm run swarm -- move --selector '[data-sw-id="card-text"]' --from-parent "#grid" --to-parent "#panel" --to-index 0
  npm run swarm -- reorder --parent "#grid" --child '[data-sw-id="card-schedule"]' --child '[data-sw-id="card-structure"]' --child '[data-sw-id="card-text"]'
  npm run swarm -- bridge --target orbit --prop azimuth --to 1.2 [--selector '#scene']
                          [--from 0] [--duration 900] [--action tween|set|call] [--args '[1,2]']
  npm run swarm -- demo  [--lang en] [--loop] [--waves 6] [--gap 1200] [--bridge]
                         每一波都覆盖页面的全部层；--bridge 连 3D / canvas 层一起驱动；
                         --loop 一直续波（Ctrl+C 停）
  npm run swarm -- file  --file index.html --before-file old.html --after-file new.html
  npm run swarm -- apply --json '{"ops":[...]}'
  npm run swarm -- health
  npm run swarm -- serve        # 发布包：起服务 + 自带 playground（:4571）

Environment:
  SWARM_SERVER   default http://127.0.0.1:4571
`);
}
