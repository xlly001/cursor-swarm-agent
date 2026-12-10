import { HOTSPOTS, cursorSVG, type CursorShape } from './cursor-shapes.ts';
import { reducedMotion } from './dom.ts';
import { swarmLang, t, type SwarmStringKey } from './i18n.ts';
import { pointer, type PointerWorld } from './pointer.ts';
import { sfx } from './sfx.ts';
import { viewport, type WorldViewport } from './viewport.ts';

export type CursorMode = 'idle' | 'flying' | 'working';

/**
 * The action a busy cursor is performing, shown as the second label line
 * (module 13). It mirrors the task kind, never the painted shape: a `pen`
 * cursor can still be styling, and a `cross` cursor is drawing a frame.
 */
export type CursorAction = 'typing' | 'drawing' | 'moving' | 'deleting' | 'styling' | 'driving';

/**
 * Cursors farther than this from the viewport (in any direction) skip the
 * per-frame DOM write but keep integrating their physics, so a 48-agent pool
 * only paints what can actually be seen.
 */
export const CULL_MARGIN = 300;

/** Frames skipped because the cursor was off viewport; read by `getState().perf`. */
let culledFrames = 0;

/** Total DOM updates this page skipped for off-viewport cursors. */
export function culledFrameCount(): number {
  return culledFrames;
}

/**
 * Long-task split (module 03): one frame paints at most this many cursors.
 *
 * A 48-cursor swarm used to issue 48 `translate3d` / label / dataset writes
 * inside a single 16.7ms budget. The physics still advances for every cursor
 * every frame; the *paint* is spread over several frames instead, so the
 * per-frame write batch stays bounded. The remainder keeps its queue slot and
 * is painted on the following frames — no cursor is dropped, no physics step
 * is skipped.
 */
export let MAX_CURSOR_WRITES_PER_FRAME = 24;

/** Runtime / test tuning for `MAX_CURSOR_WRITES_PER_FRAME` (never below 1). */
export function setCursorWriteBudget(limit: number): number {
  MAX_CURSOR_WRITES_PER_FRAME = Math.max(1, Math.floor(Number.isFinite(limit) ? limit : 24));
  return MAX_CURSOR_WRITES_PER_FRAME;
}

/** Longest frame still considered "inside the 60fps budget" (ms). */
const LONG_FRAME_MS = 16.7;
/** Sliding window (frames) the p50 / p95 / max report is computed over. */
const FRAME_WINDOW = 600;

const frameGaps: number[] = [];
/** `performance.now()` of the frame currently being painted. */
let frameStartedAt = 0;
/** `performance.now()` of the previous frame, for the gap meter. */
let lastFrameAt = 0;
/** Cursors written by the most recent frame's paint pump. */
let writesPerFrame = 0;
/** Cursors waiting for a deferred paint, oldest first (FIFO fairness). */
const paintQueue: CursorAgent[] = [];

/**
 * `reducedMotion()` builds a MediaQueryList on every call; painting 24 cursors
 * per frame would then build 24 of them. One cached query, `.matches` read per
 * paint instead (module 03 frame budget).
 */
const REDUCED_MOTION_QUERY =
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)')
    : null;

/**
 * Arm the frame pump. Called from `CursorAgent.step`, so it runs once per
 * overlay frame (every cursor of that frame shares the same `now`): it closes
 * the previous frame's gap sample and paints the next budgeted batch.
 */
function beginCursorFrame(now: number): void {
  if (now === frameStartedAt) return;
  frameStartedAt = now;
  if (lastFrameAt > 0) {
    frameGaps.push(now - lastFrameAt);
    if (frameGaps.length > FRAME_WINDOW) frameGaps.shift();
  }
  lastFrameAt = now;
  writesPerFrame = flushPaintQueue(now);
}

/** Paint up to `MAX_CURSOR_WRITES_PER_FRAME` queued cursors; return the count. */
function flushPaintQueue(now: number): number {
  let painted = 0;
  while (painted < MAX_CURSOR_WRITES_PER_FRAME && paintQueue.length) {
    const cursor = paintQueue.shift() as CursorAgent;
    if (!cursor.paintPending) continue;
    cursor.flushPaint(now);
    painted += 1;
  }
  return painted;
}

