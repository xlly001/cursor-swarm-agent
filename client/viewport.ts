/**
 * ViewportCoordinator — one scroll coordinate frame for the whole overlay.
 *
 * The page is the source of truth: cursors store *world* (document) coordinates,
 * the text mirror and caret are painted from a *fresh* client rect every frame a
 * scroll can be observed, and tasks that target an off-screen node first scroll
 * it into a safe band. The reference implementation does the same through its
 * `geom()` / `fromViewport()` / `scr()` trio; this is the same contract, kept
 * dependency free and platform free.
 *
 * Module 12 widens that frame:
 * - the active scrolling box is the document scroller when it can scroll,
 *   otherwise the largest visible `overflow: auto|scroll|overlay` container
 *   (reference swarm.js:1553-1577);
 * - `ensureRectVisible` moves the scrolling box on *both* axes, and for a
 *   target inside nested scrollers it first moves the nearest container that
 *   can absorb the delta, then the one above it;
 * - `position: fixed` / pinned `position: sticky` targets do not travel with
 *   the scroll, so they are measured in *viewport* coordinates instead of world
 *   coordinates (`isViewportAnchored`). Without that branch a scroll would drag
 *   the mirror / caret off the node it is supposed to sit on.
 */

export interface ViewportGeom {
  /** Screen offset of the scrolling box content origin. */
  ox: number;
  oy: number;
  /** Current scroll offsets of the scrolling box. */
  sx: number;
  sy: number;
  /** Visible size of the scrolling box. */
  vw: number;
  vh: number;
}

export interface WorldPoint {
  x: number;
  y: number;
}

export interface WorldRect {
  x: number;
  y: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
  /**
   * True when the rect was measured for a viewport-anchored (fixed / pinned
   * sticky) node: x/y are then *client* coordinates and must not be projected
   * through the scrolling box again.
   */
  anchored?: boolean;
}

/** The visible area expressed in world coordinates. */
export interface WorldViewport {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ViewportState {
  geom: ViewportGeom;
  epoch: number;
  isScrolling: boolean;
  velocity: number;
}

export interface EnsureRectOptions {
  /** Keep this much of the viewport free above and below the target. */
  margin?: number;
  /** Ease duration; ignored under `prefers-reduced-motion`. */
  duration?: number;
  /**
   * Node the rect belongs to. It lets `ensureRectVisible` scroll the nested
   * boxes that actually hold the node (not just the page scroller) and skip
   * fixed / pinned sticky nodes, which no scroll can move.
   */
  element?: Element | null;
}

/** Debug view of the active scrolling box (`getState().scroll`). */
export interface ScrollerInfo {
  /** `window` for the document scroller, otherwise `#id` / `.class` / tag. */
  id: string;
  /** True when the active scroller is an inner container, not the document. */
  inner: boolean;
  isRoot: boolean;
  /** `vw × vh` of the active box. */
  width: number;
  height: number;
}

interface ScrollBox {
  el: HTMLElement;
  /** Client coordinates of the content origin (rect + border). */
  left: number;
  top: number;
  vw: number;
  vh: number;
}

interface ScrollMove {
  /** `null` means the window (document scroller). */
  target: HTMLElement | null;
  axis: 'x' | 'y';
  from: number;
  to: number;
}

type ViewportListener = (state: ViewportState) => void;

const SCROLL_IDLE_MS = 120;
const MAX_VELOCITY = 5000;
/** DOM changes may re-target the scroller, but never more than ~3 scans/s. */
const SCROLLER_RESCAN_MS = 300;
const SCROLL_OVERFLOW_RE = /(auto|scroll|overlay)/;
/** The overlay's own chrome must never be picked as the page scroller. */
const OVERLAY_CHROME_SELECTOR = '.cs-layer, .cs-fx-layer, .cs-work-surface, .cs-hud, .cs-cursor';

export class ViewportCoordinator {
  /** Bumped on every real scroll of the active scroller. */
  scrollEpoch = 0;
  /** True from the first scroll signal until `SCROLL_IDLE_MS` after the last. */
  isScrolling = false;
  /** Vertical scroll speed in px/s, exponentially decaying. */
  velocity = 0;
  /** How many times a running text animation had to pause for a scroll. */
  pauses = 0;

