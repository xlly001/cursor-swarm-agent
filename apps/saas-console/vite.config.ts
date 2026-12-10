import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import cursorSwarm from '../../plugin/cursor-swarm.ts';

/**
 * 企业级 SaaS 控制台 · 独立开发实例。
 *
 * 端口与旧 demo 完全分开：页面 5180，光标服务复用 4587。
 * HMR 保持默认开启：每次保存先由光标把改动"打"出来，再由 Vite 应用，
 * 这样开发过程是可见的，同时 JS / CSS 仍然真实生效。
 */
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [
    cursorSwarm({
      serverUrl: 'http://127.0.0.1:4587',
      wsUrl: 'ws://127.0.0.1:4587/ws',
      injectSwId: true,
    }),
  ],
  server: {
    host: '127.0.0.1',
    port: 5180,
    strictPort: true,
  },
});
