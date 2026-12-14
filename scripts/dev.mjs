import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const healthUrl = 'http://127.0.0.1:4571/health';
const tsxCli = path.resolve('node_modules/tsx/dist/cli.mjs');
const viteCli = path.resolve('node_modules/vite/bin/vite.js');
const children = [];
let shuttingDown = false;

if (!existsSync(tsxCli) || !existsSync(viteCli)) {
  console.error('[dev] dependencies are missing. Run "npm install" first.');
  process.exit(1);
}

async function serviceIsUp() {
  try {
    const response = await fetch(healthUrl);
    return response.ok;
  } catch {
    return false;
  }
}

function launch(script, args) {
  const child = spawn(process.execPath, [script, ...args], {
    cwd: process.cwd(),
    stdio: 'inherit',
    env: process.env,
  });
  children.push(child);
  return child;
}

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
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

if (await serviceIsUp()) {
  console.log('[dev] reusing the local service already listening on :4571');
} else {
  console.log('[dev] starting local service on :4571 ...');
  const server = launch(tsxCli, ['server/index.ts']);
  server.on('exit', (code) => {
    if (!shuttingDown) {
      console.error(`[dev] local service exited with code ${code ?? 0}`);
      shutdown(code ?? 1);
    }
  });

  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && !(await serviceIsUp())) await delay(250);
  if (!(await serviceIsUp())) {
    console.error('[dev] local service did not become healthy in time');
    shutdown(1);
    process.exit(1);
  }
}

console.log('[dev] starting Vite on http://127.0.0.1:5173 ...');
const vite = launch(viteCli, []);
vite.on('exit', (code) => {
  if (!shuttingDown) shutdown(code ?? 0);
});

console.log('');
console.log('  Open http://127.0.0.1:5173');
console.log('  Then, in another terminal (this runner owns 4571, not the default 4587):');
console.log('    SWARM_SERVER=http://127.0.0.1:4571 npm run swarm -- demo');
console.log('  PowerShell:');
console.log('    $env:SWARM_SERVER="http://127.0.0.1:4571"; npm run swarm -- demo');
console.log('');
