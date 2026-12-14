#!/usr/bin/env node
/**
 * cursor-swarm-agent — one binary for every entry point.
 *
 *   cursor-swarm serve            start the local service + playground
 *   cursor-swarm text --selector "#hero-title" --text "..."
 *   cursor-swarm style|card|delete|move|reorder|file|demo|health
 *   cursor-swarm mcp              stdio MCP server (Claude Code, Cursor, TRAE, Codex…)
 *   cursor-swarm init             write MCP configs for the clients it finds
 *   cursor-swarm doctor           is the service up, is the page attached?
 *
 * Zero dependencies on purpose: this file runs on bare `node` after installing the
 * release tarball (`npm i -g ./cursor-swarm-agent-<version>.tgz`), or straight from a checkout. Everything it sends goes through the same
 * payload builders as the MCP server (`cli/ops.mjs`), so CLI and MCP produce
 * byte-identical batches.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  DEFAULT_SERVER,
  DEFAULT_PORT as OPS_DEFAULT_PORT,
  bridgePayload,
  cardPayload,
  deletePayload,
  demoCardCopyPayload,
  demoDelay,
  demoPayload,
  demoWavePayload,
  filePayload,
  getHealth,
  movePayload,
  postApply,
  postViteOps,
  reorderPayload,
  stylePayload,
  textPayload,
} from '../cli/ops.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SERVER_ENTRY = path.resolve(ROOT, 'dist/server.mjs');
const MCP_ENTRY = path.resolve(ROOT, 'mcp/server.mjs');

const PKG_NAME = 'cursor-swarm-agent';
// One source of truth: `serve` binds the same port the CLI and MCP default to,
// otherwise `cursor-swarm serve` followed by `cursor-swarm text …` talks to a
// port nothing is listening on.
const DEFAULT_PORT = Number(process.env.CURSOR_SWARM_PORT || OPS_DEFAULT_PORT);
const DEFAULT_HOST = process.env.CURSOR_SWARM_HOST || '127.0.0.1';

/* ------------------------------------------------------------------ */
/* argv                                                               */
/* ------------------------------------------------------------------ */

const argv = process.argv.slice(2);
const command = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'help';
const rest = argv[0] && !argv[0].startsWith('-') ? argv.slice(1) : argv;

/** `--port 4588` and `--port=4588` are the same thing. */
/** `--args '[1,"a"]'` (JSON) or `--args 1,a` (comma separated). */
function parseArgsValue(raw) {
  const text = String(raw).trim();
  if (!text) return [];
  if (text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text);
      return Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      throw new Error(`--args is not valid JSON: ${text}`);
    }
  }
  return text.split(',').map((part) => {
    const trimmed = part.trim();
    const n = Number(trimmed);
    return trimmed !== '' && Number.isFinite(n) ? n : trimmed;
  });
}

function flags(list = rest) {
  const out = {};
  for (let i = 0; i < list.length; i += 1) {
    const token = list[i];
    if (!token.startsWith('--')) continue;
    const eq = token.indexOf('=');
    if (eq > -1) {
      out[token.slice(2, eq)] = token.slice(eq + 1);
      continue;
    }
    const next = list[i + 1];
    if (next === undefined || next.startsWith('--')) {
      out[token.slice(2)] = true;
    } else {
      out[token.slice(2)] = next;
      i += 1;
    }
  }
  return out;
}

