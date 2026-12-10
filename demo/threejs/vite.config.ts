import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import cursorSwarm from '../../plugin/cursor-swarm.ts';

/**
 * Dedicated Three.js demo. It owns 4592 (service) / 5192 (page) so it can run
 * next to the main demo and the Vue/React fixtures without sharing a service.
 */
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [
    cursorSwarm({
      serverUrl: 'http://127.0.0.1:4592',
      wsUrl: 'ws://127.0.0.1:4592/ws',
      freezeHmr: false,
      injectSwId: true,
    }),
  ],
  server: {
    host: '127.0.0.1',
    port: 5192,
    strictPort: true,
  },
});
