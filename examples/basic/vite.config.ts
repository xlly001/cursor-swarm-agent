import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import cursorSwarm from '../../plugin/cursor-swarm.ts';

const root = path.dirname(fileURLToPath(import.meta.url));

// Ports are overridable so several checkouts can run side by side. The
// defaults here (4588 / 5188) are deliberately different from the root demo.
const serverUrl = process.env.SWARM_SERVER_URL || 'http://127.0.0.1:4588';
const wsUrl = process.env.SWARM_WS_URL || 'ws://127.0.0.1:4588/ws';
const pagePort = Number(process.env.EXAMPLE_PORT || 5188);

export default defineConfig({
  root,
  plugins: [
    cursorSwarm({
      serverUrl,
      wsUrl,
      // The overlay is the only writer of this example page.
      freezeHmr: true,
    }),
  ],
  server: {
    host: '127.0.0.1',
    port: pagePort,
    strictPort: true,
  },
});