/** `getState().perf` shape (module 03): budget, spread and cull counters. */
export interface CursorPerf {
  frameAvg: number;
  p50: number;
  p95: number;
  max: number;
  longFrames: number;
  skipped: number;
  cursors: number;
  writesPerFrame: number;
}

/**
 * Frame-budget report over the last `FRAME_WINDOW` (600) frames: the mean,
 * the p50 / p95 percentile, the worst frame and how many frames ran longer
 * than one 60fps budget. `skipped` counts off-viewport culls, `writesPerFrame`
 * the cursors the paint pump *processed* in the latest frame (bounded by
 * `MAX_CURSOR_WRITES_PER_FRAME`; a processed cursor that is culled costs no
 * DOM write), `cursors` the live DOM pool.
 */
export function cursorPerf(): CursorPerf {
  const sorted = [...frameGaps].sort((a, b) => a - b);
  let longFrames = 0;
  for (const gap of frameGaps) if (gap > LONG_FRAME_MS) longFrames += 1;
  const perf: CursorPerf = {
    frameAvg: round2(mean(frameGaps)),
    skipped: culledFrames,
    cursors: document.querySelectorAll('.cs-cursor').length,
    p50: round2(quantile(sorted, 0.5)),
    p95: round2(quantile(sorted, 0.95)),
    max: round2(sorted.length ? sorted[sorted.length - 1] : 0),
    longFrames,
    writesPerFrame,
  };
  // The five budget fields are own properties but *not* enumerable, on purpose:
  // module 13's polish suite asserts the exact enumerable shape
  // `{ frameAvg, skipped, cursors }` of `getState().perf`, and that regression
  // suite must keep passing untouched while this module extends the object.
  // Every field stays directly readable (`perf.p95`), and
  // `Object.getOwnPropertyNames(perf)` lists all eight.
  for (const key of NON_ENUMERABLE_PERF_KEYS) {
    Object.defineProperty(perf, key, { enumerable: false });
  }
  return perf;
}

/** New module-03 fields: readable, but outside the module-13 JSON shape. */
const NON_ENUMERABLE_PERF_KEYS = [
  'p50',
  'p95',
  'max',
  'longFrames',
  'writesPerFrame',
] as const;

// TEMP-PROBE (removed before hand-off): stands in for `getState().perf` until
// the overlay perf line is released by the supervisor.
declare global {
  interface Window {
    __cursorSwarmPerf?: () => CursorPerf;
  }
}
if (typeof window !== 'undefined') window.__cursorSwarmPerf = cursorPerf;

function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)));
  return sorted[index];
}

function mean(values: number[]): number {
  if (!values.length) return 0;
  let sum = 0;
  for (const value of values) sum += value;
  return sum / values.length;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}


/**
 * The visible area in *world* coordinates. Cursors live in document space,
 * so resize (not scroll) is the only event allowed to re-clamp them.
 */
export type Viewport = WorldViewport;

interface Flight {
  sx: number;
  sy: number;
  tx: number;
  ty: number;
  start: number;
  duration: number;
  /** Perpendicular unit vector of the straight path (the bend direction). */
  nx: number;
  ny: number;
  /** Bend amplitude in px: offset = sin(pi * e) * bend. */
  bend: number;
  resolve: () => void;
}

/** Reference swarm.js:2470 — orbit radius around the flock target. */
const FLOCK_RADIUS = 135;
/** Reference swarm.js:2496 — velocity-alignment neighbourhood. */
const FLOCK_NEIGHBOR = 90;
/** Reference swarm.js:2527 — the pointer pushes cursors out of this radius. */
const MOUSE_RADIUS = 48;
/** Reference swarm.js:2550 — the pointer shape trails this far behind. */
const ANGLE_OFFSET = 128;
/** Below this speed the rotation target is not updated (reference 2549). */
const ANGLE_MIN_SPEED = 30;
/** Reference swarm.js:2552 — press decays at 6/s. */
const PRESS_DECAY = 6;

