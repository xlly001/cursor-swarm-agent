import type { BatchMessage, SwarmOp } from '../shared/types.ts';
import { CURSOR_SHAPES, isCursorShape, type CursorShape } from './cursor-shapes.ts';
import { culledFrameCount } from './cursor.ts';
import { mountDemoDirector } from './demo-director.ts';
import { resolveElement } from './dom.ts';
import { stampOpSelectors, installDomIds } from './dom-ids.ts';
import { mountHud } from './hud.ts';
import { swarmLang, t } from './i18n.ts';
import { clearPointer, trackPointer } from './pointer.ts';
import { Scheduler, UnsupportedTargetError } from './scheduler.ts';
import { sfx } from './sfx.ts';
import { animateCreate, animateDelete, animateMove, animateReorder } from './structure-animator.ts';
import { animateStyle } from './style-animator.ts';
import { animateBridge, installBridgeGlobal } from './bridge.ts';
import { SwarmManager } from './swarm-manager.ts';
import { animateText } from './text-animator.ts';
import { viewport } from './viewport.ts';
import { mountWorkspace } from './work-surface.ts';

declare global {
  interface Window {
    __CURSOR_SWARM_WS__?: string;
    __CURSOR_SWARM_PAGE__?: string;
    /** Real-time code volume (lines) exposed by a page; drives the pool size. */
    __CURSOR_SWARM_CODE_VOLUME__?: number;
  __CURSOR_SWARM_AGENTS__?: number;
    __cursorSwarm?: unknown;
  }
}

injectStyles();

const cursorLayer = document.createElement('div');
cursorLayer.className = 'cs-layer';
document.body.appendChild(cursorLayer);

const fxLayer = document.createElement('div');
fxLayer.className = 'cs-fx-layer';
document.body.appendChild(fxLayer);

// Work surface sits above the page, below the cursors: rulers, selection
// box, size badge, guides and media placeholders all live here.
const workspace = mountWorkspace();

// The pool starts at MIN (8) and grows / shrinks with the backlog and the
// scroll speed; nothing below ever hard-codes a cursor count.
const manager = new SwarmManager(cursorLayer);
// The page-side half of the DOM → runtime bridge: after this, any host can call
// `window.cursorSwarmBridge.register({...})` and receive `bridge` ops.
installBridgeGlobal();
// A host page can pin the crowd with `?agents=12` (or set the global before the
// bundle boots). Without it the pool stays backlog-driven, exactly as before.
const pinnedAgents = resolveAgentCap();
if (pinnedAgents) manager.setAgentCap(pinnedAgents);

// Bottom status bar + run controls (module 09). The HUD mounts itself and is
// the only HUD: the old corner badge was removed with its styles.
const hud = mountHud();

