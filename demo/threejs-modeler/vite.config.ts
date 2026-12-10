import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import cursorSwarm from '../../plugin/cursor-swarm.ts';

/** 3D modeler demo: 4598 service / 5198 page. */
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [
    cursorSwarm({
      serverUrl: 'http://127.0.0.1:4598',
      wsUrl: 'ws://127.0.0.1:4598/ws',
      freezeHmr: false,
      injectSwId: true,
    }),
  ],
  server: {
    host: '127.0.0.1',
    port: 5198,
    strictPort: true,
  },
});
