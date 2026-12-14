#!/usr/bin/env node
/**
 * MCP gateway probe — spawns the real stdio server and talks JSON-RPC to it.
 *
 *   node scripts/with-lock.mjs test -- node test/mcp-probe.mjs
 *
 * It starts (or reuses) the local service on :4587, then verifies:
 *   1. `initialize` returns a serverInfo and a protocol version;
 *   2. `tools/list` returns exactly 9 tools with the documented names, each
 *      carrying all four MCP annotations as explicit booleans;
 *   3. `swarm_health` reports ok:true;
 *   4. `swarm_text` returns a real batchId, and that batch is visible in
 *      /health · recentBatches (so the op went through POST /apply);
 *   5. the child exits 0 when stdin closes.
 *
 * Ports: 4587 only. Never 4571/5173/5174/5175 — other agents share that.
 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const PORT = Number(process.env.MCP_PROBE_PORT || 4587);
const SERVER = `http://127.0.0.1:${PORT}`;
const tsxCli = path.resolve('node_modules/tsx/dist/cli.mjs');

const EXPECTED_TOOLS = [
  'swarm_text',
  'swarm_style',
  'swarm_create',
  'swarm_delete',
  'swarm_move',
  'swarm_reorder',
  'swarm_file',
  'swarm_bridge',
  'swarm_health',
];

/**
 * The annotation contract. Hosts read these before calling, so every tool must
 * carry all four hints as explicit booleans — a missing hint means the host
 * cannot warn the user. Values mirror `mcp/server.mjs`; a mismatch here fails
 * the probe on purpose.
 */
