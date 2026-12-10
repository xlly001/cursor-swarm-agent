#!/usr/bin/env node
/**
 * Cross-process lock for one shared workspace.
 *
 * Several agent conversations edit and test the same checkout in parallel.
 * `npm run build` writes dist/ and Vite output; the E2E suites all talk to the
 * same :4571 service and broadcast batches to each other's pages. Running any
 * of those concurrently produces false failures, so every agent wraps the
 * command with this lock:
 *
 *   node scripts/with-lock.mjs build -- npm run build
 *   node scripts/with-lock.mjs test  -- node test/e2e.mjs
 *   node scripts/with-lock.mjs git   -- git commit -m "..."
 *
 * The lock is an exclusive file in `.locks/`; a stale lock (older than
 * STALE_MS) is reclaimed so a crashed run cannot wedge the workspace.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, openSync, closeSync, writeFileSync, statSync, unlinkSync, existsSync } from 'node:fs';
import path from 'node:path';

const STALE_MS = 40 * 60 * 1000;
const POLL_MS = 3000;
const WAIT_MS = 45 * 60 * 1000;

const [, , name, ...rest] = process.argv;
if (!name || rest[0] !== '--' || rest.length < 2) {
  console.error('usage: node scripts/with-lock.mjs <name> -- <command> [...args]');
  process.exit(2);
}
const command = rest[1];
const args = rest.slice(2);

const dir = path.resolve('.locks');
mkdirSync(dir, { recursive: true });
// Build and test share one lock: a Vite build during a perf E2E inflates p95,
// and both touch the same node_modules / browser / CPU budget.
const lockName = name === 'build' || name === 'test' ? 'workspace' : name;
const lockPath = path.join(dir, `${lockName}.lock`);

function acquire() {
  const started = Date.now();
  const legacy = ['build.lock', 'test.lock'];
  for (;;) {
    // Transition guard: processes started before the unified lock may still
    // hold build.lock / test.lock. Wait for them instead of racing.
    let legacyBusy = false;
    if (lockName === 'workspace') {
      for (const file of legacy) {
        try {
          const age = Date.now() - statSync(path.join(dir, file)).mtimeMs;
          if (age <= STALE_MS) legacyBusy = true;
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error;
        }
      }
    }
    if (legacyBusy) {
      console.log(`[lock:${name}] legacy build/test lock still held, waiting ${POLL_MS / 1000}s ...`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, POLL_MS);
      continue;
    }
    try {
      const fd = openSync(lockPath, 'wx');
      writeFileSync(fd, `${process.pid} ${new Date().toISOString()} ${command}\n`);
      closeSync(fd);
      return;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      try {
        const age = Date.now() - statSync(lockPath).mtimeMs;
        if (age > STALE_MS) {
          console.log(`[lock:${name}] reclaiming stale lock (${Math.round(age / 1000)}s old)`);
          unlinkSync(lockPath);
          continue;
        }
        if (Date.now() - started > WAIT_MS) {
          console.error(`[lock:${name}] timed out after ${Math.round(WAIT_MS / 60000)}min`);
          process.exit(3);
        }
        console.log(`[lock:${name}] busy, waiting ${POLL_MS / 1000}s ...`);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, POLL_MS);
      } catch (inner) {
        if (inner?.code === 'ENOENT') continue;
        throw inner;
      }
    }
  }
}

function release() {
  try {
    if (existsSync(lockPath)) unlinkSync(lockPath);
  } catch {
    // best effort
  }
}

acquire();
let released = false;
const releaseOnce = () => {
  if (!released) {
    released = true;
    release();
  }
};
process.on('exit', releaseOnce);
process.on('SIGINT', () => {
  releaseOnce();
  process.exit(130);
});
process.on('SIGTERM', () => {
  releaseOnce();
  process.exit(143);
});

function quote(value) {
  if (!/[\s"]/u.test(value)) return value;
  return `"${value.replace(/"/g, '\\"')}"`;
}

const line = [command, ...args].map(quote).join(' ');
console.log(`[lock:${name}] acquired · ${line}`);
const child = spawn(line, { stdio: 'inherit', shell: true, env: process.env });
child.on('exit', (code, signal) => {
  releaseOnce();
  if (signal) {
    console.error(`[lock:${name}] command terminated by ${signal}`);
    process.exit(1);
  }
  console.log(`[lock:${name}] released · exit ${code ?? 0}`);
  process.exit(code ?? 0);
});
child.on('error', (error) => {
  releaseOnce();
  console.error(`[lock:${name}] failed to start: ${error.message}`);
  process.exit(1);
});