  private scroller: Element = document.documentElement;
  private isRoot = true;
  private readonly listeners = new Set<ViewportListener>();
  private readonly idleWaiters: Array<() => void> = [];
  private idleTimer: number | null = null;
  private decayFrame: number | null = null;
  private decayLast = 0;
  private lastSx = 0;
  private lastSy = 0;
  private lastEventAt = 0;
  private programmatic = false;
  private started = false;
  /** `performance.now()` of the last full scroller scan. */
  private lastScanAt = -Infinity;
  /** The target that currently carries the direct (non-capturing) listener. */
  private boundScroller: EventTarget | null = null;

  constructor() {
    this.start();
  }

  start(): void {
    if (this.started || typeof window === 'undefined') return;
    this.started = true;
    this.detectScroller(true);
    this.bindScrollerScroll();
    const geom = this.getGeom();
    this.lastSx = geom.sx;
    this.lastSy = geom.sy;
    // Capture on `window` so a scroll inside any nested container is observed
    // even though scroll events do not bubble; the active scroller also gets a
    // direct passive listener, exactly like the reference (`bind`, 3602-3605).
    window.addEventListener('scroll', this.onScroll, { passive: true, capture: true });
    window.addEventListener('resize', this.onResize, { passive: true });
  }

  /**
   * Prefer the document scroller; if the page itself cannot scroll, fall back
   * to the largest visible `overflow: auto|scroll|overlay` container
   * (reference swarm.js:1553-1577).
   *
   * Detection is throttled (`SCROLLER_RESCAN_MS`) so DOM churn can re-target it
   * without a full scan on every frame. `ensureRectVisible` calls it right
   * before it needs the frame, which is the "on demand" half of the contract.
   */
  detectScroller(force = false): Element {
    if (typeof window === 'undefined' || typeof document === 'undefined') return this.scroller;
    const now = performance.now();
    const stale = !this.scroller || !this.scroller.isConnected;
    if (!force && !stale && now - this.lastScanAt < SCROLLER_RESCAN_MS) return this.scroller;
    this.lastScanAt = now;

    const se = document.scrollingElement || document.documentElement;
    const vh = window.innerHeight || 0;
    let scroller: Element = se;
    let isRoot = true;

    if (!se || se.scrollHeight <= vh + 4) {
      const best = this.largestScrollBox(vh);
      if (best) {
        scroller = best;
        isRoot = false;
      }
    }

    const changed = scroller !== this.scroller || isRoot !== this.isRoot;
    this.scroller = scroller;
    this.isRoot = isRoot;
    if (changed) {
      this.bindScrollerScroll();
      // Re-base the scroll memory: the new box starts at its own offset, and a
      // difference against the old box would read as a huge phantom velocity.
      const geom = this.getGeom();
      this.lastSx = geom.sx;
      this.lastSy = geom.sy;
    }
    return scroller;
  }

  getGeom(): ViewportGeom {
    if (typeof window === 'undefined') {
      return { ox: 0, oy: 0, sx: 0, sy: 0, vw: 1280, vh: 800 };
    }
    if (!this.scroller || !this.scroller.isConnected) this.detectScroller(true);

    if (this.isRoot || !(this.scroller instanceof HTMLElement)) {
      return {
        ox: 0,
        oy: 0,
        sx: window.scrollX || 0,
        sy: window.scrollY || 0,
        vw: document.documentElement.clientWidth || window.innerWidth || 1280,
        vh: window.innerHeight || 800,
      };
    }

    const scroller = this.scroller;
    const rect = scroller.getBoundingClientRect();
    return {
      ox: rect.left + scroller.clientLeft,
      oy: rect.top + scroller.clientTop,
      sx: scroller.scrollLeft,
      sy: scroller.scrollTop,
      vw: scroller.clientWidth,
      vh: scroller.clientHeight,
    };
  }

