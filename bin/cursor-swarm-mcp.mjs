#!/usr/bin/env node
/** npm bin shim: `cursor-swarm-mcp` (stdio MCP server). */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const child = spawn(process.execPath, [path.join(root, 'mcp', 'server.mjs'), ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: process.env,
});
child.on('error', (error) => {
  console.error(`[cursor-swarm-mcp] ${error.message}`);
  process.exit(1);
});
child.on('exit', (code) => process.exit(code ?? 0));
