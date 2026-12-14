import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import cursorSwarm from '../../../plugin/cursor-swarm.ts';
import { APP_ENTRIES, NOT_APP_DIRS, notAppIgnored } from '../../../shared/project-dirs.ts';

/**
 * Demo-lifecycle harness (module 02). It serves the real demo page (root = the
 * project) on its own port pair so the director's E2E never shares 4571 / 5173
 * with another conversation, and the service it talks to is the one this
 * harness starts on 4581.
 *
 * Because the root is the whole repo, the same non-app exclusions the demo's
 * own config uses have to be repeated here: without them the dependency
 * scanner walks `build-tmp/` and the page never reaches `networkidle`.
 *
 * HMR is frozen exactly like the demo's own config: the overlay is the only
 * thing allowed to repaint the page during the run.
 */
export default defineConfig({
  root: fileURLToPath(new URL('../../..', import.meta.url)),
  plugins: [
    cursorSwarm({
      serverUrl: 'http://127.0.0.1:4581',
      wsUrl: 'ws://127.0.0.1:4581/ws',
      freezeHmr: true,
      ignoreDirs: [...NOT_APP_DIRS],
    }),
  ],
  optimizeDeps: {
    entries: [...APP_ENTRIES],
  },
  server: {
    host: '127.0.0.1',
    port: 5181,
    strictPort: true,
    watch: {
      ignored: notAppIgnored,
    },
  },
});