const scheduler = new Scheduler(manager.cursors, async (task, cursor) => {
  // Scroll an off-screen target into a safe band before any task starts. A
  // missing node keeps the old behaviour: the animator reports the error.
  const targetSelector =
    task.kind === 'reorder' || task.kind === 'create' ? task.parentSelector : task.selector;

  // Bridge tasks write into a renderer the overlay cannot query (Three.js,
  // canvas, WebGL), so the page's own `set` / `call` does the writing and the
  // DOM anchor only tells the cursor where to stand. A missing anchor is not an
  // error: the cursor works from the middle of the viewport instead.
  if (task.kind === 'bridge') {
    await animateBridge(task, cursor, fxLayer);
    return;
  }

  const target = resolveElement(targetSelector);

  // A selector can never reach another document (iframe / object / embed) and
  // a light-DOM query cannot see an open shadow root either. The strategy for
  // the shadow tree is explicit, never a silent failure: the selector is looked
  // up inside every *open* shadow root once, and a hit settles the task as
  // `unsupported` with its own localized chip. Full typing support would need
  // the mirror/measurement stack to leave the document tree, so this
  // degradation is deliberate (see `docs` + module 10 stability suite).
  if (!target) {
    const shadowHit = findOpenShadowTarget(targetSelector);
    if (shadowHit) {
      markUnsupported(shadowHit, fxLayer, t('op.unsupportedShadow'));
      throw new UnsupportedTargetError(targetSelector);
    }
  }

  if (target) await viewport.ensureRectVisible(target.getBoundingClientRect(), { element: target });

  // An iframe / object / embed lives in another document: no cursor can type
  // into it. Mark the task unsupported (with a localized chip) and keep going.
  if (target && isUnsupportedTarget(target)) {
    markUnsupported(target, fxLayer);
    throw new UnsupportedTargetError(targetSelector);
  }

  if (task.kind === 'text') {
    await animateText(task, cursor, fxLayer);
    return;
  }
  if (task.kind === 'create') {
    await animateCreate(task, cursor, fxLayer);
    return;
  }
  if (task.kind === 'delete') {
    await animateDelete(task, cursor, fxLayer);
    return;
  }
  if (task.kind === 'move') {
    await animateMove(task, cursor, fxLayer);
    return;
  }
  if (task.kind === 'reorder') {
    await animateReorder(task, cursor, fxLayer);
    return;
  }
  await animateStyle(task, cursor, fxLayer);
}, reportTaskSettled);

// A spawn joins the rotation immediately (it may be idle, but it can pick up
// queued work); a retiring agent leaves it before its exit flight starts, so
// it can never be handed a task while it is flying off.
manager.onSpawn = (cursor) => scheduler.addCursor(cursor);
manager.onRetire = (cursor) => scheduler.removeCursor(cursor.id);

/**
 * Per batch, the tasks still in flight. The last one to settle releases the
 * Vite HMR gate for that batch (`client:batch-done`).
 */
const batchRemaining = new Map<string, number>();
/** Batches this page already reported, newest last (debug / e2e surface). */
const reportedBatches: string[] = [];

// Runtime id fallback: covers nodes that only exist because a framework
// rendered them after the transform already ran.
installDomIds();

/** Targets the overlay can never animate: they render another document. */
function isUnsupportedTarget(el: Element): boolean {
  return (
    el instanceof HTMLIFrameElement ||
    el instanceof HTMLObjectElement ||
    el instanceof HTMLEmbedElement
  );
}

/**
 * Last resort for a selector the light DOM cannot see: walk every *open*
 * shadow root (`Element.shadowRoot` is only non-null for `mode: 'open'`) and
 * look the selector up there. Bounded on purpose — this runs only after a
 * normal query failed, never on the happy path, and stops after
 * `MAX_SHADOW_HOSTS` hosts or 6 levels of nesting.
 */
const MAX_SHADOW_HOSTS = 4000;
const MAX_SHADOW_DEPTH = 6;

function findOpenShadowTarget(selector: string): HTMLElement | null {
  let visited = 0;
  const walk = (root: Document | ShadowRoot, depth: number): HTMLElement | null => {
    if (depth > MAX_SHADOW_DEPTH) return null;
    for (const host of Array.from(root.querySelectorAll('*'))) {
      if (visited++ > MAX_SHADOW_HOSTS) return null;
      const shadow = host.shadowRoot;
      if (!shadow) continue;
      try {
        const hit = shadow.querySelector(selector);
        if (hit instanceof HTMLElement) return hit;
      } catch {
        // Invalid selector: nothing this walk can do about it.
        return null;
      }
      const nested = walk(shadow, depth + 1);
      if (nested) return nested;
    }
    return null;
  };
  return walk(document, 0);
}

/**
 * Visible, localized "unsupported target" chip. A skipped task used to look
 * like a silent failure; this explains it in the overlay's own language.
 */
