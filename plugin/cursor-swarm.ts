import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import type { Plugin, ViteDevServer } from 'vite';
import { WebSocket } from 'ws';
import { buildOpsFromSource } from '../shared/source-model.ts';
import { injectSwIds, injectSwIdsIntoHtml } from './inject-sw-id.ts';
import type { SwarmOp } from '../shared/types.ts';

export interface CursorSwarmOptions {
  /** Base URL of the local HTTP service. */
  serverUrl?: string;
  /** WebSocket URL injected into the page. */
  wsUrl?: string;
  /**
   * Freeze Vite HMR. The overlay is then the only thing that repaints the
   * page, which avoids "the edit flashes in, then the cursor replays it".
   * Default `false`: HMR stays on, and each hot update waits for the cursors
   * to finish the same edit (`hmrWaitMs`) before Vite applies it.
   */
  freezeHmr?: boolean;
  /**
   * Inject `data-sw-id` into elements that have no `id`/`data-sw-id`, in
   * memory only (`transform` + `transformIndexHtml`). Default `true`.
   */
  injectSwId?: boolean;
  /** How long a hot update may wait for the browser to replay its ops. */
  hmrWaitMs?: number;
  /**
   * Extra directory names to keep out of the diff cache and the watcher, on top
   * of `DEFAULT_IGNORE_DIRS`. Projects usually point this at build output,
   * packaged artifacts or recording folders sitting inside the repo — crawling
   * those is what makes `primeCache()` read megabytes it can never diff.
   */
  ignoreDirs?: string[];
  debounceMs?: number;
}

const CLIENT_PUBLIC_PATH = '/@cursor-swarm/client.js';
const CLIENT_VIRTUAL_ID = '\0cursor-swarm-client';
/**
 * Content the plugin diffs. Stylesheets are watched too: a `.css` edit turns
 * into "which selectors moved" ops, so the overlay can ring the nodes those
 * rules touch instead of repainting the page.
 */
const WATCH_EXT = /\.(html?|vue|tsx|jsx|css)$/i;
const DEFAULT_IGNORE_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  '.npm-cache',
  '.trae',
  'test',
  'scripts',
  'server',
  'cli',
  'plugin',
  'client',
  'shared',
]);