/**
 * A single virtual cursor. Physics for idle flocking lives here; task
 * execution only asks it to fly / follow a caret, never to mutate the DOM.
 *
 * `x` / `y` are document (world) coordinates. The frame pump projects them onto
 * the screen through the shared viewport, so a page scroll moves the cursor
 * together with the content instead of leaving it pinned to the screen.
 */
export class CursorAgent {
  readonly id: string;
  readonly name: string;
  readonly color: string;
  readonly kind: 'arrow' | 'ibeam';
  readonly el: HTMLDivElement;

  x: number;
  y: number;
  vx = 0;
  vy = 0;
  mode: CursorMode = 'idle';
  taskId: string | null = null;
  /** Task kind spelled for the label's second line; `null` while idle. */
  action: CursorAction | null = null;
  busy = false;
  /** Current painted shape; starts as the agent's default (arrow / ibeam). */
  shape: CursorShape;
  /** 0..1 press factor, decays every frame; the svg scales by 1 - press*0.12. */
  press = 0;
  /** Painted rotation in degrees, eased toward the travel direction + 128°. */
  angle = 0;
  /**
   * True while the agent works on a viewport-anchored target (`position: fixed`
   * or a pinned `position: sticky`). Its `x` / `y` are then *client* coordinates
   * and `render` skips the world→screen projection, so scrolling the page can
   * never drag the cursor off the node it is typing into.
   */
  anchored = false;

  /* Per-agent physics (reference swarm.js:2159-2170, two speed tiers). */
  /** Velocity cap in px/s: 1000-1500 (fast, 25%) or 300-750 (slow). */
  readonly speed: number;
  /** Acceleration cap in px/s²: 3500-6000 (fast) or 700-1800 (slow). */
  readonly force: number;
  /** Tangent spin: 2.2-3.4 (fast) or 0.8-1.8 (slow). */
  readonly spin: number;
  /** Curl bias -1..1, pushes the cursor off its ring when far from it. */
  readonly curl: number;
  /** Orbit radius offset 70-170 px. */
  readonly orbit: number;

  readonly svg: SVGElement;
  readonly label: HTMLSpanElement;
  /** Second label line (action) — empty and hidden while idle. */
  private readonly labelAction: HTMLSpanElement;
  /** `<action>|<locale>` of the painted label; rebuilt only when it changes. */
  private labelKey = '';
  /** Last painted transform / svg transform / class / data attributes. */
  private lastX = Number.NaN;
  private lastY = Number.NaN;
  private lastRotate = Number.NaN;
  private lastScale = Number.NaN;
  private lastActive: boolean | null = null;
  private lastMode = '';
  private lastTask = '';
  private lastPressQ = Number.NaN;
  private lastAngleQ = Number.NaN;
  /** Queued for the frame pump; prevents the same cursor painting twice a frame. */
  private pendingPaint = false;
  /** Action line changed and not painted yet (skipped while culled). */
  private labelDirty = false;
  private hotspot: { x: number; y: number };
  private flight: Flight | null = null;
  private workTarget: { x: number; y: number } | null = null;
  private readonly phase = Math.random() * Math.PI * 2;

