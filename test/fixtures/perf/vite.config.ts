import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import cursorSwarm from '../../../plugin/cursor-swarm.ts';
import { APP_ENTRIES, NOT_APP_DIRS, notAppIgnored } from '../../../shared/project-dirs.ts';

/**
 * Module 03 perf fixture: the *demo* page (project root) served on its own
 * port pair, so the 48-cursor frame-budget run never shares :4571 / :5173 with
 * the other suites. The bench surface comes from the overlay's
 * `enqueueBench(n)` hook, so this fixture only has to bring the real page up.
 *
 * Root is the whole repo, so the same non-app exclusions as the demo's own
 * config are needed here — `shared/project-dirs.ts` explains why.
 *
 * HMR is frozen exactly like `vite.config.ts`: the overlay must be the only
 * thing repainting the page, otherwise a file write would show up as a
 * "long frame" that has nothing to do with the cursor pool.
 */
export default defineConfig({
  root: fileURLToPath(new URL('../../..', import.meta.url)),
  plugins: [
    cursorSwarm({
      serverUrl: 'http://127.0.0.1:4582',
      wsUrl: 'ws://127.0.0.1:4582/ws',
      freezeHmr: true,
      ignoreDirs: [...NOT_APP_DIRS],
    }),
  ],
  optimizeDeps: {
    entries: [...APP_ENTRIES],
  },
  server: {
    host: '127.0.0.1',
    port: 5182,
    strictPort: true,
    watch: {
      ignored: notAppIgnored,
    },
  },
});