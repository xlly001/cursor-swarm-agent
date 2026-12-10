#!/usr/bin/env node
/**
 * One command, both surfaces: the SWARM service and the demo page.
 *
 *   node scripts/serve.mjs            # service :4587, demo page :5187
 *   SWARM_PORT=4588 SWARM_DEMO_PORT=5188 node scripts/serve.mjs
 *
 * Why not `npm run dev`: that runner owns :4571/:5173, the ports every other
 * agent conversation shares. This one deliberately uses 4587/5187 so a
 * reviewer can run it next to the shared workspace without colliding.
 *
 * The demo page must reach *this* service and no other. `client/overlay.ts`
 * pins its default socket to :4571, so a generated Vite config (written to the
 * gitignored `.locks/` scratch dir) re-instantiates the same plugin with the
 * real URLs: the page embeds ws://127.0.0.1:4587/ws and file diffs also land
 * on 4587. The repo's own vite.config.ts stays untouched.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const ROOT = process.cwd();
const SERVICE_PORT = Number(process.env.SWARM_PORT || 4587);
const DEMO_PORT = Number(process.env.SWARM_DEMO_PORT || 5187);
const HOST = '127.0.0.1';
const SERVICE_URL = `http://${HOST}:${SERVICE_PORT}`;
const DEMO_URL = `http://${HOST}:${DEMO_PORT}`;
const WS_URL = `ws://${HOST}:${SERVICE_PORT}/ws`;
const DEMO_QUERY = `?swarmWs=${WS_URL}`;

const tsxCli = path.resolve('node_modules/tsx/dist/cli.mjs');
const viteCli = path.resolve('node_modules/vite/bin/vite.js');
const scratchDir = path.resolve('.locks');
const genConfig = path.join(scratchDir, 'serve.vite.config.mjs');

const children = [];
let shuttingDown = false;

if (!existsSync(tsxCli) || !existsSync(viteCli)) {
  console.error('[serve] dependencies are missing. Run "npm install" first.');
  process.exit(1);
}

async function probe(url, timeoutMs = 1500) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return response.ok;
  } catch {
    return false;
  }
}

async function waitFor(url, deadlineMs) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    if (await probe(url)) return true;
    await delay(250);
  }
  return false;
}

/** True when nothing else holds the port, so a bind failure is our own bug. */
function portFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => server.close(() => resolve(true)));
    server.listen(port, HOST);
  });
}

/**
 * The page is ready when *this* run served it: the injected socket must point
 * at our service. Any 200 on the port could belong to a neighbour's dev server.
 */
async function waitForDemo(deadlineMs, hasExited) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    if (hasExited()) return false;
    try {
      const response = await fetch(`${DEMO_URL}/`, { signal: AbortSignal.timeout(1500) });
      const html = await response.text();
      if (response.ok && html.includes(WS_URL)) return true;
    } catch {
      // not up yet
    }
    await delay(250);
  }
  return false;
}

function launch(script, args, env = process.env) {
  const child = spawn(process.execPath, [script, ...args], {
    cwd: ROOT,
    stdio: 'inherit',
    env,
  });
  children.push(child);
  return child;
}

function cleanupConfig() {
  try {
    if (existsSync(genConfig)) rmSync(genConfig, { force: true });
  } catch {
    // best effort
  }
}

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  cleanupConfig();
  for (const child of children) {
    if (!child.killed) {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
  }
  setTimeout(() => process.exit(code), 350).unref();
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
process.on('exit', cleanupConfig);

/**
 * Vite config for this run: it imports the repo's real config (so it stays the
 * source of truth) and only swaps the plugin instance + the two ports.
 */
function writeGeneratedConfig() {
  mkdirSync(scratchDir, { recursive: true });
  writeFileSync(
    genConfig,
    `import base from '../vite.config.ts';
import cursorSwarm from '../plugin/cursor-swarm.ts';

const swarm = cursorSwarm({
  serverUrl: ${JSON.stringify(SERVICE_URL)},
  wsUrl: ${JSON.stringify(`ws://${HOST}:${SERVICE_PORT}/ws`)},
  freezeHmr: true,
});

const others = (base.plugins || []).filter((plugin) => plugin && plugin.name !== 'cursor-swarm');

export default {
  ...base,
  root: ${JSON.stringify(ROOT)},
  plugins: [swarm, ...others],
  server: {
    ...(base.server || {}),
    host: ${JSON.stringify(HOST)},
    port: ${DEMO_PORT},
    strictPort: true,
  },
};
`,
    'utf8',
  );
}

if (await probe(`${SERVICE_URL}/health`)) {
  console.log(`[serve] reusing the SWARM service already listening on :${SERVICE_PORT}`);
} else {
  if (!(await portFree(SERVICE_PORT))) {
    console.error(
      `[serve] :${SERVICE_PORT} is held by another process that is not a SWARM service.\n` +
        `        Pick another pair: SWARM_PORT=4588 SWARM_DEMO_PORT=5188 node scripts/serve.mjs`,
    );
    process.exit(1);
  }
  console.log(`[serve] starting SWARM service on :${SERVICE_PORT} ...`);
  const service = launch(tsxCli, ['server/index.ts'], {
    ...process.env,
    SWARM_PORT: String(SERVICE_PORT),
    SWARM_HOST: HOST,
  });
  service.on('exit', (code) => {
    if (!shuttingDown) {
      console.error(`[serve] SWARM service exited with code ${code ?? 0}`);
      shutdown(code ?? 1);
    }
  });
  if (!(await waitFor(`${SERVICE_URL}/health`, 20_000))) {
    console.error('[serve] SWARM service did not become healthy in time');
    shutdown(1);
    process.exit(1);
  }
}

if (!(await portFree(DEMO_PORT))) {
  console.error(
    `[serve] :${DEMO_PORT} is already in use, so the demo page cannot start.\n` +
      `        Stop whatever owns it, or run: SWARM_PORT=4588 SWARM_DEMO_PORT=5188 node scripts/serve.mjs`,
  );
  shutdown(1);
  process.exit(1);
}

writeGeneratedConfig();
console.log(`[serve] starting the demo page on :${DEMO_PORT} ...`);
const vite = launch(viteCli, ['--config', genConfig, '--clearScreen', 'false']);
let viteExited = false;
vite.on('exit', (code) => {
  viteExited = true;
  if (!shuttingDown) shutdown(code ?? 0);
});

if (!(await waitForDemo(25_000, () => viteExited))) {
  console.error(
    viteExited
      ? '[serve] the demo page exited before it started serving.'
      : `[serve] the demo page did not serve ${DEMO_URL}/ in time.`,
  );
  shutdown(1);
  process.exit(1);
}

console.log('');
console.log('  cursor-swarm · one command, two surfaces');
console.log('');
console.log(`  SWARM service  ${SERVICE_URL}`);
console.log(`                 GET /health · POST /apply · ws://${HOST}:${SERVICE_PORT}/ws`);
console.log(`  Demo page      ${DEMO_URL}/${DEMO_QUERY}`);
console.log('');
console.log(`  MCP            node mcp/server.mjs --server ${SERVICE_URL}`);
console.log(`  CLI            SWARM_SERVER=${SERVICE_URL} npm run swarm -- demo`);
console.log('');
