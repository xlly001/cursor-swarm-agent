/**
 * Which directories under the repo root are *not* the demo app.
 *
 * Vite treats every `.html` in the project as a dependency-scan entry, so a
 * stray `build-tmp/` (uv + gradio cache, 36k files / 1.6 GB in this checkout)
 * gets crawled on every start. One import it cannot resolve is enough for Vite
 * to give up on pre-bundling, after which the dev server still answers but
 * transforms every module on the fly: requests take 18–40s and an idle server
 * burns a full core, which is exactly the shape of a `networkidle` timeout.
 *
 * Three configs share this list: the demo's own `vite.config.ts`, and the two
 * harness fixtures that serve the project root on their own ports
 * (`test/fixtures/demo-lifecycle`, `test/fixtures/perf`).
 */
export const NOT_APP_DIRS = [
  'build-tmp',
  'deliverables',
  'media',
  'video-remotion',
  'apps',
  '.screenshots',
  '.trae-html-share-packages',
] as const;

/** Always ignored, plus everything in `NOT_APP_DIRS`. */
const IGNORED_SEGMENTS = ['node_modules', '\\.git', 'dist', ...NOT_APP_DIRS];

const NOT_APP_RE = new RegExp(`[\\\\/](${IGNORED_SEGMENTS.join('|')})[\\\\/]`, 'i');

/**
 * Matcher for `server.watch.ignored`. A function, not globs: chokidar 4 (the
 * one Vite 8 bundles) dropped glob patterns, so `**\/build-tmp/**` silently
 * matches nothing.
 */
export function notAppIgnored(file: string): boolean {
  return NOT_APP_RE.test(file);
}

/**
 * The dependency scanner only needs the real entry. Without this it also scans
 * the `.html` files under `deliverables/` and `build-tmp/`.
 */
export const APP_ENTRIES = ['index.html'];