const HINTS = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'];
const EXPECTED_ANNOTATIONS = {
  swarm_text: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  swarm_style: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  swarm_create: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  swarm_delete: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  swarm_move: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  swarm_reorder: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  swarm_file: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  swarm_bridge: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  swarm_health: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

const serviceLog = [];
const mcpLog = [];
const children = [];
let serviceOwned = false;

function track(child, log) {
  children.push(child);
  child.stdout?.on('data', (chunk) => log.push(chunk.toString()));
  child.stderr?.on('data', (chunk) => log.push(chunk.toString()));
  return child;
}

async function health(timeoutMs = 1500) {
  try {
    const response = await fetch(`${SERVER}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

async function waitForHealth(deadlineMs) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    const data = await health();
    if (data && data.ok) return data;
    await delay(200);
  }
  return null;
}

async function ensureService() {
  const existing = await health();
  if (existing && existing.ok) {
    console.log(`SERVICE reuse ${SERVER} (already healthy, port ${existing.port})`);
    return;
  }
  const child = track(
    spawn(process.execPath, [tsxCli, 'server/index.ts'], {
      cwd: process.cwd(),
      env: { ...process.env, SWARM_PORT: String(PORT), SWARM_HOST: '127.0.0.1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
    serviceLog,
  );
  serviceOwned = true;
  child.on('exit', (code) => {
    if (code !== 0 && code !== null) console.error(`[mcp-probe] service exited with ${code}`);
  });
  const data = await waitForHealth(20_000);
  if (!data) throw new Error(`service did not become healthy on ${SERVER}\n${serviceLog.join('')}`);
  console.log(`SERVICE started ${SERVER} (port ${data.port})`);
}

/** Minimal line-delimited JSON-RPC client over the child's stdio. */
function makeClient(child) {
  const pending = new Map();
  let seq = 0;
  const rest = [];
  child.stdout.on('data', (chunk) => {
    rest.push(chunk.toString());
    const text = rest.join('');
    const lines = text.split('\n');
    rest.length = 0;
    const tail = lines.pop() ?? '';
    if (tail) rest.push(tail);
    for (const line of lines) {
      const raw = line.trim();
      if (!raw) continue;
      let frame;
      try {
        frame = JSON.parse(raw);
      } catch {
        console.error(`[mcp-probe] non-JSON on stdout: ${raw}`);
        continue;
      }
      const waiter = pending.get(frame.id);
      if (!waiter) continue;
      pending.delete(frame.id);
      if (frame.error) waiter.reject(new Error(`${frame.error.code}: ${frame.error.message}`));
      else waiter.resolve(frame.result);
    }
  });

  function send(frame) {
    child.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  function request(method, params, timeoutMs = 15_000) {
    const id = (seq += 1);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      send({ jsonrpc: '2.0', id, method, params });
    });
  }

  function notify(method, params) {
    send({ jsonrpc: '2.0', method, params });
  }

  return { request, notify };
}

/** Parse the JSON payload a tool returned inside `content[0].text`. */
function toolPayload(result) {
  if (!result || !Array.isArray(result.content) || !result.content.length) {
    throw new Error(`tool result has no content: ${JSON.stringify(result)}`);
  }
  const text = result.content[0].text;
  if (result.isError) throw new Error(`tool reported an error: ${text}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`tool content is not JSON: ${text}`);
  }
}

function check(label, condition, detail) {
  if (condition) {
    console.log(`PASS ${label}`);
    return;
  }
  throw new Error(`FAIL ${label}${detail === undefined ? '' : ` · ${JSON.stringify(detail)}`}`);
}

async function main() {
  await ensureService();

  const mcp = track(
    spawn(process.execPath, ['mcp/server.mjs'], {
      cwd: process.cwd(),
      env: { ...process.env, SWARM_SERVER: SERVER },
      stdio: ['pipe', 'pipe', 'pipe'],
    }),
    mcpLog,
  );
  const client = makeClient(mcp);
  let exited = null;
  mcp.on('exit', (code, signal) => {
    exited = { code, signal };
  });

  const init = await client.request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'mcp-probe', version: '0.0.0' },
  });
  check('initialize · serverInfo.name', init?.serverInfo?.name === 'cursor-swarm', init?.serverInfo);
  check('initialize · protocolVersion', typeof init?.protocolVersion === 'string', init?.protocolVersion);
  check('initialize · tools capability', Boolean(init?.capabilities?.tools), init?.capabilities);
  client.notify('notifications/initialized');

  const list = await client.request('tools/list', {});
  const names = (list?.tools || []).map((tool) => tool.name);
  check('tools/list · exactly 9 tools', names.length === 9, names.length);
  check(
    'tools/list · documented names',
    EXPECTED_TOOLS.every((name) => names.includes(name)),
    names,
  );
  for (const tool of list?.tools || []) {
    if (!tool.inputSchema || tool.inputSchema.type !== 'object') {
      throw new Error(`FAIL tools/list · ${tool.name} has no object inputSchema`);
    }
  }
  console.log(`PASS tools/list · schemas present`);

  // Every tool carries all four hints as explicit booleans (no `undefined`,
  // no "true" strings) — that is what the directory review checks.
  for (const tool of list?.tools || []) {
    const annotations = tool.annotations;
    if (!annotations || typeof annotations !== 'object' || Array.isArray(annotations)) {
      throw new Error(`FAIL tools/list · ${tool.name} has no annotations block`);
    }
    for (const hint of HINTS) {
      if (typeof annotations[hint] !== 'boolean') {
        throw new Error(
          `FAIL tools/list · ${tool.name}.annotations.${hint} is ${JSON.stringify(annotations[hint])}, expected a boolean`,
        );
      }
    }
    const expected = EXPECTED_ANNOTATIONS[tool.name];
    if (!expected) throw new Error(`FAIL tools/list · no expected annotations for ${tool.name}`);
    for (const hint of HINTS) {
      if (annotations[hint] !== expected[hint]) {
        throw new Error(
          `FAIL tools/list · ${tool.name}.${hint} is ${annotations[hint]}, documented ${expected[hint]}`,
        );
      }
    }
  }
  check('tools/list · 4 boolean hints on all 9 tools', (list?.tools || []).length === 9, (list?.tools || []).length);
  check('tools/list · hints match documented behaviour', Object.keys(EXPECTED_ANNOTATIONS).length === 9, Object.keys(EXPECTED_ANNOTATIONS).length);

  // Docs drift guard: the "九个工具" paragraph in docs/install.md must name
  // exactly the tools `mcp/server.mjs` defines. Both sides are parsed from
  // source, so renaming a tool in one place only fails here instead of in a
  // directory review. Deliberately strict: no subset matching.
  const serverSource = readFileSync('mcp/server.mjs', 'utf8');
  const codeNames = [...serverSource.matchAll(/^\s*name: '([^']+)'/gm)].map((m) => m[1]).sort();
  const docSource = readFileSync('docs/install.md', 'utf8');
  const marker = '九个工具：';
  const markerAt = docSource.indexOf(marker);
  if (markerAt < 0) throw new Error(`FAIL docs · docs/install.md has no “${marker}” paragraph`);
  const paragraph = docSource.slice(markerAt, docSource.indexOf('\n\n', markerAt));
  const docNames = [...new Set([...paragraph.matchAll(/`(swarm_[a-z_]+)`/g)].map((m) => m[1]))].sort();
  check(
    'docs/install.md · 九个工具 names match mcp/server.mjs',
    codeNames.length === 9 && docNames.join(',') === codeNames.join(','),
    { code: codeNames, docs: docNames },
  );

  const healthResult = toolPayload(await client.request('tools/call', { name: 'swarm_health', arguments: {} }));
  check('swarm_health · ok:true', healthResult?.ok === true, healthResult?.ok);
  check('swarm_health · port', healthResult?.port === PORT, healthResult?.port);

  const textResult = toolPayload(
    await client.request('tools/call', {
      name: 'swarm_text',
      arguments: { selector: '#hero-title', text: 'MCP 探针写入成功' },
    }),
  );
  check('swarm_text · batchId', typeof textResult?.batchId === 'string' && textResult.batchId.length > 0, textResult);
  check('swarm_text · ops:1', textResult?.ops === 1, textResult?.ops);

  const after = await health();
  const landed = (after?.recentBatches || []).some((batch) => batch.batchId === textResult.batchId);
  check('swarm_text · batch visible in /health recentBatches', landed, after?.recentBatches?.[0]);

  // Closing stdin must end the session cleanly (exit code 0).
  mcp.stdin.end();
  const deadline = Date.now() + 8000;
  while (!exited && Date.now() < deadline) await delay(50);
  check('stdio · child exits 0 after stdin closes', exited?.code === 0, exited);
  console.log('STDIO exit ok');

  console.log('MCP PROBE PASSED');
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.stack || error.message : String(error));
  if (serviceLog.length) console.error(`--- service log ---\n${serviceLog.join('')}`);
  if (mcpLog.length) console.error(`--- mcp log ---\n${mcpLog.join('')}`);
  process.exitCode = 1;
} finally {
  for (const child of children) {
    if (!child.killed && child.exitCode === null) {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
  }
  if (serviceOwned) await delay(50);
  // Give stdout a chance to flush before an explicit exit.
  await delay(20);
  process.exit(process.exitCode ?? 0);
}