export default function cursorSwarm(options: CursorSwarmOptions = {}): Plugin {
  const serverUrl = options.serverUrl || 'http://127.0.0.1:4571';
  const wsUrl = options.wsUrl || 'ws://127.0.0.1:4571/ws';
  const debounceMs = options.debounceMs ?? 120;
  // HMR is left alone by default: real Vue/React projects need it. The demo
  // page opts back into the frozen behaviour from its own vite.config.ts.
  const freezeHmr = options.freezeHmr === true;
  const injectSwId = options.injectSwId !== false;
  const hmrWaitMs = options.hmrWaitMs ?? 12_000;
  const ignoreDirs = new Set([...DEFAULT_IGNORE_DIRS, ...(options.ignoreDirs ?? [])]);

  let root = process.cwd();
  let viteServer: ViteDevServer | null = null;
  let warned = false;
  /**
   * Identity of *this* app. Several apps (demo, Vue fixture, React fixture)
   * run against one service on one machine, so every batch carries this
   * token and the service only fans it out to pages that reported it.
   */
  let pageToken: string | null = null;

  const cache = new Map<string, string>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const bundling = new Map<string, Promise<string>>();
  /** One promise chain per file: two writes to the same file never interleave. */
  const hotChains = new Map<string, Promise<void>>();

  let viteSocket: WebSocket | null = null;
  let viteSocketOpening: Promise<WebSocket> | null = null;
  const waitingBatches = new Map<string, { resolve: () => void; timer: ReturnType<typeof setTimeout> }>();

  return {
    name: 'cursor-swarm',
    apply: 'serve',
    enforce: 'pre',

    config() {
      if (!freezeHmr) return {};
      return { server: { hmr: false } };
    },

    transform(code, id) {
      if (!injectSwId) return null;
      return injectSwIds(code, id);
    },

    /**
     * Hot updates are the interesting case: the ops must reach the browser and
     * finish playing *before* Vite swaps the module, otherwise the page shows
     * the new content instantly and the cursors replay it afterwards.
     */
    async handleHotUpdate(ctx) {
      if (freezeHmr) return [];
      const rel = toRel(ctx.file, root);
      if (!rel || isIgnored(rel, ignoreDirs) || !WATCH_EXT.test(rel)) return;
      const job = (hotChains.get(rel) ?? Promise.resolve())
        .then(() => hotUpdateFlow(rel, ctx.file))
        .catch((error: unknown) => {
          viteServer?.config.logger.warn(`[cursor-swarm] hot update failed for ${rel}: ${String(error)}`);
        });
      hotChains.set(rel, job);
      await job;
      if (hotChains.get(rel) === job) hotChains.delete(rel);
      return ctx.modules;
    },

    configResolved(config) {
      root = config.root;
      pageToken = `${config.server.port ?? 5173}·${config.root}`;
    },

    configureServer(server) {
      viteServer = server;
      root = server.config.root;

      void primeCache();
      server.watcher.on('all', (event, file) => {
        if (event === 'addDir' || event === 'unlinkDir') return;
        const rel = toRel(file, root);
        if (!rel || isIgnored(rel, ignoreDirs)) return;
        if (!WATCH_EXT.test(rel)) return;
        // Files inside the module graph are owned by handleHotUpdate: letting
        // the watcher also diff them would send the same ops twice.
        if (!freezeHmr && server.moduleGraph.getModulesByFile(file)?.size) return;

        if (event === 'unlink') {
          cache.delete(rel);
          return;
        }
        if (event === 'add') {
          void fs.readFile(file, 'utf8').then((text) => cache.set(rel, text)).catch(() => undefined);
          return;
        }
        scheduleDiff(rel, file);
      });

      server.httpServer?.once('listening', () => {
        server.config.logger.info(
          `[cursor-swarm] overlay injected · service ${serverUrl} · ws ${wsUrl} · hmr ${
            freezeHmr ? 'frozen' : `waits ${hmrWaitMs}ms`
          } · sw-id ${injectSwId ? 'on' : 'off'}`,
        );
      });
    },

    transformIndexHtml(html) {
      return {
        html: injectSwId ? injectSwIdsIntoHtml(html) : html,
        tags: [
          {
            tag: 'script',
            children: `window.__CURSOR_SWARM_WS__=${JSON.stringify(wsUrl)};window.__CURSOR_SWARM_PAGE__=${JSON.stringify(
              pageToken ?? '',
            )};`,
            injectTo: 'head-prepend',
          },
          {
            tag: 'script',
            // A unique query per document load keeps the virtual module from
            // being served stale while the overlay is being iterated on.
            attrs: { type: 'module', src: `${CLIENT_PUBLIC_PATH}?v=${Date.now()}` },
            injectTo: 'body',
          },
        ],
      };
    },

    resolveId(id) {
      const [clean, query = ''] = id.split('?');
      if (clean !== CLIENT_PUBLIC_PATH) return null;
      // Include the per-document query in the virtual id. Without this Vite
      // caches the bundled overlay and edits to client/*.ts never reach the
      // browser until the dev server restarts.
      const version = new URLSearchParams(query).get('v') || '0';
      return `${CLIENT_VIRTUAL_ID}-${version}`;
    },

    async load(id) {
      if (!id.startsWith(CLIENT_VIRTUAL_ID)) return null;
      return { code: await bundleClient(), map: null };
    },
  };

  async function primeCache(): Promise<void> {
    const files = await walk(root, ignoreDirs);
    await Promise.all(
      files.map(async (abs) => {
        const rel = toRel(abs, root);
        if (!rel) return;
        try {
          const text = await fs.readFile(abs, 'utf8');
          cache.set(rel, text);
        } catch {
          // ignore unreadable files
        }
      }),
    );
    if (cache.size) {
      viteServer?.config.logger.info(`[cursor-swarm] watching ${cache.size} content file(s)`);
    }
  }

  function scheduleDiff(rel: string, abs: string): void {
    const existing = timers.get(rel);
    if (existing) clearTimeout(existing);
    timers.set(
      rel,
      setTimeout(() => {
        timers.delete(rel);
        void diffAndSend(rel, abs);
      }, debounceMs),
    );
  }

  /** Watcher path (`freezeHmr`, or files outside the module graph). */
  async function diffAndSend(rel: string, abs: string): Promise<void> {
    let next: string;
    try {
      next = await fs.readFile(abs, 'utf8');
    } catch {
      return;
    }
    const prev = cache.get(rel);
    cache.set(rel, next);
    if (prev === undefined || prev === next) return;
    await deliverOps(rel, prev, next);
  }

  /** HMR path: deliver the ops, then wait for the browser to finish them. */
  async function hotUpdateFlow(rel: string, file: string): Promise<void> {
    let next: string;
    try {
      next = await fs.readFile(file, 'utf8');
    } catch {
      return;
    }
    const prev = cache.get(rel);
    if (prev === undefined) {
      cache.set(rel, next);
      return;
    }
    cache.set(rel, next);
    if (prev === next) return;

    const sent = await deliverOps(rel, prev, next);
    if (!sent || !sent.clients) return;
    const done = await waitForBatchDone(sent.batchId);
    if (!done) {
      viteServer?.config.logger.warn(
        `[cursor-swarm] ${sent.batchId} was not replayed within ${hmrWaitMs}ms · releasing HMR for ${rel}`,
      );
    }
  }

  async function deliverOps(
    rel: string,
    prev: string,
    next: string,
  ): Promise<{ batchId: string; clients: number } | null> {
    let ops: SwarmOp[];
    try {
      ops = buildOpsFromSource(rel, prev, next, 'vite');
    } catch (error) {
      viteServer?.config.logger.warn(`[cursor-swarm] could not diff ${rel}: ${String(error)}`);
      return null;
    }
    if (!ops.length) return null;

    try {
      const response = await fetch(`${serverUrl}/vite-ops`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ file: rel, source: 'vite', ops, page: pageToken ?? undefined }),
      });
      if (!response.ok) throw new Error(await response.text());
      const result = (await response.json()) as {
        batchId?: string;
        broadcast?: boolean;
        clients?: number;
      };
      warned = false;
      viteServer?.config.logger.info(
        `[cursor-swarm] ${ops.length} op(s) from ${rel} · ${
          result.broadcast ? `${result.clients || 0} browser(s)` : 'no browser attached'
        }`,
      );
      if (!result.batchId) return null;
      return { batchId: result.batchId, clients: result.clients || 0 };
    } catch (error) {
      if (!warned) {
        warned = true;
        viteServer?.config.logger.warn(
          `[cursor-swarm] local service unreachable at ${serverUrl}. Start it with "npm run server". (${String(error)})`,
        );
      }
      return null;
    }
  }

  /* ---------------------------------------------------------------- */
  /* batch:done waiter (persistent ws, role=vite)                       */
  /* ---------------------------------------------------------------- */

  function ensureViteSocket(): Promise<WebSocket> {
    if (viteSocket && viteSocket.readyState === WebSocket.OPEN) return Promise.resolve(viteSocket);
    if (viteSocketOpening) return viteSocketOpening;

    const url = new URL(wsUrl);
    url.searchParams.set('role', 'vite');
    const socket = new WebSocket(url.toString());
    viteSocket = socket;

    socket.on('message', (data) => {
      let message: unknown;
      try {
        message = JSON.parse(String(data));
      } catch {
        return;
      }
      const batchId = (message as { batchId?: string }).batchId;
      if ((message as { type?: string }).type !== 'batch:done' || !batchId) return;
      const waiter = waitingBatches.get(batchId);
      if (waiter) waiter.resolve();
    });

    const releaseAll = (): void => {
      viteSocket = null;
      viteSocketOpening = null;
      for (const waiter of waitingBatches.values()) waiter.resolve();
    };
    socket.on('close', releaseAll);
    socket.on('error', () => {
      socket.close();
    });

    viteSocketOpening = new Promise<WebSocket>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('ws connect timeout')), 2000);
      socket.once('open', () => {
        clearTimeout(timer);
        viteSocketOpening = null;
        resolve(socket);
      });
      socket.once('error', (error) => {
        clearTimeout(timer);
        viteSocketOpening = null;
        reject(error);
      });
    }).catch((error: unknown) => {
      viteServer?.config.logger.warn(`[cursor-swarm] cannot open ${wsUrl} (${String(error)})`);
      throw error;
    });

    return viteSocketOpening;
  }

  /** Resolves `true` when the browser reported the batch as fully replayed. */
  async function waitForBatchDone(batchId: string): Promise<boolean> {
    let socket: WebSocket;
    try {
      socket = await ensureViteSocket();
    } catch {
      return false;
    }
    if (socket.readyState !== WebSocket.OPEN) return false;

    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (value: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        waitingBatches.delete(batchId);
        resolve(value);
      };
      const timer = setTimeout(() => finish(false), hmrWaitMs);
      waitingBatches.set(batchId, { resolve: () => finish(true), timer });
    });
  }

  async function bundleClient(): Promise<string> {
    const entry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../client/overlay.ts');
    const key = entry;
    const existing = bundling.get(key);
    if (existing) return existing;

    const job = build({
      entryPoints: [entry],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      logLevel: 'silent',
      sourcemap: false,
    })
      .then((result) => {
        const output = result.outputFiles?.[0]?.text;
        if (!output) throw new Error('esbuild produced no client bundle');
        return output;
      })
      .finally(() => bundling.delete(key));

    bundling.set(key, job);
    return job;
  }
}

async function walk(dir: string, ignoreDirs: Set<string>, depth = 0): Promise<string[]> {
  if (depth > 6) return [];
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.') && entry.name !== '.') continue;
    if (entry.isDirectory()) {
      if (ignoreDirs.has(entry.name)) continue;
      files.push(...(await walk(path.join(dir, entry.name), ignoreDirs, depth + 1)));
    } else if (WATCH_EXT.test(entry.name)) {
      files.push(path.join(dir, entry.name));
    }
  }
  return files;
}

function toRel(file: string, root: string): string {
  return path.relative(root, file).replaceAll('\\', '/');
}

function isIgnored(rel: string, ignoreDirs: Set<string>): boolean {
  if (!rel || rel.startsWith('..')) return true;
  const parts = rel.split('/');
  return parts.some((part) => ignoreDirs.has(part));
}