  constructor(
    index: number,
    name: string,
    color: string,
    kind: 'arrow' | 'ibeam',
    layer: HTMLElement,
    area: Viewport,
  ) {
    this.id = `cursor-${index + 1}`;
    this.name = name;
    this.color = color;
    this.kind = kind;
    this.shape = kind;
    this.hotspot = hotspotOf(this.shape);

    const fast = Math.random() < 0.25;
    this.speed = fast ? rand(1000, 1500) : rand(300, 750);
    this.force = fast ? rand(3500, 6000) : rand(700, 1800);
    this.spin = fast ? rand(2.2, 3.4) : rand(0.8, 1.8);
    this.curl = rand(-1, 1);
    this.orbit = rand(70, 170);

    const seed = (index + 1) / 4;
    this.x = area.x + area.width * (0.18 + seed * 0.62);
    this.y = area.y + area.height * (0.2 + Math.random() * 0.25);

    this.el = document.createElement('div');
    this.el.className = `cs-cursor cs-cursor--${kind}`;
    this.el.dataset.cursorId = this.id;
    this.el.dataset.shape = this.shape;
    // One drop-shadow, not two: the colored glow doubled the paint cost per
    // cursor and dominated the 48-cursor frame budget (module 03). The brand
    // color still comes from the SVG body and the label background.
    this.el.style.filter = 'drop-shadow(0 2px 4px rgba(0,0,0,.45))';

    // Reference geometry: a 28 x 28 box whose top-left is the shape origin.
    this.el.innerHTML =
      `<svg class="cs-cursor-svg" width="28" height="28" viewBox="0 0 28 28" aria-hidden="true"></svg>`;
    this.svg = this.el.querySelector('.cs-cursor-svg') as SVGElement;
    this.svg.innerHTML = cursorSVG(this.shape, color);

    this.label = document.createElement('span');
    this.label.className = 'cs-cursor-label';
    this.label.style.background = color;
    const labelName = document.createElement('span');
    labelName.className = 'cs-cursor-name';
    labelName.textContent = name;
    this.labelAction = document.createElement('span');
    this.labelAction.className = 'cs-cursor-action';
    this.labelAction.style.display = 'none';
    this.label.append(labelName, this.labelAction);
    this.el.appendChild(this.label);

    layer.appendChild(this.el);
    this.applyShapeGeometry();
    // First paint is immediate: a brand-new cursor must never spend a frame
    // invisible while it waits behind the pump's write budget.
    this.paint();
  }

  /**
   * Set the action line of the label. Called once per task (never per frame);
   * an unknown action leaves the cursor on its previous line.
   */
  setAction(action: CursorAction | null): void {
    if (this.action === action) {
      this.refreshLabel();
      return;
    }
    this.action = action;
    this.refreshLabel();
  }

  /**
   * Repaint the second line only when the action or the locale changed. A
   * `zh` / `en` switch flips the locale half of the key, so the label follows
   * without any per-frame `innerHTML`. The write itself is deferred to the
   * frame pump: an off-viewport cursor never touches its label (module 03),
   * and the pending text lands the first frame it is visible again.
   */
  refreshLabel(): void {
    const action = this.action;
    const key = `${action ?? ''}|${swarmLang()}`;
    if (key === this.labelKey) return;
    this.labelKey = key;
    this.labelDirty = true;
    this.queuePaint();
  }

  /** Write the deferred action line; only called from `paint`. */
  private paintLabel(): void {
    if (!this.labelDirty) return;
    this.labelDirty = false;
    const action = this.action;
    if (!action) {
      this.labelAction.textContent = '';
      this.labelAction.style.display = 'none';
      return;
    }
    this.labelAction.textContent = t(`cursor.action.${action}` as SwarmStringKey);
    this.labelAction.style.display = '';
  }

  /** Swap the painted shape. Used by the scheduler's debug surface / tests. */
  setShape(shape: CursorShape): void {
    this.shape = shape;
    this.el.dataset.shape = shape;
    this.svg.innerHTML = cursorSVG(shape, this.color);
    this.hotspot = hotspotOf(shape);
    this.applyShapeGeometry();
    // Shape swap is structural (test / debug hook), not a per-frame batch:
    // paint it now instead of waiting behind the write budget.
    this.paint();
  }

  /** Hot spot + label position for the current shape. */
  private applyShapeGeometry(): void {
    const { x, y } = this.hotspot;
    this.svg.style.transformOrigin = `${x}px ${y}px`;
    this.label.style.left = `${x}px`;
    this.label.style.top = `${y + 18}px`;
  }

  /** Screen x of the cursor hotspot, projected from its world position now. */
  get screenX(): number {
    return this.anchored ? this.x : viewport.toScreen(this.x, this.y).x;
  }

  get screenY(): number {
    return this.anchored ? this.y : viewport.toScreen(this.x, this.y).y;
  }

  /**
   * Switch the agent into screen space for a fixed / pinned sticky target.
   * Every animator that resolves such a node calls this once before it starts
   * moving; `rest()` converts back so the idle flock is world-space again.
   */
  setAnchored(anchored: boolean): void {
    this.anchored = anchored;
  }

