import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import cursorSwarm from '../../../plugin/cursor-swarm.ts';

/**
 * A real React 19 + TSX project with Fast Refresh enabled. cursor-swarm
 * injects `data-sw-id` into static JSX nodes in memory, and every hot update
 * waits for the cursor replay before React applies it.
 */
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  // Dep optimization must not share `node_modules/.vite` with the other
  // fixtures: one server re-optimizing invalidates every neighbour's page
  // ("504 Outdated Optimize Dep") while they are mid-test.
  cacheDir: fileURLToPath(new URL('./.vite-cache', import.meta.url)),
  plugins: [
    react(),
    cursorSwarm({
      serverUrl: 'http://127.0.0.1:4584',
      wsUrl: 'ws://127.0.0.1:4584/ws',
      freezeHmr: false,
      injectSwId: true,
    }),
  ],
  server: {
    host: '127.0.0.1',
    port: 5184,
    strictPort: true,
  },
});
