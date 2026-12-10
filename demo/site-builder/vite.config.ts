import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import cursorSwarm from '../../plugin/cursor-swarm.ts';

/** Live site-builder demo: 4599 service / 5199 page. */
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [
    cursorSwarm({
      serverUrl: 'http://127.0.0.1:4599',
      wsUrl: 'ws://127.0.0.1:4599/ws',
      freezeHmr: false,
      injectSwId: true,
    }),
  ],
  server: {
    host: '127.0.0.1',
    port: 5199,
    strictPort: true,
  },
});
