import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import cursorSwarm from '../../../plugin/cursor-swarm.ts';

/**
 * A real Vue 3 + SFC project, not a mock: `@vitejs/plugin-vue` compiles the
 * template, and cursor-swarm injects `data-sw-id` in memory before that
 * happens. HMR stays on; each hot update waits for the cursors to replay it.
 */
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [
    vue(),
    cursorSwarm({
      serverUrl: 'http://127.0.0.1:4583',
      wsUrl: 'ws://127.0.0.1:4583/ws',
      freezeHmr: false,
      injectSwId: true,
    }),
  ],
  server: {
    host: '127.0.0.1',
    port: 5183,
    strictPort: true,
  },
});