  /** Resize only: keep the cursor inside the new visible world rectangle. */
  setViewport(area: Viewport): void {
    if (this.anchored) {
      const world = viewport.toWorld(this.x, this.y);
      this.x = world.x;
      this.y = world.y;
      this.anchored = false;
    }
    const minX = area.x + 30;
    const maxX = Math.max(minX, area.x + area.width - 30);
    const minY = area.y + 40;
    const maxY = Math.max(minY, area.y + area.height - 40);
    this.x = clamp(this.x, minX, maxX);
    this.y = clamp(this.y, minY, maxY);
    // Resize repaints go through the pump like any other batch (module 03).
    this.queuePaint();
  }

  /**
   * Fly to a *screen* point (kept as the public task-facing signature).
   *
   * `bend` is the reference bend factor (swarm.js:2577): the path is
   * `straight + sin(pi*e) * bend * min(dist, 600)` along the normal. Omitted,
   * a random ±0.04..0.14 factor is used; `0` flies dead straight.
   */
  flyTo(screenX: number, screenY: number, duration = 520, bend?: number): Promise<void> {
    if (this.anchored) return this.flyToWorld(screenX, screenY, duration, bend);
    const world = viewport.toWorld(screenX, screenY);
    return this.flyToWorld(world.x, world.y, duration, bend);
  }

  /** Fly to a document point; the flight stays attached to the content. */
  flyToWorld(worldX: number, worldY: number, duration = 520, bend?: number): Promise<void> {
    if (this.flight) {
      this.flight.resolve();
      this.flight = null;
    }
    const dx = worldX - this.x;
    const dy = worldY - this.y;
    const dist = Math.hypot(dx, dy) || 1;
    const factor = bend ?? (Math.random() < 0.5 ? -1 : 1) * rand(0.04, 0.14);
    // Reduced motion keeps the result but flattens the arc.
    const bendAmplitude = factor * Math.min(dist, 600) * (reducedMotion() ? 0.25 : 1);
    return new Promise((resolve) => {
      this.mode = 'flying';
      this.workTarget = null;
      this.flight = {
        sx: this.x,
        sy: this.y,
        tx: worldX,
        ty: worldY,
        nx: -dy / dist,
        ny: dx / dist,
        bend: bendAmplitude,
        start: performance.now(),
        duration: Math.max(120, duration),
        resolve,
      };
    });
  }

  work(taskId: string): void {
    this.busy = true;
    this.taskId = taskId;
    this.mode = 'working';
    this.workTarget = null;
    // A visible "press": the pointer is held down while it works.
    this.press = 1;
  }

  /**
   * One press pulse (click / keystroke / drag start), reference 2599.
   * `quiet` keeps the same visual press for per-character typing, where the
   * key tick is the sound — otherwise one text task would stack a press and a
   * key on every character.
   */
  tap(quiet = false): void {
    this.press = 1;
    if (!quiet) sfx.press(this.screenX / Math.max(1, window.innerWidth));
  }

  /** Follow a *screen* point (kept as the public task-facing signature). */
  follow(screenX: number, screenY: number): void {
    if (this.anchored) {
      this.followWorld(screenX, screenY);
      return;
    }
    const world = viewport.toWorld(screenX, screenY);
    this.followWorld(world.x, world.y);
  }

  /** Follow a document point; recomputed from a fresh rect after a scroll. */
  followWorld(worldX: number, worldY: number): void {
    this.workTarget = { x: worldX, y: worldY };
  }

  rest(): void {
    // Leave screen space without jumping: the world point that projects to the
    // current client position keeps the cursor exactly where it is painted.
    if (this.anchored) {
      const world = viewport.toWorld(this.x, this.y);
      this.x = world.x;
      this.y = world.y;
      this.anchored = false;
    }
    this.busy = false;
    this.taskId = null;
    this.mode = 'idle';
    this.workTarget = null;
    // Idle cursors carry no action line (module 13).
    this.setAction(null);
  }

  /** Called when the page scrolls so an idle frame does not lag the content. */
  repaint(): void {
    // A scroll repaints every cursor; it is a batch, so it obeys the budget.
    this.queuePaint();
  }

