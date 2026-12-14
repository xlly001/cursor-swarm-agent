import { defineConfig } from 'vite';
import cursorSwarm from './plugin/cursor-swarm.ts';

/**
 * Directories that live inside the repo but are not part of the demo app:
 * build output, packaged artifacts, recordings, screenshots, and the separate
 * app under `apps/` (it has its own Vite config).
 *
 * They have to be excluded explicitly. Vite's dependency scanner treats every
 * `.html` in the project as an entry, so a stray `build-tmp/` sitting in the
 * repo root — 36k files, 1.6 GB of uv/gradio cache in this checkout — got
 * crawled on every start, failed to resolve `virtual:cc-init`, and made Vite
 * skip pre-bundling altogether: the page still loaded but every module request
 * was transformed on the fly, and the dev server never reached idle.
 */
const NOT_APP_DIRS = [
  'build-tmp',
  'deliverables',
  'media',
  'video-remotion',
  'apps',
  '.screenshots',
  '.trae-html-share-packages',
] as const;

const NOT_APP_RE = new RegExp(
  `[\\\\/](${['node_modules', '\\.git', 'dist', ...NOT_APP_DIRS].join('|')})[\\\\/]`,
  'i',
);

export default defineConfig({
  plugins: [
    cursorSwarm({
      serverUrl: 'http://127.0.0.1:4571',
      wsUrl: 'ws://127.0.0.1:4571/ws',
      // The overlay is the only thing allowed to repaint the demo page, so
      // this one project opts out of HMR explicitly. Real Vue/React projects
      // use the default (`freezeHmr: false`) and get a gated HMR instead.
      freezeHmr: true,
      // Keeps the plugin's diff cache off those trees as well: `primeCache()`
      // walks the root and reads every watchable file it finds.
      ignoreDirs: [...NOT_APP_DIRS],
    }),
  ],
  // Only the demo page is an entry. Without this Vite also scans the `.html`
  // files under `deliverables/` and `build-tmp/`, and one unresolvable import
  // there is enough to abort pre-bundling for the whole server.
  optimizeDeps: {
    entries: ['index.html'],
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    watch: {
      // A function, not globs: chokidar 4 (bundled with Vite 8) dropped glob
      // patterns, so `**/build-tmp/**` silently matches nothing.
      ignored: (file: string) => NOT_APP_RE.test(file),
    },
  },
});