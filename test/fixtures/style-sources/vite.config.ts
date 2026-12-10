import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import cursorSwarm from '../../../plugin/cursor-swarm.ts';

/**
 * Style-source fixture: one page, three style sources. Its own port / service
 * keep it off the demo's 5173 / 4571 so both can run at once.
 */
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [
    cursorSwarm({
      serverUrl: 'http://127.0.0.1:4585',
      wsUrl: 'ws://127.0.0.1:4585/ws',
      freezeHmr: false,
      injectSwId: true,
    }),
  ],
  server: {
    host: '127.0.0.1',
    port: 5185,
    strictPort: true,
  },
});