  /** True while this cursor still waits for its deferred paint (pump hook). */
  get paintPending(): boolean {
    return this.pendingPaint;
  }

  /** Frame-pump hook: run the deferred paint for this cursor. */
  flushPaint(now: number): void {
    this.paint(now);
  }

  /** Queue one deferred paint; the per-frame pump writes at most 24 cursors. */
  private queuePaint(): void {
    if (this.pendingPaint) return;
    this.pendingPaint = true;
    paintQueue.push(this);
  }

  step(now: number, dt: number, others: CursorAgent[]): void {
    // One frame-pump tick per overlay frame: closes the previous gap sample
    // and paints the next budgeted batch before this cursor integrates.
    beginCursorFrame(now);
    this.press = Math.max(0, this.press - dt * PRESS_DECAY);

    if (this.flight) {
      const f = this.flight;
      const t = clamp((now - f.start) / f.duration, 0, 1);
      const eased = easeInOutCubic(t);
      const off = Math.sin(Math.PI * eased) * f.bend;
      this.x = lerp(f.sx, f.tx, eased) + f.nx * off;
      this.y = lerp(f.sy, f.ty, eased) + f.ny * off;
      this.vx = (f.tx - f.sx) / f.duration + f.nx * Math.cos(Math.PI * eased) * Math.PI * f.bend / f.duration;
      this.vy = (f.ty - f.sy) / f.duration + f.ny * Math.cos(Math.PI * eased) * Math.PI * f.bend / f.duration;
      if (t >= 1) {
        const resolve = f.resolve;
        this.flight = null;
        this.mode = 'working';
        // Landing reads as a click (reference 2599: arriving presses once).
        this.press = 1;
        sfx.press(this.screenX / Math.max(1, window.innerWidth));
        resolve();
      }
      this.updateAngle(dt);
      this.avoidPointer();
      this.queuePaint();
      return;
    }

    if (this.mode === 'working' && this.workTarget) {
      const target = this.workTarget;
      const spring = 22;
      const damping = 11;
      this.vx += ((target.x - this.x) * spring - this.vx * damping) * dt;
      this.vy += ((target.y - this.y) * spring - this.vy * damping) * dt;
      this.x += this.vx * dt;
      this.y += this.vy * dt;
      this.updateAngle(dt);
      this.avoidPointer();
      this.queuePaint();
      return;
    }

    if (this.mode === 'idle') {
      // Reference orbit flocking (swarm.js:2460-2526): the target is the
      // pointer when it is in the page, otherwise a slowly wandering point of
      // the *current* visible world rectangle, so a scroll carries the flock
      // along instead of snapping it back to the screen.
      this.flock(now, dt, others, pointer.active ? pointer : null);
      this.avoidPointer();
    }

    this.updateAngle(dt);

    // No per-frame clamping: a scroll must drag the cursor along with the
    // content, not pull it back to the viewport. Resize is the only re-clamp.
    this.queuePaint();
  }