  /** `window` when the document scrolls, else the container's `#id` / `.class`. */
  scrollerId(): string {
    if (this.isRoot || !(this.scroller instanceof HTMLElement)) return 'window';
    const el = this.scroller;
    if (el.id) return `#${el.id}`;
    const first = typeof el.className === 'string' ? el.className.trim().split(/\s+/)[0] : '';
    return first ? `.${first}` : el.tagName.toLowerCase();
  }

  /** True when the active scroller is a nested container instead of the page. */
  isInnerScroller(): boolean {
    return !this.isRoot;
  }

  scrollerInfo(): ScrollerInfo {
    const geom = this.getGeom();
    return {
      id: this.scrollerId(),
      inner: !this.isRoot,
      isRoot: this.isRoot,
      width: Math.round(geom.vw),
      height: Math.round(geom.vh),
    };
  }

  toWorld(clientX: number, clientY: number): WorldPoint {
    const geom = this.getGeom();
    return { x: clientX - geom.ox + geom.sx, y: clientY - geom.oy + geom.sy };
  }

  toScreen(worldX: number, worldY: number): WorldPoint {
    const geom = this.getGeom();
    return { x: worldX - geom.sx + geom.ox, y: worldY - geom.sy + geom.oy };
  }

  /**
   * Convert a client point for a specific node. A fixed / pinned sticky node
   * stays in *client* space: adding the scroll offset would make it drift as
   * soon as the page scrolls.
   */
  pointToWorld(clientX: number, clientY: number, el?: Element | null): WorldPoint {
    if (el && this.isViewportAnchored(el)) return { x: clientX, y: clientY };
    return this.toWorld(clientX, clientY);
  }

  /** The world point for a viewport-anchored cursor (identity on purpose). */
  pointToScreen(worldX: number, worldY: number, anchored: boolean): WorldPoint {
    return anchored ? { x: worldX, y: worldY } : this.toScreen(worldX, worldY);
  }

  /**
   * Rect in document coordinates. Pass the geom captured next to the
   * measurement when the caller needs a snapshot that is immune to later
   * scrolling (FLIP before/after pairs). For a fixed / pinned sticky node the
   * result stays in client coordinates (`anchored: true`), so a scroll never
   * looks like a layout change.
   */
  rectToWorld(rect: DOMRectReadOnly, geom: ViewportGeom = this.getGeom(), el?: Element | null): WorldRect {
    if (el && this.isViewportAnchored(el)) {
      const ax = rect.left;
      const ay = rect.top;
      return {
        x: ax,
        y: ay,
        width: rect.width,
        height: rect.height,
        right: ax + rect.width,
        bottom: ay + rect.height,
        anchored: true,
      };
    }
    const x = rect.left - geom.ox + geom.sx;
    const y = rect.top - geom.oy + geom.sy;
    return { x, y, width: rect.width, height: rect.height, right: x + rect.width, bottom: y + rect.height };
  }

  /** The currently visible rectangle in world coordinates. */
  worldViewport(): WorldViewport {
    const geom = this.getGeom();
    // The visible top-left is at screen (ox, oy); toWorld maps it to (sx, sy).
    return { x: geom.sx, y: geom.sy, width: geom.vw, height: geom.vh };
  }

