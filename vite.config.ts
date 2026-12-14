import { defineConfig } from 'vite';
import cursorSwarm from './plugin/cursor-swarm.ts';
import { APP_ENTRIES, NOT_APP_DIRS, notAppIgnored } from './shared/project-dirs.ts';

/**
 * The demo page lives in the repo root, next to artifacts that are not the app
 * (`build-tmp/`, `deliverables/`, recordings, screenshots, and the separate
 * Vite app under `apps/`). They have to be excluded explicitly — see
 * `shared/project-dirs.ts` for what goes wrong when they are not.
 */
export default defineConfig({
  plugins: [
    cursorSwarm({
      serverUrl: 'http://127.0.0.1:4571',
      wsUrl: 'ws://127.0.0.1:4571/ws',
      // The overlay is the only thing allowed to repaint the demo page, so
      // this one project opts out of HMR explicitly. Real Vue/React projects
      // use the default (`freezeHmr: false`) and get a gated HMR instead.
      freezeHmr: true,
      // Keeps the plugin's diff cache off those trees as well: `primeCache()`
      // walks the root and reads every watchable file it finds.
      ignoreDirs: [...NOT_APP_DIRS],
    }),
  ],
  optimizeDeps: {
    entries: [...APP_ENTRIES],
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    watch: {
      ignored: notAppIgnored,
    },
  },
});