function markUnsupported(el: HTMLElement, layer: HTMLElement, label = t('op.unsupported')): void {
  const rect = el.getBoundingClientRect();
  const badge = document.createElement('div');
  badge.className = 'cs-op-badge';
  badge.setAttribute('role', 'status');
  badge.setAttribute('aria-label', label);
  badge.textContent = label;
  badge.style.borderColor = 'rgba(242,72,34,.55)';
  badge.style.background = 'rgba(38,12,8,.92)';
  badge.style.left = `${rect.left + rect.width / 2}px`;
  badge.style.top = `${rect.top}px`;
  layer.appendChild(badge);
  window.setTimeout(() => badge.remove(), 1200);
}

function reportTaskSettled(task: { batchId?: string }): void {
  const batchId = task.batchId;
  if (!batchId) return;
  const left = (batchRemaining.get(batchId) ?? 0) - 1;
  if (left > 0) {
    batchRemaining.set(batchId, left);
    return;
  }
  batchRemaining.delete(batchId);
  reportBatchDone(batchId);
}

function reportBatchDone(batchId: string): void {
  reportedBatches.push(batchId);
  if (reportedBatches.length > 50) reportedBatches.shift();
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  socket.send(JSON.stringify({ type: 'client:batch-done', batchId, at: Date.now() }));
}

const wsUrl = resolveWsUrl();
let socket: WebSocket | null = null;
let connected = false;
let attempts = 0;
let retryTimer: number | null = null;
let lastBatchId = '';

let lastFrame = performance.now();
/** Locale the action labels were painted in; a flip repaints them once. */
let lastLocale = swarmLang();

/**
 * Frame budget meter (module 13). `frameAvg` is the rolling mean of the gap
 * between two rAF callbacks — the real frame time, measured with plain
 * `performance.now()` differences so a test can sample it without Chrome's
 * profiler. `skipped` counts the cursor frames that were culled off-viewport,
 * `cursors` the live pool size.
 */
const PERF_WINDOW = 180;
const frameGaps: number[] = [];
let lastRafAt = 0;

function recordFrameBudget(now: number): void {
  if (lastRafAt > 0) {
    frameGaps.push(now - lastRafAt);
    if (frameGaps.length > PERF_WINDOW) frameGaps.shift();
  }
  lastRafAt = now;
}

function meanOf(values: number[]): number {
  if (!values.length) return 0;
  let sum = 0;
  for (const value of values) sum += value;
  return sum / values.length;
}

/** `{ frameAvg, skipped, cursors }` — the shape the perf checks read. */
function perfState(): { frameAvg: number; skipped: number; cursors: number } {
  return {
    frameAvg: round2(meanOf(frameGaps)),
    skipped: culledFrameCount(),
    cursors: manager.cursors.length,
  };
}

/**
 * Batch settle cue (module 11): the finale plays once when the queue and every
 * cursor are idle after real work, then stays silent. A new task re-arms it, so
 * each batch gets exactly one closing chord and nothing loops.
 */
let hadWork = false;
let finalePlayed = false;

function settleFinale(): void {
  if (scheduler.queuedCount() > 0 || scheduler.runningCount() > 0) {
    hadWork = true;
    finalePlayed = false;
    return;
  }
  if (!hadWork || finalePlayed) return;
  finalePlayed = true;
  sfx.finale();
}

/**
 * Queue-depth heartbeat: the service needs it to pause/resume streaming
 * producers before the page itself gets overloaded. Independent of the HUD
 * repaint so a batch storm is still reported while nothing else changes.
 */
const PROGRESS_INTERVAL_MS = 120;
let lastProgressAt = 0;
let progressSent = 0;
let progressQueued = 0;
let progressRunning = 0;

function reportProgress(now: number): void {
  if (now - lastProgressAt < PROGRESS_INTERVAL_MS) return;
  lastProgressAt = now;
  progressQueued = scheduler.queuedCount();
  progressRunning = scheduler.runningCount();
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  socket.send(JSON.stringify({ type: 'client:progress', queued: progressQueued, running: progressRunning }));
  progressSent += 1;
}