  /**
   * `position: fixed` always counts. `position: sticky` only counts once it has
   * actually pinned to its scrollport edge: before that it still scrolls with
   * the content and must be measured in world coordinates.
   */
  isViewportAnchored(el: Element | null | undefined): boolean {
    if (!(el instanceof HTMLElement) || !el.isConnected) return false;
    if (el.closest(OVERLAY_CHROME_SELECTOR)) return false;
    const style = getComputedStyle(el);
    if (style.position === 'fixed') return true;
    if (style.position !== 'sticky') return false;
    // Nothing has scrolled yet, so the element still sits in its static spot.
    if (this.getGeom().sy <= 0) return false;

    const rect = el.getBoundingClientRect();
    const box = this.nearestScrollBox(el);
    const portTop = box ? box.top : 0;
    const portBottom = box ? box.top + box.vh : window.innerHeight || 0;
    const top = parseFloat(style.top);
    const bottom = parseFloat(style.bottom);
    // 1.5px tolerance: sub-pixel layout rounds the pinned edge.
    if (Number.isFinite(top) && Math.abs(rect.top - (portTop + top)) <= 1.5) return true;
    if (Number.isFinite(bottom) && Math.abs(rect.bottom - (portBottom - bottom)) <= 1.5) return true;
    return false;
  }

  scrollHeight(): number {
    if (this.isRoot || !(this.scroller instanceof HTMLElement)) {
      const se = document.scrollingElement || document.documentElement;
      const body = document.body;
      return Math.max(se.scrollHeight, body ? body.scrollHeight : 0);
    }
    return this.scroller.scrollHeight;
  }

  scrollWidth(): number {
    if (this.isRoot || !(this.scroller instanceof HTMLElement)) {
      const se = document.scrollingElement || document.documentElement;
      return se.scrollWidth;
    }
    return this.scroller.scrollWidth;
  }

  /** Instant vertical scroll, clamped to the active box bounds. */
  scrollToY(y: number): void {
    const geom = this.getGeom();
    const maxY = Math.max(0, this.scrollHeight() - geom.vh);
    this.paintScroll(this.isRoot ? null : (this.scroller as HTMLElement), 'y', clamp(y, 0, maxY));
  }

  /** Instant relative vertical scroll. */
  scrollByY(dy: number): void {
    const geom = this.getGeom();
    const maxY = Math.max(0, this.scrollHeight() - geom.vh);
    this.paintScroll(this.isRoot ? null : (this.scroller as HTMLElement), 'y', clamp(geom.sy + dy, 0, maxY));
  }

  /** Instant horizontal scroll, clamped to the active box bounds. */
  scrollToX(x: number): void {
    const geom = this.getGeom();
    const maxX = Math.max(0, this.scrollWidth() - geom.vw);
    this.paintScroll(this.isRoot ? null : (this.scroller as HTMLElement), 'x', clamp(x, 0, maxX));
  }

  /** Instant relative horizontal scroll. */
  scrollByX(dx: number): void {
    const geom = this.getGeom();
    const maxX = Math.max(0, this.scrollWidth() - geom.vw);
    this.paintScroll(this.isRoot ? null : (this.scroller as HTMLElement), 'x', clamp(geom.sx + dx, 0, maxX));
  }

  /**
   * Bring a client rect into the safe band on both axes. Returns whether the
   * page actually scrolled; a rect already inside the band is left untouched.
   *
   * Nested scrollers are handled in order: the nearest container absorbs as
   * much of the delta as its remaining scroll range allows, then the boxes
   * above it (finally the window / page scroller) take the rest.
   */
  async ensureRectVisible(rect: DOMRectReadOnly, options: EnsureRectOptions = {}): Promise<boolean> {
    if (typeof window === 'undefined') return false;
    const margin = options.margin ?? 72;
    const duration = options.duration ?? 420;
    const el = options.element instanceof HTMLElement ? options.element : null;

    // On-demand re-detection: a page that grew its own scroller (or replaced it)
    // is picked up here, at most once per `SCROLLER_RESCAN_MS`. It runs before
    // the anchored early return so a fixed target still refreshes the frame.
    this.detectScroller();

    // A fixed / pinned sticky node cannot be scrolled into view: it is already
    // painted at its viewport position. Scrolling would only move everything
    // around it and the mirror would then chase the wrong frame.
    if (el && this.isViewportAnchored(el)) return false;

    const moves = this.planScroll(rect, el, margin);
    if (!moves.length) return false;

    if (prefersReducedMotion() || duration <= 1) {
      for (const move of moves) this.paintScroll(move.target, move.axis, move.to);
      this.emit();
      return true;
    }
    await this.animateMoves(moves, duration);
    return true;
  }