const HELP = `
cursor-swarm-agent · 让 agent 在真实页面上"亲手"改 DOM

用法
  cursor-swarm <command> [options]

命令
  serve          起本地服务与 playground 页面（默认 http://127.0.0.1:4587/）
  mcp            stdio MCP server，给 Claude Code / Cursor / TRAE / Codex 用
  init           给本机已有的客户端写 MCP 配置（幂等，不动已有条目）
  doctor         自检：服务在不在、页面连没连、overlay 能不能取到
  health         只打印 /health
  text           逐字改写   --selector "#hero-title" --text "新标题"
  style          改样式     --selector "#swatch" --prop background --value "#f472b6"
  card           插卡片     --parent "#grid" --title "标题" --body "正文" [--index 0]
  delete         删节点     --selector "[data-sw-id=a]" --parent "#grid"
  move           跨父移     --selector "…" --from-parent "#grid" --to-parent "#panel"
  reorder        重排       --parent "#grid" --order "a,b,c"
  bridge         驱动非 DOM 运行时  --target orbit --prop azimuth --to 1.2 [--selector '#scene']
                 [--from 0] [--duration 900] [--action tween|set|call] [--args '[1,2]']
  file           源码 diff  --file index.html --before-file old.html --after-file new.html
  demo           投一组演示操作  [--loop] [--waves n] [--gap ms] [--lang en] [--bridge]
                 每一波都覆盖页面的全部层；--bridge 把 3D / canvas 层也一起驱动
                 --loop 会一直续波，直到 Ctrl+C

通用
  --server <url> 服务地址，默认 $SWARM_SERVER 或 ${DEFAULT_SERVER}
  --port <n>     仅 serve：端口（默认 ${DEFAULT_PORT}）
  --host <h>     仅 serve：监听地址（默认 ${DEFAULT_HOST}）
  --npx          仅 init：写 npx -y ${PKG_NAME} mcp（推荐给别人的可移植配置）
  --global       仅 init：写全局命令 cursor-swarm-mcp（需先 npm i -g）
`;

/* ------------------------------------------------------------------ */
/* serve                                                              */
/* ------------------------------------------------------------------ */

async function serve() {
  const f = flags();
  const port = String(f.port || process.env.SWARM_PORT || process.env.CURSOR_SWARM_PORT || DEFAULT_PORT);
  const host = String(f.host || process.env.SWARM_HOST || process.env.CURSOR_SWARM_HOST || DEFAULT_HOST);

  if (!existsSync(SERVER_ENTRY)) {
    fail(`找不到 ${SERVER_ENTRY}。仓库里请先跑 "npm run build:pkg"，用 npm 安装的包已自带该文件。`);
  }

  const child = spawn(process.execPath, [SERVER_ENTRY], {
    env: { ...process.env, SWARM_PORT: port, SWARM_HOST: host },
    stdio: 'inherit',
  });

  const url = `http://${host}:${port}`;
  // The child prints its own banner; this line is the one to copy.
  setTimeout(() => {
    console.log(`\n  打开 ${url}/ 看光标层 · 让 agent 投递到 ${url}\n`);
  }, 400).unref();

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      child.kill(signal);
    });
  }
  child.on('exit', (code) => process.exit(code ?? 0));
}

/* ------------------------------------------------------------------ */
/* mcp                                                                */
/* ------------------------------------------------------------------ */

async function mcp() {
  const f = flags();
  // One default for the whole binary: whatever `serve` listens on. Without this
  // an MCP client started by hand would talk to the repo's dev port instead.
  if (f.server) process.env.SWARM_SERVER = String(f.server);
  else if (!process.env.SWARM_SERVER) process.env.SWARM_SERVER = defaultBaseUrl();
  if (!existsSync(MCP_ENTRY)) fail(`找不到 ${MCP_ENTRY}`);
  // mcp/server.mjs starts its stdio loop on import; stdout stays protocol-only.
  await import(pathToFileURL(MCP_ENTRY).href);
}

function defaultBaseUrl() {
  return `http://${DEFAULT_HOST}:${DEFAULT_PORT}`;
}

/* ------------------------------------------------------------------ */
/* init / doctor                                                      */
/* ------------------------------------------------------------------ */

function localCommand() {
  // Absolute paths: right machine, right now. Use --global for a shareable config.
  return { command: process.execPath, args: [path.resolve(HERE, 'cursor-swarm.mjs'), 'mcp'] };
}

function portableCommand() {
  // 已全局安装：命令在 PATH 里，不需要绝对路径。
  return { command: 'cursor-swarm-mcp', args: [] };
}

