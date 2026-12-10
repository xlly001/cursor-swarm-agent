#!/usr/bin/env node
/**
 * Builds everything a *user* of the package needs, as opposed to the demo.
 *
 *   dist/server.mjs       the local service (bundle of server/index.ts)
 *   dist/overlay.js       the in-page cursor layer, IIFE, served at /overlay.js
 *   dist/vite-plugin.mjs  `cursor-swarm-agent/vite` for Vite projects
 *
 * `cli/ops.mjs` and `mcp/server.mjs` are already plain ESM and ship as-is, so
 * the CLI and the MCP gateway run on bare node without tsx.
 */
import { rmSync, existsSync } from 'node:fs';
import { build } from 'esbuild';

const OUT = 'dist';

rmSync(OUT, { recursive: true, force: true });

const shared = { bundle: true, logLevel: 'warning', legalComments: 'none' };

const results = await Promise.all([
  build({
    ...shared,
    entryPoints: ['server/index.ts'],
    platform: 'node',
    format: 'esm',
    target: 'node20',
    outfile: `${OUT}/server.mjs`,
    // Real dependencies stay external so `ws` is resolved from node_modules.
    external: ['ws'],
  }),
  build({
    ...shared,
    entryPoints: ['client/overlay.ts'],
    platform: 'browser',
    format: 'iife',
    target: 'es2020',
    outfile: `${OUT}/overlay.js`,
    minify: true,
  }),
  build({
    ...shared,
    entryPoints: ['plugin/cursor-swarm.ts'],
    platform: 'node',
    format: 'esm',
    target: 'node20',
    outfile: `${OUT}/vite-plugin.mjs`,
    // The plugin shells out to esbuild at dev time and takes `vite` from the host.
    external: ['vite', 'esbuild'],
  }),
]);

for (const result of results) {
  for (const file of result.outputFiles ?? []) {
    console.log(`  built ${file.path}`);
  }
}

for (const required of [`${OUT}/server.mjs`, `${OUT}/overlay.js`, `${OUT}/vite-plugin.mjs`]) {
  if (!existsSync(required)) {
    console.error(`[build] missing ${required}`);
    process.exit(1);
  }
}

console.log('[build] ok');