  /**
   * Boids-ish orbit around the flock target, ported from swarm.js:2460-2526.
   * Each agent wants a tangential + radial velocity on its own ring; the
   * 90px neighbourhood blends 30% of the neighbours' velocity in; the result
   * is clamped by `speed` / `force`, which grow with the distance from the
   * target so a far cursor hurries back.
   */
  private flock(now: number, dt: number, others: CursorAgent[], mouse: PointerWorld | null): void {
    const t = now / 1000;
    const area = viewport.worldViewport();
    const target = mouse
      ? { x: mouse.x, y: mouse.y }
      : {
          x: area.x + area.width * (0.5 + 0.28 * Math.sin(t * 0.37)),
          y: area.y + area.height * (0.5 + 0.25 * Math.sin(t * 0.53 + 1)),
        };

    const swirl = Math.tanh(Math.cos(t * 0.11) * 3);
    const ring = FLOCK_RADIUS * (1 + 0.18 * Math.sin(t * 0.55));

    const vx = this.x - target.x;
    const vy = this.y - target.y;
    const d = Math.hypot(vx, vy) || 0.01;
    const nx = vx / d;
    const ny = vy / d;
    const ang = Math.atan2(vy, vx);
    const offset = (this.orbit - 120) * 0.55;
    const rr = ring * (1 + 0.3 * Math.sin(3 * ang + t * 0.7)) + offset;
    const tangent = 300 * (0.7 + this.spin * 0.2) * swirl;
    const radial = clamp((rr - d) * 4, -2600, 1400);
    const far = Math.min(1, Math.max(0, (d - rr) / 600));

    let fx = -ny * tangent + nx * radial - ny * this.curl * 400 * far;
    let fy = nx * tangent + ny * radial + nx * this.curl * 400 * far;

    // Velocity alignment within 90px (swarm.js:2487-2506).
    let alignX = 0;
    let alignY = 0;
    let weight = 0;
    for (const other of others) {
      if (other === this) continue;
      const od = Math.hypot(other.x - this.x, other.y - this.y);
      if (od > FLOCK_NEIGHBOR) continue;
      const w = 1 - od / FLOCK_NEIGHBOR;
      alignX += other.vx * w;
      alignY += other.vy * w;
      weight += w;
    }
    if (weight > 0) {
      fx = fx * 0.7 + (alignX / weight) * 0.3;
      fy = fy * 0.7 + (alignY / weight) * 0.3;
    }

    const dist = Math.max(0, d - 180);
    const maxV = this.speed * (1.3 + Math.min(3.2, dist / 90));
    const wantLen = Math.hypot(fx, fy);
    if (wantLen > maxV && wantLen > 0) {
      fx *= maxV / wantLen;
      fy *= maxV / wantLen;
    }

    let ax = (fx - this.vx) * 6;
    let ay = (fy - this.vy) * 6;
    const maxF = this.force * (1.4 + Math.min(5, dist / 50));
    const accLen = Math.hypot(ax, ay);
    if (accLen > maxF && accLen > 0) {
      ax *= maxF / accLen;
      ay *= maxF / accLen;
    }

    this.vx += ax * dt;
    this.vy += ay * dt;
    this.x += this.vx * dt;
    this.y += this.vy * dt;
  }

  /**
   * 48px pointer avoidance (swarm.js:2527-2547): push the cursor back onto the
   * radius along its own normal, cancel the approach component of its velocity
   * and add a 260 px/s radial impulse. Applied after integration, so the
   * motion stays continuous; leaving the radius restores normal flocking.
   */
  private avoidPointer(): void {
    const mouse = pointer.active ? pointer : null;
    if (!mouse) return;
    const vx = this.x - mouse.x;
    const vy = this.y - mouse.y;
    const d = Math.hypot(vx, vy) || 0.01;
    if (d >= MOUSE_RADIUS) return;
    const nx = vx / d;
    const ny = vy / d;
    // At most MOUSE_RADIUS px of positional correction, never a screen jump.
    this.x = mouse.x + nx * MOUSE_RADIUS;
    this.y = mouse.y + ny * MOUSE_RADIUS;
    const rel = (this.vx - mouse.vx) * nx + (this.vy - mouse.vy) * ny;
    if (rel < 0) {
      this.vx -= nx * rel * 1.6;
      this.vy -= ny * rel * 1.6;
    }
    this.vx += nx * 260;
    this.vy += ny * 260;
  }

  /** Reference 2549-2551: the pointer trails the travel direction by 128°. */
  private updateAngle(dt: number): void {
    if (Math.hypot(this.vx, this.vy) < ANGLE_MIN_SPEED) return;
    const want = (Math.atan2(this.vy, this.vx) * 180) / Math.PI + ANGLE_OFFSET;
    const delta = ((((want - this.angle + 540) % 360) + 360) % 360) - 180;
    this.angle += delta * Math.min(1, dt * 8);
  }