function npxCommand() {
  // 没全局安装也能用：npx 会临时拉包，配置里不出现任何本机路径。
  return { command: 'npx', args: ['-y', PKG_NAME, 'mcp'] };
}

async function readJsonFile(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw new Error(`${file} 不是合法 JSON：${error.message}`);
  }
}

async function writeJsonFile(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

/** Merge one server entry without touching anything else in the file. */
function upsert(container, key, entry) {
  const existing = container[key];
  if (existing && JSON.stringify(existing) === JSON.stringify(entry)) return 'unchanged';
  if (existing) {
    container[key] = entry;
    return 'updated';
  }
  container[key] = entry;
  return 'added';
}

async function init() {
  const f = flags();
  const url = String(f.server || process.env.SWARM_SERVER || `http://127.0.0.1:${f.port || DEFAULT_PORT}`);
  const base = f.npx ? npxCommand() : f.global ? portableCommand() : localCommand();
  const entry = { type: 'stdio', ...base, env: { SWARM_SERVER: url } };
  // Some clients choke on an empty args array; drop it when the command needs none.
  if (Array.isArray(entry.args) && entry.args.length === 0) delete entry.args;
  const cwd = process.cwd();

  const targets = [
    { label: 'Claude Code', file: path.join(cwd, '.mcp.json'), key: 'mcpServers' },
    { label: 'Cursor', file: path.join(cwd, '.cursor', 'mcp.json'), key: 'mcpServers' },
    { label: 'TRAE', file: path.join(cwd, '.trae', 'mcp.json'), key: 'mcpServers' },
    // VS Code's own schema keys servers under `servers`, not `mcpServers`.
    { label: 'VS Code', file: path.join(cwd, '.vscode', 'mcp.json'), key: 'servers' },
  ];

  const commandLine = [base.command, ...base.args].join(' ').trim();
  console.log(`\n为 ${url} 写入 MCP 配置（启动命令：${commandLine}）\n`);

  for (const target of targets) {
    const existing = (await readJsonFile(target.file)) ?? {};
    const container =
      existing[target.key] && typeof existing[target.key] === 'object' ? existing[target.key] : {};
    const status = upsert(container, 'cursor-swarm', entry);
    existing[target.key] = container;
    await writeJsonFile(target.file, existing);
    console.log(`  ${status.padEnd(9)} ${target.label.padEnd(12)} ${path.relative(cwd, target.file)}`);
  }

  const escape = (value) => value.replace(/\\/g, '\\\\');

  // Codex reads a global TOML file; printing the block beats editing it blind.
  console.log(`
  Codex CLI 需要手动加一段（~/.codex/config.toml）：

    [mcp_servers.cursor-swarm]
    command = "${escape(base.command)}"${base.args.length ? `\n    args = [${base.args.map((arg) => `"${escape(arg)}"`).join(', ')}]` : ''}
    env = { SWARM_SERVER = "${url}" }

  没有 MCP 的 agent（自研 TUI、纯脚本）用 CLI，把这段放进 AGENTS.md：

    ## cursor-swarm
    需要让用户在浏览器里"看见"改动过程时，用 CLI 投递，而不是直接改文件：
      cursor-swarm text --selector "#hero-title" --text "新标题"
    先跑 cursor-swarm doctor 确认服务和页面都在；broadcast:false 表示页面没连上。
    （没装全局命令就在仓库根目录把 cursor-swarm 换成 node bin/cursor-swarm.mjs）
`);
}

async function doctor() {
  const f = flags();
  const server = String(f.server || process.env.SWARM_SERVER || `http://127.0.0.1:${f.port || DEFAULT_PORT}`);
  const problems = [];

  let health;
  try {
    health = await getHealth(server);
    console.log(`  service   ok · ${server} · port ${health.port}`);
  } catch (error) {
    console.error(`  service   DOWN · ${server} · ${error.message}`);
    console.error(`\n  先起服务：cursor-swarm serve（源码目录里用 node bin/cursor-swarm.mjs serve）\n`);
    process.exit(1);
  }

  const clients = Number(health.clients || 0);
  console.log(`  page      ${clients > 0 ? `ok · ${clients} 个页面已连接` : '未连接'}`);
  if (!clients) problems.push(`打开 ${server}/ 让页面连上服务，否则所有 op 都只是 broadcast:false`);

  for (const asset of ['/', '/overlay.js']) {
    try {
      const response = await fetch(`${server}${asset}`, { signal: AbortSignal.timeout(4000) });
      console.log(`  ${asset.padEnd(9)} ${response.status} · ${response.headers.get('content-type') || '?'}`);
      if (!response.ok) problems.push(`${asset} 返回 ${response.status}`);
    } catch (error) {
      console.log(`  ${asset.padEnd(9)} ERR · ${error.message}`);
      problems.push(`${asset} 取不到`);
    }
  }

  const recent = Array.isArray(health.recentBatches) ? health.recentBatches.slice(0, 3) : [];
  console.log(`  batches   ${recent.length ? recent.map((batch) => batch.batchId).join(', ') : '（还没有）'}`);

  if (problems.length) {
    console.log('\n  待处理：');
    for (const problem of problems) console.log(`   · ${problem}`);
    process.exitCode = 1;
    return;
  }
  console.log('\n  一切就绪：让 agent 投一条 text 试试。\n');
}

/* ------------------------------------------------------------------ */
/* ops                                                                */
/* ------------------------------------------------------------------ */

async function runOps() {
  const f = flags();
  // Same default as `serve`/`mcp` unless the caller overrides it.
  const server = f.server
    ? String(f.server)
    : process.env.SWARM_SERVER
      ? undefined
      : defaultBaseUrl();
  const page = f.page ? String(f.page) : '';

  const deliver = (payload) =>
    page ? postViteOps(server, { ...payload, page }) : postApply(server, payload);

  switch (command) {
    case 'health':
      return getHealth(server);
    case 'text':
      return deliver(
        textPayload({
          selector: String(f.selector || ''),
          text: f.text === undefined ? undefined : String(f.text),
          before: f['before-text'] === undefined ? undefined : String(f['before-text']),
          mode: f.mode ? String(f.mode) : undefined,
        }),
      );
    case 'style':
      return deliver(
        stylePayload({
          selector: String(f.selector || ''),
          prop: String(f.prop || ''),
          value: f.value === undefined ? undefined : String(f.value),
        }),
      );
    case 'bridge':
      return deliver(
        bridgePayload({
          selector: f.selector === undefined ? undefined : String(f.selector),
          target: String(f.target || ''),
          prop: String(f.prop || ''),
          from: f.from,
          to: f.to,
          duration: f.duration,
          action: f.action === undefined ? undefined : String(f.action),
          args: f.args === undefined ? undefined : parseArgsValue(f.args),
        }),
      );
    case 'card':
      return deliver(
        cardPayload({
          parent: String(f.parent || ''),
          title: f.title === undefined ? undefined : String(f.title),
          body: f.body === undefined ? undefined : String(f.body),
          id: f.id === undefined ? undefined : String(f.id),
          accent: f.accent === undefined ? undefined : String(f.accent),
          index: f.index === undefined ? undefined : Number(f.index),
          lang: f.lang === 'en' ? 'en' : 'zh',
        }),
      );
    case 'delete':
      return deliver(deletePayload({ selector: String(f.selector || ''), parent: String(f.parent || '') }));
    case 'move':
      return deliver(
        movePayload({
          selector: String(f.selector || ''),
          fromParent: String(f['from-parent'] || ''),
          toParent: String(f['to-parent'] || ''),
          toIndex: f['to-index'] === undefined ? undefined : Number(f['to-index']),
        }),
      );
    case 'reorder':
      return deliver(reorderPayload({ parent: String(f.parent || ''), order: String(f.order || '') }));
    case 'file': {
      const payload = await filePayload({
        file: String(f.file || ''),
        beforeFile: f['before-file'] ? String(f['before-file']) : undefined,
        afterFile: f['after-file'] ? String(f['after-file']) : undefined,
        source: 'cli-file',
      });
      return postApply(server, payload);
    }
    case 'demo':
      return runDemo(server, f);
    default:
      return fail(`未知命令：${command}\n${HELP}`);
  }
}

/* ------------------------------------------------------------------ */

function fail(message) {
  console.error(`\n${message}\n`);
  process.exit(1);
}

async function main() {
  switch (command) {
    case 'help':
    case '--help':
    case '-h':
      console.log(HELP);
      return;
    case 'serve':
      return serve();
    case 'mcp':
      return mcp();
    case 'init':
      return init();
    case 'doctor':
      return doctor();
    case 'text':
    case 'style':
    case 'card':
    case 'delete':
    case 'move':
    case 'reorder':
    case 'file':
    case 'bridge':
    case 'demo':
    case 'health': {
      const result = await runOps();
      if (result === undefined) return;
      console.log(JSON.stringify(result, null, 2));
      if (result && result.broadcast === false) {
        console.log('\n  broadcast:false —— 没有页面连在服务上，先打开 playground 再投一次。');
        process.exitCode = 1;
      }
      return;
    }
    default:
      return fail(`未知命令：${command}\n${HELP}`);
  }
}

/* ------------------------------------------------------------------ */

/**
 * The demo loop. One wave touches every layer of the playground, then the next
 * wave starts as the queue drains — a single wave is finished in ~3s, after
 * which the pool can only drift, which is exactly the "some cursors are idle"
 * look this command exists to avoid.
 */
async function runDemo(server, f) {
  const lang = f.lang === 'en' ? 'en' : 'zh';
  const waves = Number(f.waves) > 0 ? Number(f.waves) : f.loop ? 0 : 1;
  const gap = Number(f.gap) >= 0 ? Number(f.gap) : 400;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let stop = false;
  const onSignal = () => {
    stop = true;
  };
  process.on('SIGINT', onSignal);
  try {
    for (let i = 0; waves === 0 || i < waves; i++) {
      if (stop) break;
      const payload =
        i === 0 ? demoPayload(lang) : demoWavePayload(lang, i, { bridge: f.bridge === true || f.bridge === 'true' });
      const result = await postApply(server, payload);
      // Wave 0 only inserts an empty card shell; its copy arrives as a second
      // batch so two cursors type it in, instead of the text popping out of the
      // create HTML with no cursor on it.
      if (i === 0) {
        await sleep(420);
        const cardCopy = demoCardCopyPayload(lang);
        const cardResult = await postApply(server, cardCopy);
        if (cardResult && cardResult.broadcast === false) {
          console.log('\n  broadcast:false —— 建卡之后的文字没有投出去，先确认页面还连着服务。');
          process.exitCode = 1;
          return;
        }
      }
      const chars = payload.ops
        .filter((op) => op.kind === 'text')
        .reduce((sum, n) => sum + String(n.text ?? '').length, 0);
      console.log(
        `  wave ${i + 1}${waves ? `/${waves}` : ''} · ${payload.ops.length} ops · ${chars} 字 · batch ${result?.batchId ?? '?'}`,
      );
      if (result && result.broadcast === false) {
        console.log('\n  broadcast:false —— 没有页面连在服务上，先打开 playground 再投一次。');
        process.exitCode = 1;
        return;
      }
      if (waves !== 0 && i + 1 >= waves) break;
      // 在上一波还没打完时就把下一波塞进队列，队列就不会空，光标也不会退回漂移。
      await sleep(demoDelay(payload, gap));
    }
  } finally {
    process.off('SIGINT', onSignal);
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`\n  ${message}\n`);
  if (/fetch failed|ECONNREFUSED|timed out/i.test(message)) {
    console.error(`  连不上本地服务。先起一个：cursor-swarm serve（源码目录里用 node bin/cursor-swarm.mjs serve）\n`);
  }
  process.exit(1);
});