  subscribe(listener: ViewportListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Resolve when no scroll has been observed for the idle window. */
  waitForScrollIdle(timeoutMs = 800): Promise<void> {
    if (!this.isScrolling && !this.programmatic) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        const index = this.idleWaiters.indexOf(finish);
        if (index >= 0) this.idleWaiters.splice(index, 1);
        resolve();
      };
      const timer = window.setTimeout(finish, Math.max(80, timeoutMs));
      this.idleWaiters.push(finish);
    });
  }

  private readonly onScroll = (): void => {
    const geom = this.getGeom();
    if (geom.sx === this.lastSx && geom.sy === this.lastSy) return;
    const now = performance.now();
    const elapsed = this.lastEventAt ? Math.max(4, now - this.lastEventAt) / 1000 : 0.016;
    const dy = geom.sy - this.lastSy;
    this.lastSx = geom.sx;
    this.lastSy = geom.sy;
    this.lastEventAt = now;
    this.scrollEpoch += 1;
    this.velocity = clamp(dy / elapsed, -MAX_VELOCITY, MAX_VELOCITY);
    this.isScrolling = true;
    this.scheduleIdle();
    this.startDecay();
    this.emit();
  };

  private readonly onResize = (): void => {
    this.detectScroller(true);
    const geom = this.getGeom();
    this.lastSx = geom.sx;
    this.lastSy = geom.sy;
    this.emit();
  };

  /** The largest visible vertical scroller inside `body` (reference 1557-1572). */
  private largestScrollBox(vh: number): HTMLElement | null {
    const body = document.body;
    if (!body) return null;
    const all = body.getElementsByTagName('*');
    const vw = window.innerWidth || 0;
    const limit = Math.min(all.length, 20000);
    let best: HTMLElement | null = null;
    let bestArea = 0;
    for (let i = 0; i < limit; i++) {
      const el = all[i];
      if (!(el instanceof HTMLElement)) continue;
      // Cheap layout rejections first; getComputedStyle is the expensive part.
      if (el.scrollHeight <= el.clientHeight + 40) continue;
      if (el.clientHeight < vh * 0.4) continue;
      if (el.closest(OVERLAY_CHROME_SELECTOR)) continue;
      const rect = el.getBoundingClientRect();
      const area = rect.width * rect.height;
      if (area <= bestArea || rect.width <= vw * 0.35) continue;
      if (!SCROLL_OVERFLOW_RE.test(getComputedStyle(el).overflowY)) continue;
      best = el;
      bestArea = area;
    }
    return best;
  }

  /** Direct passive listener on the active scroller (reference 3602-3605). */
  private bindScrollerScroll(): void {
    if (typeof window === 'undefined') return;
    const target: EventTarget = this.isRoot ? window : this.scroller;
    if (this.boundScroller === target) return;
    if (this.boundScroller) {
      this.boundScroller.removeEventListener('scroll', this.onScroll as EventListener);
    }
    target.addEventListener('scroll', this.onScroll as EventListener, { passive: true });
    this.boundScroller = target;
  }

  /** A scrollable element, measured in client coordinates. */
  private boxOf(el: HTMLElement): ScrollBox | null {
    if (!el.isConnected) return null;
    const style = getComputedStyle(el);
    const vertical = SCROLL_OVERFLOW_RE.test(style.overflowY) && el.scrollHeight > el.clientHeight + 1;
    const horizontal = SCROLL_OVERFLOW_RE.test(style.overflowX) && el.scrollWidth > el.clientWidth + 1;
    if (!vertical && !horizontal) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return {
      el,
      left: rect.left + el.clientLeft,
      top: rect.top + el.clientTop,
      vw: el.clientWidth,
      vh: el.clientHeight,
    };
  }

  /** Nearest scrollable ancestor (excluding body / documentElement). */
  private nearestScrollBox(el: HTMLElement): ScrollBox | null {
    let node: HTMLElement | null = el.parentElement;
    while (node && node !== document.body && node !== document.documentElement) {
      const box = this.boxOf(node);
      if (box) return box;
      node = node.parentElement;
    }
    if (!this.isRoot && this.scroller instanceof HTMLElement) {
      return this.boxOf(this.scroller);
    }
    return null;
  }

  /**
   * Every scroll box that has to move, nearest first. Each applied delta also
   * shifts the working rect, so an outer box only absorbs what the inner one
   * could not.
   */
  private planScroll(rect: DOMRectReadOnly, el: HTMLElement | null, margin: number): ScrollMove[] {
    const moves: ScrollMove[] = [];
    const work = { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };

    const chain: ScrollBox[] = [];
    if (el) {
      let node: HTMLElement | null = el.parentElement;
      while (node && node !== document.body && node !== document.documentElement) {
        const box = this.boxOf(node);
        if (box && !chain.some((candidate) => candidate.el === box.el)) chain.push(box);
        node = node.parentElement;
      }
    }

    const push = (target: HTMLElement | null, axis: 'x' | 'y', from: number, to: number): void => {
      const applied = to - from;
      if (Math.abs(applied) < 1) return;
      moves.push({ target, axis, from, to });
      if (axis === 'x') {
        work.left -= applied;
        work.right -= applied;
      } else {
        work.top -= applied;
        work.bottom -= applied;
      }
    };

    for (const box of chain) this.planBoxMoves(box, work, margin, push);

    const active = this.isRoot
      ? null
      : this.scroller instanceof HTMLElement
        ? this.boxOf(this.scroller)
        : null;
    if (active && !chain.some((candidate) => candidate.el === active.el)) {
      this.planBoxMoves(active, work, margin, push);
    }

    if (this.isRoot) {
      const geom = this.getGeom();
      const mx = Math.min(margin, Math.max(8, geom.vw / 3));
      const my = Math.min(margin, Math.max(8, geom.vh / 3));
      const maxY = Math.max(0, this.scrollHeight() - geom.vh);
      const maxX = Math.max(0, this.scrollWidth() - geom.vw);

      if (maxY > 0) {
        const from = window.scrollY || 0;
        let dy = 0;
        if (work.bottom > geom.oy + geom.vh - my) dy = work.bottom - (geom.oy + geom.vh - my);
        else if (work.top < geom.oy + my) dy = work.top - (geom.oy + my);
        push(null, 'y', from, clamp(from + dy, 0, maxY));
      }
      if (maxX > 0) {
        const from = window.scrollX || 0;
        let dx = 0;
        if (work.right > geom.ox + geom.vw - mx) dx = work.right - (geom.ox + geom.vw - mx);
        else if (work.left < geom.ox + mx) dx = work.left - (geom.ox + mx);
        push(null, 'x', from, clamp(from + dx, 0, maxX));
      }
    }

    return moves;
  }

  /** Push the moves one scrollable box needs for both axes. */
  private planBoxMoves(
    box: ScrollBox,
    work: { left: number; right: number; top: number; bottom: number },
    margin: number,
    push: (target: HTMLElement | null, axis: 'x' | 'y', from: number, to: number) => void,
  ): void {
    const mx = Math.min(margin, Math.max(8, box.vw / 3));
    const my = Math.min(margin, Math.max(8, box.vh / 3));

    if (box.el.scrollWidth > box.vw + 1) {
      const maxX = Math.max(0, box.el.scrollWidth - box.vw);
      const from = box.el.scrollLeft;
      let dx = 0;
      if (work.right - work.left > box.vw - 2 * mx) dx = work.left - (box.left + mx);
      else if (work.right > box.left + box.vw - mx) dx = work.right - (box.left + box.vw - mx);
      else if (work.left < box.left + mx) dx = work.left - (box.left + mx);
      push(box.el, 'x', from, clamp(from + dx, 0, maxX));
    }

    if (box.el.scrollHeight > box.vh + 1) {
      const maxY = Math.max(0, box.el.scrollHeight - box.vh);
      const from = box.el.scrollTop;
      let dy = 0;
      if (work.bottom - work.top > box.vh - 2 * my) dy = work.top - (box.top + my);
      else if (work.bottom > box.top + box.vh - my) dy = work.bottom - (box.top + box.vh - my);
      else if (work.top < box.top + my) dy = work.top - (box.top + my);
      push(box.el, 'y', from, clamp(from + dy, 0, maxY));
    }
  }

  private animateMoves(moves: ScrollMove[], duration: number): Promise<void> {
    this.programmatic = true;
    this.isScrolling = true;
    const began = performance.now();

    return new Promise<void>((resolve) => {
      const step = (now: number): void => {
        const t = clamp((now - began) / Math.max(1, duration), 0, 1);
        const eased = 1 - Math.pow(1 - t, 3);
        for (const move of moves) {
          this.paintScroll(move.target, move.axis, move.from + (move.to - move.from) * eased);
        }
        if (t < 1) {
          requestAnimationFrame(step);
          return;
        }
        for (const move of moves) this.paintScroll(move.target, move.axis, move.to);
        this.programmatic = false;
        this.scheduleIdle();
        resolve();
        this.emit();
      };
      requestAnimationFrame(step);
    });
  }

  private paintScroll(target: HTMLElement | null, axis: 'x' | 'y', value: number): void {
    const rounded = Math.round(value * 100) / 100;
    if (!target) {
      if (axis === 'y') {
        window.scrollTo({ left: window.scrollX, top: rounded, behavior: 'instant' });
      } else {
        window.scrollTo({ left: rounded, top: window.scrollY, behavior: 'instant' });
      }
      return;
    }
    if (axis === 'y') target.scrollTop = rounded;
    else target.scrollLeft = rounded;
  }

  private scheduleIdle(): void {
    if (this.idleTimer !== null) window.clearTimeout(this.idleTimer);
    this.idleTimer = window.setTimeout(() => {
      this.idleTimer = null;
      // A programmatic ease is still running; it closes the window itself.
      if (this.programmatic) return;
      this.isScrolling = false;
      this.flushIdleWaiters();
    }, SCROLL_IDLE_MS);
  }

  private flushIdleWaiters(): void {
    if (!this.idleWaiters.length) return;
    const waiters = this.idleWaiters.splice(0, this.idleWaiters.length);
    for (const waiter of waiters) waiter();
  }

  private startDecay(): void {
    if (this.decayFrame !== null || typeof requestAnimationFrame !== 'function') return;
    this.decayLast = performance.now();
    const tick = (now: number): void => {
      const dt = Math.min(0.05, Math.max(0.001, (now - this.decayLast) / 1000));
      this.decayLast = now;
      this.velocity *= Math.exp(-dt * 7);
      if (Math.abs(this.velocity) < 0.5 && !this.isScrolling) {
        this.velocity = 0;
        this.decayFrame = null;
        return;
      }
      this.decayFrame = requestAnimationFrame(tick);
    };
    this.decayFrame = requestAnimationFrame(tick);
  }

  private emit(): void {
    if (!this.listeners.size) return;
    const state: ViewportState = {
      geom: this.getGeom(),
      epoch: this.scrollEpoch,
      isScrolling: this.isScrolling,
      velocity: this.velocity,
    };
    for (const listener of this.listeners) {
      try {
        listener(state);
      } catch (error) {
        console.warn('[cursor-swarm] viewport listener failed', error);
      }
    }
  }
}

/** Single instance shared by cursor, overlay and the animators. */
export const viewport = new ViewportCoordinator();

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function prefersReducedMotion(): boolean {
  return (
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}