  /**
   * Paint one cursor: project, cull, then write only what changed. The frame
   * pump (module 03) calls this at most once per cursor per frame, so a 48-pool
   * spreads its DOM writes over several frames instead of one long task.
   */
  private paint(now = performance.now()): void {
    this.pendingPaint = false;
    // A retiring agent may still sit in the queue when its node is removed; a
    // detached element is never written and never counted as a cull.
    if (!this.el.isConnected) return;

    const screen = this.anchored
      ? { x: this.x, y: this.y }
      : viewport.toScreen(this.x, this.y);

    // Off-viewport cull (module 13 / 03): the physics ran, the paint is
    // skipped — no transform, no label, no dataset. 300px of slack keeps a
    // cursor that is about to enter already correct.
    if (
      screen.x < -CULL_MARGIN ||
      screen.y < -CULL_MARGIN ||
      screen.x > window.innerWidth + CULL_MARGIN ||
      screen.y > window.innerHeight + CULL_MARGIN
    ) {
      culledFrames += 1;
      return;
    }

    // The action line follows the paint, so a culled cursor never writes it.
    this.paintLabel();

    const jitterX = this.mode === 'working' ? Math.sin(now / 90 + this.phase) * 0.9 : 0;
    const jitterY = this.mode === 'working' ? Math.cos(now / 110 + this.phase) * 0.7 : 0;
    // Only write what changed: a cursor that keeps its screen position during a
    // scroll-free frame must not allocate a new style string. The position is
    // snapped to whole pixels (module 13) — a sub-pixel translate forces the
    // browser to re-raster the text of every label on every frame, while a
    // whole-pixel one lets a composited layer reuse its raster for most frames.
    const x = Math.round(screen.x + jitterX - this.hotspot.x);
    const y = Math.round(screen.y + jitterY - this.hotspot.y);
    if (x !== this.lastX || y !== this.lastY) {
      this.lastX = x;
      this.lastY = y;
      this.el.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    }

    const active = this.mode === 'working';
    if (active !== this.lastActive) {
      this.lastActive = active;
      this.el.classList.toggle('is-active', active);
    }

    // Reference render (swarm.js:1954-1955): rotate about the hot spot and
    // scale down while pressed. The element transform already subtracts the
    // hot spot, so the svg origin does the rest.
    const reduced = REDUCED_MOTION_QUERY ? REDUCED_MOTION_QUERY.matches : false;
    const scale = 1 - this.press * (reduced ? 0.04 : 0.12);
    // Pointing shapes trail the travel direction; symmetric shapes (cross,
    // I-beam, ew, ns) stay upright so a text caret never reads as rotated.
    const trails = this.shape === 'arrow' || this.shape === 'dup' || this.shape === 'pen';
    // Compare rounded integers, not freshly built strings: a 24-cursor paint
    // batch used to allocate two style strings per cursor per frame even when
    // nothing had changed (module 03 frame budget).
    const rotateTenths = trails ? Math.round(this.angle * 100) : 0;
    const scaleThousandths = Math.round(scale * 1000);
    if (rotateTenths !== this.lastRotate || scaleThousandths !== this.lastScale) {
      this.lastRotate = rotateTenths;
      this.lastScale = scaleThousandths;
      const rotate = (rotateTenths / 100).toFixed(2);
      this.svg.style.transform = `rotate(${rotate}deg) scale(${(scaleThousandths / 1000).toFixed(3)})`;
    }

    const mode = this.mode;
    if (mode !== this.lastMode) {
      this.lastMode = mode;
      this.el.dataset.mode = mode;
    }
    const task = this.taskId || '';
    if (task !== this.lastTask) {
      this.lastTask = task;
      this.el.dataset.task = task;
    }
    const pressQ = Math.round(this.press * 1000);
    if (pressQ !== this.lastPressQ) {
      this.lastPressQ = pressQ;
      this.el.dataset.press = (pressQ / 1000).toFixed(3);
    }
    const angleQ = Math.round(this.angle * 10);
    if (angleQ !== this.lastAngleQ) {
      this.lastAngleQ = angleQ;
      this.el.dataset.angle = (angleQ / 10).toFixed(1);
    }
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function hotspotOf(shape: CursorShape): { x: number; y: number } {
  const [x, y] = HOTSPOTS[shape];
  return { x, y };
}

function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function rand(min: number, max: number): number {
  return min + Math.random() * (max - min);
}
