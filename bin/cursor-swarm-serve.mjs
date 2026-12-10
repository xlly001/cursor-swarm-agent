#!/usr/bin/env node
/** Legacy alias: `cursor-swarm-serve` → `cursor-swarm serve`. */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const child = spawn(process.execPath, [path.join(here, 'cursor-swarm.mjs'), 'serve', ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: process.env,
});
child.on('error', (error) => {
  console.error(`[cursor-swarm-serve] ${error.message}`);
  process.exit(1);
});
child.on('exit', (code) => process.exit(code ?? 0));
