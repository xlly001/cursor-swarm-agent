import { defineConfig } from 'vite';
import cursorSwarm from './plugin/cursor-swarm.ts';

export default defineConfig({
  plugins: [
    cursorSwarm({
      serverUrl: 'http://127.0.0.1:4571',
      wsUrl: 'ws://127.0.0.1:4571/ws',
      // The overlay is the only thing allowed to repaint the demo page, so
      // this one project opts out of HMR explicitly. Real Vue/React projects
      // use the default (`freezeHmr: false`) and get a gated HMR instead.
      freezeHmr: true,
    }),
  ],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
  },
});
