/**
 * Service lifecycle for the plugin: reuse a running cursor-swarm service, or
 * start one and keep it alive for exactly as long as the plugin is mounted.
 *
 * The service is a separate process on purpose. It owns a WebSocket server and
 * the page connection; if it lived in DSH's process, a crash in the animation
 * layer would take the agent down with it, and the child's stdout would fight
 * with DSH's own TUI on the same terminal.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);

const env = process.env;
const CONFIG = {
  server: String(env.CURSOR_SWARM_SERVER || '').replace(/\/+$/, ''),
  host: String(env.CURSOR_SWARM_HOST || '127.0.0.1'),
  port: Number(env.CURSOR_SWARM_PORT || 4587),
  autostart: env.CURSOR_SWARM_AUTOSTART !== '0',
  debug: env.CURSOR_SWARM_DEBUG === '1',
};

/** @type {import('node:child_process').ChildProcess | null} */
let child = null;
/** @type {Promise<ServiceInfo> | null} */
let starting = null;

/**
 * @typedef {{ url: string, started: boolean, port?: number }} ServiceInfo
 */

export function baseUrl() {
  return CONFIG.server || `http://${CONFIG.host}:${CONFIG.port}`;
}

export function playgroundUrl() {
  return `${baseUrl()}/`;
}

/**
 * Where the built service lives. Resolved from the installed
 * `cursor-swarm-agent` package first, then from this repo's `dist/` so the
 * monorepo can be tested without publishing.
 */
function resolveServerEntry() {
  try {
    const pkg = require.resolve('cursor-swarm-agent/package.json');
    const entry = path.join(path.dirname(pkg), 'dist', 'server.mjs');
    if (existsSync(entry)) return entry;
  } catch {
    // not installed — fall through to the repo layout
  }
  const local = path.resolve(import.meta.dirname, '../../../dist/server.mjs');
  return existsSync(local) ? local : null;
}

export async function probeHealth(timeoutMs = 1500) {
  try {
    const response = await fetch(`${baseUrl()}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

/**
 * Returns a reachable service. Starts one when nothing answers and
 * `CURSOR_SWARM_AUTOSTART` is not `0`.
 * @returns {Promise<ServiceInfo>}
 */
export async function ensureService({ timeoutMs = 20_000 } = {}) {
  if (await probeHealth()) return { url: baseUrl(), started: false, port: CONFIG.port };

  if (!CONFIG.autostart) {
    throw new Error(
      `cursor-swarm service is not running at ${baseUrl()} and CURSOR_SWARM_AUTOSTART=0. ` +
        'Start it yourself with: cursor-swarm serve (or node bin/cursor-swarm.mjs serve in a checkout)',
    );
  }

  if (!starting) {
    starting = startService(timeoutMs).finally(() => {
      starting = null;
    });
  }
  return starting;
}

/** @returns {Promise<ServiceInfo>} */
async function startService(timeoutMs) {
  if (child && !child.killed) {
    // A previous start is still booting; wait on it rather than spawning twice.
    const info = await waitForHealth(timeoutMs);
    if (info) return { url: baseUrl(), started: false, port: info.port };
  }

  const entry = resolveServerEntry();
  if (!entry) {
    throw new Error(
      'cursor-swarm service bundle not found. Install the plugin together with ' +
        '"cursor-swarm-agent" (it ships dist/server.mjs), or run "npm run build:pkg" in the repo.',
    );
  }

  // The service is noisy by design; keeping its stdout away from ours means a
  // TUI sharing this process never gets a stray banner printed into the screen.
  child = spawn(process.execPath, [entry], {
    env: { ...process.env, SWARM_PORT: String(CONFIG.port), SWARM_HOST: CONFIG.host },
    stdio: ['ignore', 'ignore', CONFIG.debug ? 'inherit' : 'ignore'],
  });
  child.on('exit', () => {
    child = null;
  });
  child.on('error', () => {
    child = null;
  });

  const info = await waitForHealth(timeoutMs);
  if (!info) {
    shutdown();
    throw new Error(
      `cursor-swarm service did not answer on ${baseUrl()} within ${timeoutMs}ms. ` +
        `Port ${CONFIG.port} may be taken; set CURSOR_SWARM_PORT to another one.`,
    );
  }
  return { url: baseUrl(), started: true, port: info.port };
}

async function waitForHealth(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const health = await probeHealth(800);
    if (health) return health;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return null;
}

/** Kills the service only if this plugin started it. */
export function shutdown() {
  const running = child;
  child = null;
  if (!running || running.killed) return;
  running.kill();
}

export { CONFIG };
