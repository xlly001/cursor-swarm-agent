#!/usr/bin/env node
/**
 * Installs the *packed* core package into the DSH plugin package and runs its
 * kernel test. Packing (not linking) is the point: it proves the tarball that
 * npm would publish actually contains what the plugin resolves
 * (`cursor-swarm-agent/ops`, `dist/server.mjs`, `static/playground.html`).
 *
 *   node scripts/test-dsh-plugin.mjs
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const PLUGIN = path.join(ROOT, 'packages', 'dsh-cursor-swarm');
const TMP = path.join(ROOT, '.locks', 'dsh-pack');
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm';

function run(command, args, cwd) {
  console.log(`\n$ ${command} ${args.join(' ')}   (${path.relative(ROOT, cwd) || '.'})`);
  // npm on Windows is a .cmd shim, so it needs a shell; node itself must NOT go
  // through one, or its absolute path (with spaces) gets split apart.
  const shell = process.platform === 'win32' && command === NPM;
  const safeArgs = shell ? args.map((arg) => `"${arg}"`) : args;
  execFileSync(command, safeArgs, { cwd, stdio: 'inherit', shell });
}

rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });

run(process.execPath, ['scripts/build-pkg.mjs'], ROOT);
run(NPM, ['pack', '--pack-destination', TMP, '--silent'], ROOT);

const tarball = readdirSync(TMP).find((name) => name.endsWith('.tgz'));
if (!tarball) {
  console.error('[test:dsh] npm pack produced no tarball');
  process.exit(1);
}

const tgz = path.join(TMP, tarball);
run(NPM, ['i', tgz, '@deepseek-ai/cordis@4.1.0', '--no-save', '--no-audit', '--no-fund'], PLUGIN);
run(process.execPath, ['test/kernel.test.mjs'], PLUGIN);

rmSync(TMP, { recursive: true, force: true });
console.log('\ntest:dsh ok');
