import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import cursorSwarm from '../../../plugin/cursor-swarm.ts';

/**
 * Stability fixture host (module 10).
 *
 * Six fixture pages (long list, images, iframe, shadow DOM, sticky, plus the
 * shared recovery surface) served on its own port, against its own local
 * service on :4589. Nothing here touches 4571 / 5173, so the stability suite
 * can never starve the other agents' demo or their E2E runs.
 *
 * HMR is frozen: these pages are pure fixtures, the overlay must be the only
 * thing that repaints them.
 */
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [
    cursorSwarm({
      serverUrl: 'http://127.0.0.1:4589',
      wsUrl: 'ws://127.0.0.1:4589/ws',
      freezeHmr: true,
      injectSwId: true,
    }),
  ],
  server: {
    host: '127.0.0.1',
    port: 5189,
    strictPort: true,
  },
});