function frame(now: number): void {
  const dt = Math.min(0.05, Math.max(0.001, (now - lastFrame) / 1000));
  lastFrame = now;
  // One locale comparison per frame; a zh / en flip repaints the action lines
  // once instead of every cursor re-reading the dictionary every frame.
  const locale = swarmLang();
  if (locale !== lastLocale) {
    lastLocale = locale;
    for (const cursor of manager.cursors) cursor.refreshLabel();
  }
  for (const cursor of manager.cursors) cursor.step(now, dt, manager.cursors);
  // The pool follows the backlog and the scroll speed every frame; spawn and
  // retirement happen here, never on a timer of their own.
  manager.update({
    backlog: scheduler.queuedCount(),
    scrollVelocity: viewport.velocity,
    now,
    // A page can expose how many lines of scene/source code are live; every
    // 6 lines adds one agent (0 keeps the old behaviour unchanged).
    codeVolume: Number(window.__CURSOR_SWARM_CODE_VOLUME__ || 0),
  });
  // Re-measure every running target this frame; nothing about a selection is
  // cached, so scrolling can never leave the box behind.
  workspace.sync(scheduler.queue.filter((task) => task.status === 'running'));
  reportProgress(now);
  updateHud();
  settleFinale();
  recordFrameBudget(now);
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

/**
 * Per-frame HUD push: live agent count, the newest batch's done / total, and
 * the busy cursors for the dot strip. Reading state here (instead of inside
 * the HUD) keeps the widget a pure view.
 */
function updateHud(): void {
  const batch = scheduler.currentBatch();
  hud.update({
    connected,
    agents: manager.activeCount(),
    done: batch.done,
    total: batch.total,
    running: scheduler.runningCount(),
    queued: scheduler.queuedCount(),
    busy: manager.cursors
      .filter((cursor) => cursor.busy)
      .map((cursor) => ({ id: cursor.id, name: cursor.name, color: cursor.color })),
  });
}

window.addEventListener('resize', () => {
  const area = viewport.worldViewport();
  for (const cursor of manager.cursors) cursor.setViewport(area);
});

// Page scroll never rebuilds the cursors: it only asks them to repaint from
// their unchanged world coordinates, so they travel with the content.
viewport.subscribe(() => {
  for (const cursor of manager.cursors) cursor.repaint();
});

// Pointer tracking in *world* coordinates: the flock orbits the mouse while it
// is in the page, and the 48px avoidance needs its velocity. A pointer that
// leaves hands the flock back to the wandering centre (reference 2431-2436).
window.addEventListener('mousemove', (event) => trackPointer(event.clientX, event.clientY), {
  passive: true,
});
document.addEventListener('mouseleave', clearPointer);
window.addEventListener('blur', clearPointer);

updateHud();
connect();

/* -------------------------------------------------------------------------- */

function connect(): void {
  if (retryTimer !== null) {
    window.clearTimeout(retryTimer);
    retryTimer = null;
  }
  try {
    socket = new WebSocket(wsUrl);
  } catch {
    scheduleReconnect();
    return;
  }

  socket.onopen = () => {
    connected = true;
    attempts = 0;
    updateHud();
  };

  socket.onmessage = (event) => {
    let message: unknown;
    try {
      message = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (!isBatch(message)) return;
    lastBatchId = message.batchId;
    if (message.ops.length) {
      batchRemaining.set(message.batchId, message.ops.length);
      stampOpSelectors(message.ops.map(selectorOf));
      scheduler.enqueue(message.ops as SwarmOp[], message.batchId);
    }
    updateHud();
  };

  socket.onerror = () => {
    socket?.close();
  };

  socket.onclose = () => {
    connected = false;
    socket = null;
    updateHud();
    scheduleReconnect();
  };
}

function scheduleReconnect(): void {
  if (retryTimer !== null) return;
  attempts++;
  const delay = Math.min(8000, 500 * Math.pow(1.8, Math.min(attempts, 6)));
  retryTimer = window.setTimeout(() => {
    retryTimer = null;
    connect();
  }, delay);
}

function isBatch(value: unknown): value is BatchMessage {
  return Boolean(
    value &&
      typeof value === 'object' &&
      (value as BatchMessage).type === 'batch' &&
      Array.isArray((value as BatchMessage).ops),
  );
}

/** The node a batch op addresses, used by the runtime id fallback. */
function selectorOf(op: SwarmOp): string {
  return op.kind === 'reorder' ? op.parentSelector : op.selector;
}

/** `?agents=12` pins the pool; absent or 0 leaves growth to the backlog. */
function resolveAgentCap(): number {
  const raw = new URLSearchParams(location.search).get('agents') ?? window.__CURSOR_SWARM_AGENTS__;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function resolveWsUrl(): string {
  const query = new URLSearchParams(location.search).get('swarmWs');
  const configured = query || window.__CURSOR_SWARM_WS__;
  const raw = configured || `ws://${location.hostname || '127.0.0.1'}:4571/ws`;
  try {
    const url = new URL(raw);
    if (!url.pathname || url.pathname === '/') url.pathname = '/ws';
    // Tell the service which app this page is, so one app's edits are not
    // replayed onto every other page sharing the same local service.
    const page = window.__CURSOR_SWARM_PAGE__;
    if (page && !url.searchParams.has('page')) url.searchParams.set('page', page);
    return url.toString();
  } catch {
    return raw;
  }
}

function injectStyles(): void {
  const style = document.createElement('style');
  style.dataset.cursorSwarm = '';
  style.textContent = `
.cs-layer,.cs-fx-layer{position:fixed;inset:0;pointer-events:none;overflow:visible}
.cs-layer{z-index:2147483000}
.cs-fx-layer{z-index:2147482400}
.cs-cursor{position:fixed;left:0;top:0;pointer-events:none;will-change:transform;transition:filter .2s ease}
.cs-cursor-svg{display:block;transform-origin:5px 3.5px;transition:filter .18s ease}
.cs-cursor.is-active .cs-cursor-svg{filter:brightness(1.18)}
.cs-cursor-label{position:absolute;left:5px;top:21px;transform:translateX(-50%);padding:1px 4px 2px;border-radius:2px;
  font:600 11px/16px "Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;color:#fff;
  letter-spacing:.01em;white-space:nowrap;font-variant-numeric:tabular-nums;text-align:center;
  box-shadow:0 2px 8px rgba(0,0,0,.35);text-shadow:0 1px 2px rgba(0,0,0,.35);
  opacity:.95;pointer-events:none}
/* Action line (module 13): 9px translucent white, hidden while idle. */
.cs-cursor-name{display:block}
.cs-cursor-action{display:block;font:500 9px/11px "Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
  color:rgba(255,255,255,.62);letter-spacing:.02em;margin-top:1px}
.cs-text-mirror{animation:cs-fade-in .12s ease-out}
@keyframes cs-fade-in{from{opacity:.4}to{opacity:1}}
.cs-text-caret{position:fixed;left:0;top:0;width:2px;border-radius:1px;opacity:1;
  animation:cs-caret-blink .9s steps(1) infinite;z-index:2147482200}
@keyframes cs-caret-blink{0%,46%{opacity:1}54%,100%{opacity:.12}}
.cs-op-badge{position:fixed;left:0;top:0;transform:translate(-50%,-135%);padding:3px 8px 4px;border-radius:8px;
  border:1px solid rgba(125,211,252,.5);background:rgba(8,14,26,.9);pointer-events:none;white-space:nowrap;
  font:600 10.5px/1.3 "Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;letter-spacing:.02em;
  z-index:2147482900;backdrop-filter:blur(6px)}
/* Text-box drag ghost (module 08): 1px blue frame + "W × H" badge. */
.cs-text-ghost{position:fixed;left:0;top:0;box-sizing:border-box;border:1px solid #0D99FF;
  background:rgba(13,153,255,.06);pointer-events:none;z-index:2147482500}
.cs-text-ghost-badge,.cs-create-ghost-badge{position:absolute;left:50%;top:100%;margin-top:6px;
  transform:translateX(-50%);padding:1px 5px;border-radius:2px;background:#0D99FF;color:#fff;
  font:600 11px/16px "Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;white-space:nowrap;
  font-variant-numeric:tabular-nums;box-shadow:0 2px 8px rgba(0,0,0,.28)}
/* Create ghost (module 08): the cross cursor draws the target box first. */
.cs-create-ghost{position:fixed;left:0;top:0;box-sizing:border-box;border:1.5px solid #0D99FF;
  background:rgba(13,153,255,.1);pointer-events:none;z-index:2147482600;
  box-shadow:0 0 0 1px rgba(13,153,255,.25),0 0 14px rgba(13,153,255,.28)}
/* Delete selection (module 08): red overlay, no filter / invert on the node. */
.cs-delete-selection{position:fixed;left:0;top:0;box-sizing:border-box;pointer-events:none;
  background:rgba(242,72,34,.14);border:2px solid #F24822;border-radius:10px;z-index:2147482500;
  transform-origin:50% 50%;animation:cs-delete-pulse .17s ease-out 1}
@keyframes cs-delete-pulse{0%{transform:scale(1)}45%{transform:scale(1.014)}100%{transform:scale(1)}}
/* Text replacement selection (module 08): blue 28% fill, no blend modes. */
.cs-text-selection{position:fixed;left:0;top:0;pointer-events:none;background:#0d99ff47;
  border-radius:2px;z-index:2147482500}
@media (prefers-reduced-motion:reduce){.cs-cursor-label{opacity:.8}.cs-op-badge{display:none}}
#swarm-bench{display:grid;grid-template-columns:repeat(8,minmax(0,1fr));gap:4px 10px;
  padding:14px 18px 28px;background:rgba(8,14,26,.03);border-top:1px solid rgba(15,23,42,.08);
  font:500 12px/1.5 "Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;color:#64748b}
.cs-bench-row{margin:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
`;
document.head.appendChild(style);
}

// Debug surface used by the CLI's e2e checks and by curious humans.
Object.defineProperty(window, '__cursorSwarm', {
  configurable: true,
  value: {
    version: '0.1.0',
    getState: () => ({
      connected,
      wsUrl,
      cursorCount: manager.cursors.length,
      cursors: manager.cursors.map((cursor) => ({
        id: cursor.id,
        name: cursor.name,
        kind: cursor.kind,
        mode: cursor.mode,
        // `shape` mirrors the DOM `data-shape` the cursor element carries.
        shape: cursor.shape,
        // `x` / `y` are document coordinates; screenX/screenY are the same
        // point projected through the current scroll position.
        x: round2(cursor.x),
        y: round2(cursor.y),
        screenX: round2(cursor.screenX),
        screenY: round2(cursor.screenY),
        taskId: cursor.taskId,
        // Feel surface: press drives the svg scale, angle the rotation; both
        // are mirrored to `data-press` / `data-angle` on the cursor element.
        press: round2(cursor.press),
        angle: round2(cursor.angle),
        // Action line of the label (module 13); `null` while idle.
        action: cursor.action,
      })),
      // Pool size / growth / retirement and the last scored assignments.
      swarm: {
        ...manager.snapshot(),
        lastAssignments: scheduler.lastAssignments.slice(-40),
      },
      // Work-surface counters: rulers / selections / handles / badges /
      // guides / placeholders / drawn svg primitives.
      workspace: workspace.snapshot(),
      scroll: {
        x: round2(viewport.getGeom().sx),
        y: round2(viewport.getGeom().sy),
        epoch: viewport.scrollEpoch,
        isScrolling: viewport.isScrolling,
        velocity: Math.round(viewport.velocity * 10) / 10,
        pauses: viewport.pauses,
        // Module 12: which box owns the coordinate frame, so a test (or a human)
        // can tell an inner scroller from the window without guessing.
        scroller: viewport.scrollerId(),
        scrollerId: viewport.scrollerId(),
        inner: viewport.isInnerScroller(),
        isRoot: viewport.scrollerInfo().isRoot,
        viewportWidth: viewport.scrollerInfo().width,
        viewportHeight: viewport.scrollerInfo().height,
      },
      queue: scheduler.snapshot(),
      locks: [...scheduler.locks.keys()],
      events: scheduler.events.slice(-2000),
      lastBatchId,
      pendingBatches: [...batchRemaining.keys()],
      reportedBatches,
      sentProgress: progressSent,
      progressQueued,
      progressRunning,
      // Run controls + counters (module 09): `hud` is the widget's own view,
      // `controls` the scheduler's authoritative pacing state.
      hud: hud.snapshot(),
      controls: scheduler.getState(),
      // Audio (module 11): enabled flag, lazy-context flag and log length.
      sfx: sfx.snapshot(),
      // Frame budget + off-viewport culls (module 13).
      perf: perfState(),
    }),
    /**
     * Test-only hook: repaint one cursor with a given shape. Returns the shape
     * that is actually applied (invalid values leave the cursor untouched).
     */
    setShape: (cursorId: string, shape: string): CursorShape | null => {
      const cursor = manager.cursors.find((candidate) => candidate.id === cursorId);
      if (!cursor) return null;
      if (!isCursorShape(shape)) return cursor.shape;
      cursor.setShape(shape);
      return cursor.shape;
    },
    /** Test-only hook: advance every cursor to the next shape. */
    cycleShapes: (): CursorShape[] => {
      for (const cursor of manager.cursors) {
        const index = CURSOR_SHAPES.indexOf(cursor.shape);
        cursor.setShape(CURSOR_SHAPES[(index + 1) % CURSOR_SHAPES.length]);
      }
      return manager.cursors.map((cursor) => cursor.shape);
    },
    /**
     * Test-only hook for the swarm-scale suite: append a `#swarm-bench`
     * container with `n` visible paragraphs, each carrying a stable
     * `data-sw-id="bench-<i>"`, and return the selectors in creation order.
     */
    enqueueBench: (n: number): string[] => buildBench(n),
  },
});

document.dispatchEvent(new CustomEvent('cursor-swarm:ready'));

// Presentation layer (module 02): Intro / Replay / Go live / Tour. It only
// paints its own visuals and reads the scheduler's snapshot; the queue, the
// cursors and the page text stay untouched.
mountDemoDirector({ scheduler });

/**
 * `enqueueBench(n)` builds a stress surface inside the page (not the overlay),
 * so the scheduler has `n` distinct, real, visible targets. Rows are laid out
 * in a compact grid: once one row is scrolled into the band the whole grid is
 * visible, which keeps the pressure test about scheduling and not about
 * fighting scroll animations.
 */
function buildBench(n: number): string[] {
  const count = Number.isFinite(n) ? Math.max(0, Math.min(240, Math.floor(n))) : 0;
  let bench = document.querySelector<HTMLDivElement>('#swarm-bench');
  if (!bench) {
    bench = document.createElement('div');
    bench.id = 'swarm-bench';
    bench.className = 'cs-bench';
    bench.setAttribute('role', 'region');
    bench.setAttribute('aria-label', t('bench.aria'));
    document.body.appendChild(bench);
  }
  bench.textContent = '';
  const selectors: string[] = [];
  for (let i = 0; i < count; i++) {
    const row = document.createElement('p');
    row.className = 'cs-bench-row';
    row.dataset.swId = `bench-${i}`;
    row.textContent = `bench-${i}`;
    bench.appendChild(row);
    selectors.push(`[data-sw-id="bench-${i}"]`);
  }
  return selectors;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}
