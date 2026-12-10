/**
 * Work surface — the "画布工作面" visual layer of the overlay.
 *
 * Everything here is a fixed overlay above the page but below the cursors:
 * rulers (top / left / corner), the selection box with eight handles and a
 * size badge, cyan ruler leader lines, red alignment guides, and the grey
 * placeholder that covers a media node.
 *
 * Module 10 adds the interaction detail on top of that skeleton:
 * - the red guides (`#F24822`, 1px + 6px glow) ease from the previous target's
 *   left / top to the new one over 180ms `easeOutCubic`, flash once on arrival,
 *   and fade out 250ms after the task settles;
 * - the cyan `2 2` leaders snap to the 10px grid (within 5px) and draw a 3px
 *   tick on the matching ruler;
 * - a dark-glass selection card shows `tag#id` / `tag.class` plus X / Y / W / H
 *   taken from the live `getBoundingClientRect()`;
 * - the corner gets a crosshair, the rulers get a translucent blue range
 *   highlight and brighter 100px major ticks.
 *
 * Every visual is a real DOM / SVG node, so the e2e suite can assert on it
 * instead of screenshots. The whole layer is `pointer-events: none` and never
 * participates in page layout.
 *
 * Geometry is *re-measured every frame*: `sync()` takes the running tasks and
 * reads a fresh `getBoundingClientRect()` for each target, which is what keeps
 * the box glued to the content while the page scrolls.
 */

import { MEDIA_ICON } from './cursor-shapes.ts';
import { resolveElement } from './dom.ts';
import { t } from './i18n.ts';
import type { Task } from './scheduler.ts';
import { sfx } from './sfx.ts';
import { viewport } from './viewport.ts';

const SVGNS = 'http://www.w3.org/2000/svg';
const RULER = 20;
const STEP = 100;
const STEP_MINOR = STEP / 2;
const BLUE = '#0D99FF';
const RED = '#F24822';
const MEDIA_TAGS = new Set(['IMG', 'VIDEO', 'CANVAS', 'IFRAME', 'PICTURE']);
const MEDIA_SELECTOR = 'img, video, canvas, iframe, picture';

/** Red guide slide-in. `easeOutCubic`, 180ms (module 10 contract). */
const RED_EASE_MS = 180;
/** Arrival flash: opacity 1 → 0.55 → 1 while the guide lands. */
const RED_FLASH_MS = 200;
/** A settled task keeps its guide for 250ms, then it fades out. */
const RED_FADE_DELAY_MS = 250;
/** Fade length; total 350ms, safely inside the 600ms e2e window and the
 * 450ms window the module-06 suite waits before asserting "no ghost". */
const RED_FADE_MS = 100;
/** Cyan leaders snap to this grid when the nearest multiple is within 5px. */
const SNAP_STEP = 10;
const SNAP_TOLERANCE = 5;
/** Length of the little tick the snapped leader leaves on the ruler. */
const SNAP_TICK = 3;
/** Box a never-measured info card assumes for its first frame. */
const CARD_FALLBACK_WIDTH = 132;
/** How many selection cards may be readable at once before the rest hide. */
const MAX_INFO_CARDS = 3;
const CARD_FALLBACK_HEIGHT = 62;

/**
 * Ruler fade (module 13). Rulers are fully opaque while there is work or a
 * recent input; after this much silence they fade to a readable 35%.
 */
const RULER_IDLE_MS = 3000;
const RULER_IDLE_OPACITY = 0.35;
/** Pointer within this many px of the top / left edge brings the rulers back. */
const RULER_EDGE = 20;

export interface GuideSnapshot {
  /** Vertical red guide's current screen x (null when nothing is drawn). */
  redV: number | null;
  /** Horizontal red guide's current screen y (null when nothing is drawn). */
  redH: number | null;
  /** Cyan `2 2` ruler leaders currently drawn (two per selection). */
  cyan: number;
}

export interface InfoSnapshot {
  /** Card currently painted for a live selection. */
  visible: boolean;
  /** Numbers the card shows, i.e. the target's live screen rect. */
  x: number;
  y: number;
  w: number;
  h: number;
  /** `tag#id` or `tag.class` of the selected node. */
  label: string;
}

export interface RulerRangeSnapshot {
  /** Top ruler highlight (x / width) — the selection's left → right. */
  x: number;
  w: number;
  /** Left ruler highlight (y / height) — the selection's top → bottom. */
  y: number;
  h: number;
}

export interface WorkspaceSnapshot {
  /** Mounted ruler elements (top + left + corner = 3). */
  rulers: number;
  /** Live selection groups. */
  selectionCount: number;
  /** `.cs-handle` nodes currently in the DOM. */
  handleCount: number;
  /** Size badges currently in the DOM. */
  badges: number;
  /** Red alignment guides / cyan leaders (module 10 shape). */
  guides: GuideSnapshot;
  /** Selection information card. */
  info: InfoSnapshot;
  /** Blue selection range painted on the two rulers. */
  rulerRange: RulerRangeSnapshot;
  /** Media placeholders currently in the DOM. */
  placeholders: number;
  /** SVG primitives (boxes, handles, leader lines, guides) drawn right now. */
  shapes: number;
  /** Ruler fade state: 1 while active, 0.35 once completely idle. */
  fade: {
    target: number;
    hover: boolean;
    idleFor: number;
    active: boolean;
    /** Debug: last pointer position and the `running` flag that woke it. */
    pointer: { x: number; y: number };
    running: boolean;
  };
}

export interface WorkSurface {
  /** Called once per animation frame with the scheduler's running tasks. */
  sync(tasks: Task[]): void;
  snapshot(): WorkspaceSnapshot;
  destroy(): void;
}

interface SelectionEntry {
  group: SVGGElement;
  box: SVGRectElement;
  handles: SVGRectElement[];
  leaders: SVGLineElement[];
  badge: HTMLDivElement;
  /** Last painted `W × H` label, so a static frame writes no text (module 13). */
  badgeText: string;
  info: InfoEntry;
}

/**
 * One selection's red guide pair. The pair is created when a target becomes
 * selected, slides from the previous guide position (`fromX/fromY`) to the
 * live rect (`targetX/targetY`), flashes once, then follows the rect exactly
 * until the task settles — at which point `fadeAt` starts the 250ms delay.
 */
interface RedGuide {
  v: SVGLineElement;
  h: SVGLineElement;
  fromX: number;
  fromY: number;
  targetX: number;
  targetY: number;
  /** Animation start (`performance.now()` at creation). */
  t0: number;
  landed: boolean;
  flashAt: number;
  /** Current painted screen position (also what `snapshot()` reports). */
  curX: number;
  curY: number;
  /** Wall time the fade starts once the task is gone. */
  fadeAt: number | null;
  /** Last values written, so an unchanged frame skips the attribute write. */
  lastPaint: string;
}

interface InfoEntry {
  card: HTMLDivElement;
  title: HTMLSpanElement;
  label: HTMLSpanElement;
  values: Record<'x' | 'y' | 'w' | 'h', HTMLSpanElement>;
  /** Last painted numbers, returned by `snapshot()`. */
  data: InfoSnapshot;
  /** Measured card box; re-read at the start of the frame its text changed. */
  measureKey: string;
  dirty: boolean;
  width: number;
  height: number;
  /** Paint order, so only the newest MAX_INFO_CARDS stay readable. */
  seq: number;
}

interface PlaceholderEntry {
  el: HTMLDivElement;
  node: Element;
  kind: 'sweep' | 'selection';
  timer: number | null;
}

let stylesInjected = false;

export function mountWorkspace(): WorkSurface {
  injectStyles();
  const surface = new WorkSurfaceLayer();
  surface.mount();
  return surface;
}

class WorkSurfaceLayer implements WorkSurface {
  private readonly root: HTMLDivElement;
  private readonly rulers: HTMLDivElement;
  private readonly topRuler: HTMLDivElement;
  private readonly leftRuler: HTMLDivElement;
  private readonly topSvg: SVGSVGElement;
  private readonly leftSvg: SVGSVGElement;
  private readonly svg: SVGSVGElement;
  private readonly guideLayer: SVGGElement;
  private readonly selectionLayer: SVGGElement;
  private readonly badgeLayer: HTMLDivElement;
  private readonly infoLayer: HTMLDivElement;
  private readonly placeholderLayer: HTMLDivElement;
  private readonly corner: HTMLDivElement;

  private readonly selections = new Map<string, SelectionEntry>();
  private readonly red = new Map<string, RedGuide>();
  /** Selections that already played their cyan snap (one per target). */
  private readonly cyanSnapped = new Set<string>();
  private readonly placeholders = new Map<string, PlaceholderEntry>();
  private readonly sweeps = new WeakSet<Element>();
  private observer: MutationObserver | null = null;
  private rulerKey = '';
  private placeholderSeq = 0;
  private destroyed = false;
  /** Monotonic paint order for the info cards, newest wins. */
  private infoSeq = 0;

  /* Ruler fade (module 13): one timestamp, one painted target, no timers. */
  private lastActivityAt = performance.now();
  private pointerX = -1;
  private pointerY = -1;
  private fadeTarget = 1;
  private fadeActive = true;
  private fadeHover = false;
  private fadeRunning = false;
  private fadeListeners: Array<() => void> = [];

  /** Last painted red guide position, so the next selection slides from it. */
  private lastRedX: number | null = null;
  private lastRedY: number | null = null;

  /** Ruler decor (range highlight + 3px snap tick), rebuilt on scroll. */
  private topRangeEl: SVGRectElement | null = null;
  private topSnapEl: SVGLineElement | null = null;
  private leftRangeEl: SVGRectElement | null = null;
  private leftSnapEl: SVGLineElement | null = null;
  private rulerRange: RulerRangeSnapshot | null = null;
  private snapX: number | null = null;
  private snapY: number | null = null;
  /** `${innerWidth}|${innerHeight}` of the guide lengths last written. */
  private redViewportKey = '';

  constructor() {
    this.root = document.createElement('div');
    this.root.className = 'cs-work-surface';

    this.rulers = document.createElement('div');
    this.rulers.className = 'cs-rulers';

    this.topRuler = document.createElement('div');
    this.topRuler.className = 'cs-ruler cs-ruler-top';
    this.topRuler.dataset.csRuler = 'top';
    this.topRuler.setAttribute('role', 'img');
    this.topRuler.setAttribute('aria-label', t('workspace.rulerTop'));
    this.topSvg = createSvg();

    this.leftRuler = document.createElement('div');
    this.leftRuler.className = 'cs-ruler cs-ruler-left';
    this.leftRuler.dataset.csRuler = 'left';
    this.leftRuler.setAttribute('role', 'img');
    this.leftRuler.setAttribute('aria-label', t('workspace.rulerLeft'));
    this.leftSvg = createSvg();

    this.corner = document.createElement('div');
    this.corner.className = 'cs-ruler-corner';
    this.corner.dataset.csRuler = 'corner';
    // 20×20 crosshair: the two 1px lines are the "origin" marker Figma-like
    // editors draw in the corner (module 10), and the e2e reads exactly two.
    const cross = createSvg();
    cross.classList.add('cs-corner-cross');
    cross.setAttribute('width', String(RULER));
    cross.setAttribute('height', String(RULER));
    const crossH = document.createElementNS(SVGNS, 'line');
    crossH.setAttribute('class', 'cs-corner-line');
    crossH.setAttribute('x1', '0');
    crossH.setAttribute('y1', String(RULER / 2));
    crossH.setAttribute('x2', String(RULER));
    crossH.setAttribute('y2', String(RULER / 2));
    crossH.setAttribute('stroke', '#8C8C8C');
    crossH.setAttribute('stroke-width', '1');
    const crossV = document.createElementNS(SVGNS, 'line');
    crossV.setAttribute('class', 'cs-corner-line');
    crossV.setAttribute('x1', String(RULER / 2));
    crossV.setAttribute('y1', '0');
    crossV.setAttribute('x2', String(RULER / 2));
    crossV.setAttribute('y2', String(RULER));
    crossV.setAttribute('stroke', '#8C8C8C');
    crossV.setAttribute('stroke-width', '1');
    cross.append(crossH, crossV);
    this.corner.appendChild(cross);

    this.topRuler.appendChild(this.topSvg);
    this.leftRuler.appendChild(this.leftSvg);
    this.rulers.append(this.topRuler, this.leftRuler, this.corner);

    this.svg = createSvg();
    this.svg.classList.add('cs-work-svg');
    this.guideLayer = document.createElementNS(SVGNS, 'g');
    this.guideLayer.setAttribute('class', 'cs-guides');
    this.selectionLayer = document.createElementNS(SVGNS, 'g');
    this.selectionLayer.setAttribute('class', 'cs-selections');
    this.svg.append(this.guideLayer, this.selectionLayer);

    this.badgeLayer = document.createElement('div');
    this.badgeLayer.className = 'cs-work-badges';

    this.infoLayer = document.createElement('div');
    this.infoLayer.className = 'cs-work-info';

    this.placeholderLayer = document.createElement('div');
    this.placeholderLayer.className = 'cs-work-placeholders';

    this.root.append(this.svg, this.placeholderLayer, this.rulers, this.badgeLayer, this.infoLayer);
  }

  mount(): void {
    document.body.appendChild(this.root);
    this.renderRulers(true);
    this.bindRulerWakeups();

    // New media nodes get a short placeholder sweep so an insertion reads as
    // "an image arrives" instead of a silent pop-in.
    this.observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of Array.from(record.addedNodes)) {
          if (!(node instanceof Element)) continue;
          if (node.closest('.cs-work-surface')) continue;
          for (const media of collectMedia(node)) this.sweepIn(media);
        }
      }
    });
    this.observer.observe(document.body, { childList: true, subtree: true });
  }

  /**
   * Every user input is a reason to keep the rulers awake. Listeners are
   * passive and capture-only (scroll never bubbles out of an inner scroller).
   */
  private bindRulerWakeups(): void {
    const bump = (): void => {
      this.lastActivityAt = performance.now();
    };
    const onPointer = (event: Event): void => {
      const point = event as PointerEvent;
      this.pointerX = point.clientX;
      this.pointerY = point.clientY;
      bump();
    };
    // A pointer that left the window is no longer "on the edge": forget its
    // last position so the hover wake-up cannot stick forever.
    const onLeave = (): void => {
      this.pointerX = -1;
      this.pointerY = -1;
    };
    window.addEventListener('pointermove', onPointer, { passive: true });
    window.addEventListener('wheel', bump, { passive: true });
    window.addEventListener('keydown', bump, true);
    document.addEventListener('pointerleave', onLeave);
    window.addEventListener('blur', onLeave);
    document.addEventListener('scroll', bump, { capture: true, passive: true });
    this.fadeListeners = [
      () => window.removeEventListener('pointermove', onPointer),
      () => window.removeEventListener('wheel', bump),
      () => window.removeEventListener('keydown', bump, true),
      () => document.removeEventListener('pointerleave', onLeave),
      () => window.removeEventListener('blur', onLeave),
      () => document.removeEventListener('scroll', bump, true),
    ];
  }

  /**
   * Ruler fade state, advanced once per frame (never on its own timer): any
   * running task or edge hover counts as activity, and the rulers stay opaque
   * for 3s after the last input before easing to 35%.
   */
  private tickRulerFade(running: boolean, now: number): void {
    const hover =
      (this.pointerX >= 0 && this.pointerX <= RULER_EDGE) ||
      (this.pointerY >= 0 && this.pointerY <= RULER_EDGE);
    this.fadeHover = hover;
    this.fadeRunning = running;
    if (running || hover) this.lastActivityAt = now;
    const active = running || hover || now - this.lastActivityAt < RULER_IDLE_MS;
    this.fadeActive = active;
    const target = active ? 1 : RULER_IDLE_OPACITY;
    if (target === this.fadeTarget) return;
    this.fadeTarget = target;
    this.rulers.style.opacity = String(target);
    this.rulers.dataset.faded = target === 1 ? '0' : '1';
  }

  sync(tasks: Task[]): void {
    if (this.destroyed) return;
    this.renderRulers();
    this.tickRulerFade(tasks.length > 0, performance.now());

    const W = window.innerWidth;
    const H = window.innerHeight;
    this.snapX = null;
    this.snapY = null;

    // Phase 0 — flush the card sizes whose text changed last frame. The
    // measurement is a layout read, so it happens here (before any write of
    // this frame) instead of straight after a text write, which would force a
    // synchronous reflow in the middle of the paint loop.
    this.flushMeasures();

    // Phase 1 — read. Every live rect is measured *before* anything is painted,
    // so one frame costs one layout pass instead of one reflow per task.
    const live: Array<{ task: Task; el: HTMLElement; rect: DOMRect }> = [];
    for (const task of tasks) {
      const selector = task.kind === 'reorder' ? task.parentSelector : task.selector;
      const el = resolveElement(selector);
      if (!el || !el.isConnected) continue;
      // Fresh rect every frame — never cached, so a scroll cannot leave the
      // box behind (module 05 contract, still the only geometry source).
      const rect = el.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) continue;
      if (rect.bottom < 0 || rect.top > H || rect.right < 0 || rect.left > W) continue;
      live.push({ task, el, rect });
    }

    // Phase 2 — write.
    const now = performance.now();
    const active = new Set<string>();
    let range: RulerRangeSnapshot | null = null;

    for (const { task, el, rect } of live) {
      active.add(task.id);
      this.paintSelection(task.id, rect);
      this.paintRed(task.id, rect.left, rect.top, now);
      this.paintInfo(task.id, el, rect, W, H);
      // The first live selection owns the blue ruler range.
      if (!range) range = { x: rect.left, w: rect.width, y: rect.top, h: rect.height };
      if (isMedia(el)) this.showSelectionPlaceholder(task.id, el);
      else this.removePlaceholder(`sel:${task.id}`, true);
    }

    for (const id of [...this.selections.keys()]) {
      if (!active.has(id)) this.dropSelection(id);
    }
    // A settled task keeps its guides for RED_FADE_DELAY_MS, then they fade
    // out; `advanceRed` drives both the fade and the final removal.
    for (const id of [...this.red.keys()]) {
      if (!active.has(id)) this.startRedFade(id, now);
    }
    this.advanceRed(now);
    for (const key of [...this.placeholders.keys()]) {
      if (key.startsWith('sel:') && !active.has(key.slice(4))) this.removePlaceholder(key, true);
    }

    this.rulerRange = range;
    this.paintRulerDecor();
    this.veilInfoCards();
    this.refreshPlaceholders();
  }

  /**
   * A dozen info cards at once cover the very copy the cursors are typing, so
   * only the newest few stay visible; the rest keep their boxes and guides.
   */
  private veilInfoCards(): void {
    const entries = [...this.selections.values()].sort((a, b) => b.info.seq - a.info.seq);
    for (let i = 0; i < entries.length; i++) {
      const card = entries[i].info.card;
      const veiled = i >= MAX_INFO_CARDS ? '1' : '0';
      if (card.dataset.veiled !== veiled) card.dataset.veiled = veiled;
    }
  }

  snapshot(): WorkspaceSnapshot {
    let redV: number | null = null;
    let redH: number | null = null;
    for (const entry of this.red.values()) {
      redV = round1(entry.curX);
      redH = round1(entry.curY);
    }
    let info: InfoSnapshot = { visible: false, x: 0, y: 0, w: 0, h: 0, label: '' };
    for (const entry of this.selections.values()) info = { ...entry.info.data };
    return {
      rulers: this.root.querySelectorAll('[data-cs-ruler]').length,
      selectionCount: this.selections.size,
      handleCount: this.selectionLayer.querySelectorAll('.cs-handle').length,
      badges: this.badgeLayer.childElementCount,
      guides: {
        redV,
        redH,
        cyan: this.selectionLayer.querySelectorAll('.cs-leader').length,
      },
      info,
      rulerRange: this.rulerRange
        ? {
            x: round1(this.rulerRange.x),
            w: round1(this.rulerRange.w),
            y: round1(this.rulerRange.y),
            h: round1(this.rulerRange.h),
          }
        : { x: 0, w: 0, y: 0, h: 0 },
      placeholders: this.placeholderLayer.childElementCount,
      shapes: this.svg.querySelectorAll('rect, line').length,
      fade: {
        target: this.fadeTarget,
        hover: this.fadeHover,
        idleFor: Math.round(performance.now() - this.lastActivityAt),
        active: this.fadeActive,
        pointer: { x: this.pointerX, y: this.pointerY },
        running: this.fadeRunning,
      },
    };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.observer?.disconnect();
    this.observer = null;
    for (const off of this.fadeListeners) off();
    this.fadeListeners = [];
    for (const entry of this.placeholders.values()) {
      if (entry.timer !== null) window.clearTimeout(entry.timer);
    }
    this.red.clear();
    this.placeholders.clear();
    this.selections.clear();
    this.cyanSnapped.clear();
    this.lastRedX = null;
    this.lastRedY = null;
    this.rulerRange = null;
    this.root.remove();
    this.rulerKey = '';
  }

  /* ---------------------------------------------------------------- rulers */

  private renderRulers(force = false): void {
    const geom = viewport.getGeom();
    const W = window.innerWidth || geom.vw;
    const H = window.innerHeight || geom.vh;
    const key = `${geom.ox}|${geom.oy}|${geom.sx}|${geom.sy}|${W}|${H}`;
    if (!force && key === this.rulerKey) return;
    this.rulerKey = key;

    const x0 = Math.floor((geom.sx - geom.ox) / STEP) * STEP;
    let top = '';
    for (let c = x0; c - geom.sx + geom.ox <= W; c += STEP_MINOR) {
      const x = c - geom.sx + geom.ox;
      if (x < -0.5 || x > W) continue;
      const major = c % STEP === 0;
      // 100px ticks are longer and brighter than the 50px ones (module 10).
      top += `<line x1="${f(x)}" x2="${f(x)}" y1="${major ? 11 : 16}" y2="${RULER}" stroke="${
        major ? '#9A9A9A' : '#5E5E5E'
      }"/>`;
      if (major) top += `<text x="${f(x + 3)}" y="11" class="cs-rtext">${c}</text>`;
    }
    this.topSvg.setAttribute('width', String(W));
    this.topSvg.setAttribute('height', String(RULER));
    this.topSvg.innerHTML = top;

    const y0 = Math.floor((geom.sy - geom.oy) / STEP) * STEP;
    let left = '';
    for (let c = y0; c - geom.sy + geom.oy <= H; c += STEP_MINOR) {
      const y = c - geom.sy + geom.oy;
      if (y < -0.5 || y > H) continue;
      const major = c % STEP === 0;
      left += `<line y1="${f(y)}" y2="${f(y)}" x1="${major ? 11 : 16}" x2="${RULER}" stroke="${
        major ? '#9A9A9A' : '#5E5E5E'
      }"/>`;
      if (major) {
        // Keep the first label inside the 20px strip instead of clipping it
        // above the viewport edge at scroll 0.
        const ly = Math.max(12, round1(y - 3));
        left += `<text x="11" y="${f(ly)}" class="cs-rtext" transform="rotate(-90 11 ${f(ly)})">${c}</text>`;
      }
    }
    this.leftSvg.setAttribute('width', String(RULER));
    this.leftSvg.setAttribute('height', String(H));
    this.leftSvg.innerHTML = left;
    // `innerHTML` wiped the range / snap decor too: rebuild it and repaint
    // from the last known selection so a scroll never blinks it away.
    this.buildRulerDecor();
  }

  /**
   * Decor that changes every frame (unlike the cached ticks): the translucent
   * blue selection range and the 3px tick left by a snapped cyan leader.
   */
  private buildRulerDecor(): void {
    this.topRangeEl = document.createElementNS(SVGNS, 'rect');
    this.topRangeEl.setAttribute('class', 'cs-ruler-range');
    this.topRangeEl.setAttribute('data-axis', 'top');
    this.topRangeEl.setAttribute('height', String(RULER));
    this.topRangeEl.setAttribute('fill', BLUE);
    this.topRangeEl.setAttribute('opacity', '0.35');
    this.topRangeEl.setAttribute('width', '0');
    this.topSvg.appendChild(this.topRangeEl);

    this.topSnapEl = document.createElementNS(SVGNS, 'line');
    this.topSnapEl.setAttribute('class', 'cs-ruler-snap');
    this.topSnapEl.setAttribute('data-axis', 'top');
    this.topSnapEl.setAttribute('stroke', BLUE);
    this.topSnapEl.setAttribute('stroke-width', '1');
    this.topSnapEl.setAttribute('y1', String(RULER - SNAP_TICK));
    this.topSnapEl.setAttribute('y2', String(RULER));
    this.topSnapEl.setAttribute('x1', '0');
    this.topSnapEl.setAttribute('x2', '0');
    this.topSnapEl.setAttribute('opacity', '0');
    this.topSvg.appendChild(this.topSnapEl);

    this.leftRangeEl = document.createElementNS(SVGNS, 'rect');
    this.leftRangeEl.setAttribute('class', 'cs-ruler-range');
    this.leftRangeEl.setAttribute('data-axis', 'left');
    this.leftRangeEl.setAttribute('width', String(RULER));
    this.leftRangeEl.setAttribute('fill', BLUE);
    this.leftRangeEl.setAttribute('opacity', '0.35');
    this.leftRangeEl.setAttribute('height', '0');
    this.leftSvg.appendChild(this.leftRangeEl);

    this.leftSnapEl = document.createElementNS(SVGNS, 'line');
    this.leftSnapEl.setAttribute('class', 'cs-ruler-snap');
    this.leftSnapEl.setAttribute('data-axis', 'left');
    this.leftSnapEl.setAttribute('stroke', BLUE);
    this.leftSnapEl.setAttribute('stroke-width', '1');
    this.leftSnapEl.setAttribute('x1', String(RULER - SNAP_TICK));
    this.leftSnapEl.setAttribute('x2', String(RULER));
    this.leftSnapEl.setAttribute('y1', '0');
    this.leftSnapEl.setAttribute('y2', '0');
    this.leftSnapEl.setAttribute('opacity', '0');
    this.leftSvg.appendChild(this.leftSnapEl);

    this.paintRulerDecor();
  }

  private paintRulerDecor(): void {
    const range = this.rulerRange;
    if (this.topRangeEl) {
      const x = range ? Math.max(0, range.x) : 0;
      const right = range ? Math.min(window.innerWidth, range.x + range.w) : 0;
      this.topRangeEl.setAttribute('x', f(x));
      this.topRangeEl.setAttribute('width', f(Math.max(0, right - x)));
    }
    if (this.leftRangeEl) {
      const y = range ? Math.max(RULER, range.y) : 0;
      const bottom = range ? Math.min(window.innerHeight, range.y + range.h) : 0;
      this.leftRangeEl.setAttribute('y', f(y));
      this.leftRangeEl.setAttribute('height', f(Math.max(0, bottom - y)));
    }
    if (this.topSnapEl) {
      if (this.snapX === null) {
        this.topSnapEl.setAttribute('opacity', '0');
      } else {
        this.topSnapEl.setAttribute('x1', f(this.snapX));
        this.topSnapEl.setAttribute('x2', f(this.snapX));
        this.topSnapEl.setAttribute('opacity', '1');
      }
    }
    if (this.leftSnapEl) {
      if (this.snapY === null) {
        this.leftSnapEl.setAttribute('opacity', '0');
      } else {
        this.leftSnapEl.setAttribute('y1', f(this.snapY));
        this.leftSnapEl.setAttribute('y2', f(this.snapY));
        this.leftSnapEl.setAttribute('opacity', '1');
      }
    }
  }

  /* ------------------------------------------------------------- selection */

  private paintSelection(id: string, rect: DOMRect): void {
    const entry = this.ensureSelection(id);
    const x = rect.left;
    const y = rect.top;
    const w = rect.width;
    const h = rect.height;
    const cx = x + w / 2;
    const cy = y + h / 2;

    setRect(entry.box, x, y, w, h);

    const positions: Array<[number, number]> = [
      [x, y],
      [cx, y],
      [x + w, y],
      [x + w, cy],
      [x + w, y + h],
      [cx, y + h],
      [x, y + h],
      [x, cy],
    ];
    positions.forEach(([hx, hy], index) => setHandle(entry.handles[index], hx, hy));

    // Cyan leader lines from the rulers to the centre of the box. They snap
    // to the 10px grid (within 5px), and the snapped coordinate is exactly
    // what leaves the 3px tick on the matching ruler (module 10).
    const leaderX = snap10(cx);
    const leaderY = snap10(cy);
    this.snapX = leaderX;
    this.snapY = leaderY;
    // A leader that actually moved onto the grid is an audible snap; once per
    // selection, so a long typing task does not tick on every frame.
    const snapped = Math.abs(leaderX - cx) > 0.01 || Math.abs(leaderY - cy) > 0.01;
    if (snapped && !this.cyanSnapped.has(id)) {
      this.cyanSnapped.add(id);
      sfx.snap(leaderX / Math.max(1, window.innerWidth));
    }
    setLine(entry.leaders[0], leaderX, RULER, leaderX, y);
    setLine(entry.leaders[1], RULER, leaderY, x, leaderY);

    const badgeText = `${Math.round(w)} × ${Math.round(h)}`;
    if (badgeText !== entry.badgeText) {
      entry.badgeText = badgeText;
      entry.badge.textContent = badgeText;
    }
    // Transform only: the badge never touches `left` / `top`, so a moving
    // selection cannot force a layout pass every frame (module 13).
    entry.badge.style.transform = `translate3d(${f(cx)}px, ${f(y + h + 8)}px, 0) translateX(-50%)`;
  }

  private ensureSelection(id: string): SelectionEntry {
    const existing = this.selections.get(id);
    if (existing) return existing;

    const group = document.createElementNS(SVGNS, 'g');
    group.setAttribute('class', 'cs-selection');
    group.dataset.taskId = id;

    const box = document.createElementNS(SVGNS, 'rect');
    box.setAttribute('class', 'cs-selection-box');
    box.setAttribute('fill', 'none');
    box.setAttribute('stroke', BLUE);
    box.setAttribute('stroke-width', '1');
    group.appendChild(box);

    const handles: SVGRectElement[] = [];
    for (let i = 0; i < 8; i++) {
      const handle = document.createElementNS(SVGNS, 'rect');
      handle.setAttribute('class', 'cs-handle');
      handle.setAttribute('width', '7');
      handle.setAttribute('height', '7');
      handle.setAttribute('fill', '#fff');
      handle.setAttribute('stroke', BLUE);
      handle.setAttribute('stroke-width', '1');
      group.appendChild(handle);
      handles.push(handle);
    }

    const leaders: SVGLineElement[] = [];
    for (let i = 0; i < 2; i++) {
      const line = document.createElementNS(SVGNS, 'line');
      line.setAttribute('class', 'cs-leader');
      line.setAttribute('data-axis', i === 0 ? 'v' : 'h');
      line.setAttribute('stroke', BLUE);
      line.setAttribute('stroke-width', '1');
      line.setAttribute('stroke-dasharray', '2 2');
      line.setAttribute('opacity', '0.9');
      group.appendChild(line);
      leaders.push(line);
    }

    this.selectionLayer.appendChild(group);

    const badge = document.createElement('div');
    badge.className = 'cs-size-badge';
    badge.setAttribute('aria-label', t('workspace.sizeBadge'));
    this.badgeLayer.appendChild(badge);

    const entry: SelectionEntry = {
      group,
      box,
      handles,
      leaders,
      badge,
      badgeText: '',
      info: this.createInfo(),
    };
    this.selections.set(id, entry);
    return entry;
  }

  private dropSelection(id: string): void {
    const entry = this.selections.get(id);
    if (!entry) return;
    this.selections.delete(id);
    this.cyanSnapped.delete(id);
    entry.group.remove();
    entry.badge.remove();
    entry.info.card.remove();
  }

  /* ---------------------------------------------------------- red guides */

  /**
   * Red guides live outside the selection entry on purpose: the selection
   * disappears the frame the task settles, while the guides must linger for
   * 250ms and then fade, so they need their own life cycle.
   */
  private paintRed(id: string, x: number, y: number, now: number): void {
    let entry = this.red.get(id);
    if (!entry) entry = this.createRed(id, x, y, now);
    entry.targetX = x;
    entry.targetY = y;
  }

  private createRed(id: string, x: number, y: number, now: number): RedGuide {
    // Slide from wherever the last guide was painted, not from nowhere: a
    // target change must read as movement (module 10 contract).
    const fromX = this.lastRedX ?? x;
    const fromY = this.lastRedY ?? y;

    const v = document.createElementNS(SVGNS, 'line');
    v.setAttribute('class', 'cs-guide');
    v.setAttribute('data-axis', 'v');
    v.setAttribute('stroke', RED);
    v.setAttribute('stroke-width', '1');
    v.setAttribute('x1', f(fromX));
    v.setAttribute('x2', f(fromX));
    v.setAttribute('y1', '0');
    v.setAttribute('y2', String(window.innerHeight));
    v.setAttribute('opacity', '1');
    v.style.filter = 'drop-shadow(0 0 6px rgba(242,72,34,.35))';

    const h = document.createElementNS(SVGNS, 'line');
    h.setAttribute('class', 'cs-guide');
    h.setAttribute('data-axis', 'h');
    h.setAttribute('stroke', RED);
    h.setAttribute('stroke-width', '1');
    h.setAttribute('x1', '0');
    h.setAttribute('x2', String(window.innerWidth));
    h.setAttribute('y1', f(fromY));
    h.setAttribute('y2', f(fromY));
    h.setAttribute('opacity', '1');
    h.style.filter = 'drop-shadow(0 0 6px rgba(242,72,34,.35))';

    this.guideLayer.append(v, h);

    const entry: RedGuide = {
      v,
      h,
      fromX,
      fromY,
      targetX: x,
      targetY: y,
      t0: now,
      landed: false,
      flashAt: 0,
      curX: fromX,
      curY: fromY,
      fadeAt: null,
      lastPaint: '',
    };
    this.red.set(id, entry);
    return entry;
  }

  private startRedFade(id: string, now: number): void {
    const entry = this.red.get(id);
    if (!entry || entry.fadeAt !== null) return;
    entry.fadeAt = now + RED_FADE_DELAY_MS;
  }

  /** Per-frame: ease, flash on arrival, then fade out once the task settled. */
  private advanceRed(now: number): void {
    for (const [id, entry] of [...this.red.entries()]) {
      const p = Math.min(1, Math.max(0, (now - entry.t0) / RED_EASE_MS));
      const eased = 1 - Math.pow(1 - p, 3);
      let cx = entry.fromX + (entry.targetX - entry.fromX) * eased;
      let cy = entry.fromY + (entry.targetY - entry.fromY) * eased;
      if (p >= 1) {
        if (!entry.landed) {
          entry.landed = true;
          entry.flashAt = now;
          // Red guide arriving on the target's left / top: one snap cue.
          sfx.snap(entry.targetX / Math.max(1, window.innerWidth));
        }
        // Landed guides follow the live rect exactly, so scrolling never
        // leaves them behind.
        cx = entry.targetX;
        cy = entry.targetY;
      }
      entry.curX = cx;
      entry.curY = cy;

      let op = 1;
      if (entry.landed) {
        const k = (now - entry.flashAt) / RED_FLASH_MS;
        if (k >= 0 && k < 1) op = 1 - 0.45 * Math.sin(Math.PI * k);
      }

      if (entry.fadeAt !== null) {
        if (entry.v.dataset.fading !== '1') {
          entry.v.dataset.fading = '1';
          entry.h.dataset.fading = '1';
        }
        if (now >= entry.fadeAt) {
          const k = Math.min(1, (now - entry.fadeAt) / RED_FADE_MS);
          op = Math.min(op, 1 - k);
          if (k >= 1) {
            entry.v.remove();
            entry.h.remove();
            this.red.delete(id);
            continue;
          }
        }
      }

      const paint = `${cx.toFixed(1)}|${cy.toFixed(1)}|${op.toFixed(2)}`;
      if (paint !== entry.lastPaint) {
        entry.lastPaint = paint;
        entry.v.setAttribute('x1', f(cx));
        entry.v.setAttribute('x2', f(cx));
        entry.h.setAttribute('y1', f(cy));
        entry.h.setAttribute('y2', f(cy));
        entry.v.setAttribute('opacity', f(op));
        entry.h.setAttribute('opacity', f(op));
      }
      // Lengths only follow the window; a scroll never rewrites them.
      const viewportKey = `${window.innerWidth}|${window.innerHeight}`;
      if (viewportKey !== this.redViewportKey) {
        this.redViewportKey = viewportKey;
        entry.v.setAttribute('y2', String(window.innerHeight));
        entry.h.setAttribute('x2', String(window.innerWidth));
      }
      this.lastRedX = cx;
      this.lastRedY = cy;
    }
  }

  /* --------------------------------------------------------- info card */

  private createInfo(): InfoEntry {
    const card = document.createElement('div');
    card.className = 'cs-info-card';
    card.setAttribute('role', 'note');
    card.setAttribute('aria-label', t('workspace.selectionInfo'));

    const title = document.createElement('span');
    title.className = 'cs-info-title';
    title.textContent = t('workspace.selectionInfo');

    const label = document.createElement('span');
    label.className = 'cs-info-label';

    const grid = document.createElement('div');
    grid.className = 'cs-info-grid';
    const values = {} as Record<'x' | 'y' | 'w' | 'h', HTMLSpanElement>;
    for (const key of ['x', 'y', 'w', 'h'] as const) {
      const name = document.createElement('span');
      name.className = 'cs-info-key';
      name.textContent = key.toUpperCase();
      const value = document.createElement('span');
      value.className = 'cs-info-value';
      value.dataset.info = key;
      values[key] = value;
      grid.append(name, value);
    }

    card.append(title, label, grid);
    this.infoLayer.appendChild(card);

    return {
      card,
      title,
      label,
      values,
      data: { visible: true, x: 0, y: 0, w: 0, h: 0, label: '' },
      // Measured lazily on the first flush, then only when the text changes.
      measureKey: '',
      dirty: true,
      width: 0,
      height: 0,
      seq: 0,
    };
  }

  private paintInfo(id: string, el: Element, rect: DOMRect, W: number, H: number): void {
    const entry = this.selections.get(id);
    if (!entry) return;
    const info = entry.info;
    info.seq = ++this.infoSeq;

    // Re-read the language every frame so a live zh / en switch repaints the
    // title instead of freezing the one captured at selection time.
    const title = t('workspace.selectionInfo');
    if (info.title.textContent !== title) info.title.textContent = title;

    const label = nodeLabel(el);
    if (info.label.textContent !== label) info.label.textContent = label;

    const x = Math.round(rect.left);
    const y = Math.round(rect.top);
    const w = Math.round(rect.width);
    const h = Math.round(rect.height);
    const next: Record<'x' | 'y' | 'w' | 'h', number> = { x, y, w, h };
    for (const key of ['x', 'y', 'w', 'h'] as const) {
      const text = String(next[key]);
      if (info.values[key].textContent !== text) info.values[key].textContent = text;
    }

    info.data = { visible: true, x, y, w, h, label };
    this.positionInfo(info, rect, W, H);
  }

  /**
   * Anchor the card to the selection's top-right; fall back to top-left when
   * the right edge would overflow, and to below when neither fits. Every
   * branch stays inside the fixed 20px ruler strip.
   *
   * The card is positioned with `transform` only (module 13): no `left` / `top`
   * write per frame. Its box is measured once per *text change* and the read
   * is deferred to the next frame's read phase (see `flushMeasures`), so a
   * moving selection never forces a layout in the middle of the paint loop.
   */
  private positionInfo(info: InfoEntry, rect: DOMRect, W: number, H: number): void {
    // Only a *length* change can resize the card (tabular numbers, one line),
    // so the key is the printed length of every field — a digit that flips
    // 9 → 8 keeps the box and costs no layout read at all.
    const key = `${info.label.textContent?.length}|${info.values.x.textContent?.length}|${info.values.y.textContent?.length}|${info.values.w.textContent?.length}|${info.values.h.textContent?.length}`;
    if (key !== info.measureKey) {
      info.measureKey = key;
      info.dirty = true;
    }
    // A card that has never been measured falls back to its padded empty box;
    // the very next frame replaces it with the real one.
    const cw = info.width || CARD_FALLBACK_WIDTH;
    const ch = info.height || CARD_FALLBACK_HEIGHT;
    let left = rect.right + 8;
    let top = rect.top - ch - 8;

    if (left + cw > W - 4) left = rect.left - cw - 8;
    if (left < RULER + 4) {
      left = Math.max(RULER + 4, rect.left);
      top = rect.bottom + 8;
    }
    if (top < RULER + 4) top = Math.max(RULER + 4, rect.top - ch - 8);
    if (top + ch > H - 4) top = Math.max(RULER + 4, rect.top - ch - 8);
    if (left + cw > W - 4) left = Math.max(RULER + 4, W - cw - 4);
    if (left < RULER + 4) left = RULER + 4;

    info.card.style.transform = `translate3d(${f(left)}px, ${f(top)}px, 0)`;
  }

  /**
   * One layout read per dirty card, and none in the common case: the size is
   * only re-measured when the printed text changed, at the top of the frame,
   * before this frame writes anything.
   */
  private flushMeasures(): void {
    for (const entry of this.selections.values()) {
      const info = entry.info;
      if (!info.dirty) continue;
      info.dirty = false;
      info.width = info.card.offsetWidth;
      info.height = info.card.offsetHeight;
    }
  }

  /* ------------------------------------------------------------ placeholder */

  private showSelectionPlaceholder(id: string, node: Element): void {
    const key = `sel:${id}`;
    const existing = this.placeholders.get(key);
    if (existing) {
      existing.node = node;
      this.placePlaceholder(existing);
      return;
    }
    const entry = this.makePlaceholder(node, 'selection');
    this.placeholders.set(key, entry);
    this.placePlaceholder(entry);
  }

  /** Media node added to the page: cover it, wipe in left-to-right, then go. */
  private sweepIn(node: Element): void {
    if (this.destroyed) return;
    if (this.sweeps.has(node)) return;
    this.sweeps.add(node);

    const key = `sweep:${++this.placeholderSeq}`;
    const entry = this.makePlaceholder(node, 'sweep');
    this.placeholders.set(key, entry);
    this.placePlaceholder(entry);

    entry.el.style.clipPath = 'inset(0 100% 0 0)';
    const animation = entry.el.animate(
      [{ clipPath: 'inset(0 100% 0 0)' }, { clipPath: 'inset(0 0 0 0)' }],
      { duration: 220, easing: 'ease-out', fill: 'forwards' },
    );
    const finish = (): void => this.removePlaceholder(key, true);
    animation.finished.then(finish).catch(finish);
    entry.timer = window.setTimeout(finish, 240);
  }

  private makePlaceholder(node: Element, kind: 'sweep' | 'selection'): PlaceholderEntry {
    const el = document.createElement('div');
    el.className = 'cs-media-placeholder';
    el.setAttribute('role', 'img');
    el.setAttribute('aria-label', t('workspace.mediaPlaceholder'));
    el.innerHTML = MEDIA_ICON;
    this.placeholderLayer.appendChild(el);
    return { el, node, kind, timer: null };
  }

  private placePlaceholder(entry: PlaceholderEntry): void {
    if (!entry.node.isConnected) {
      entry.el.remove();
      return;
    }
    const rect = entry.node.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) {
      entry.el.style.width = '0px';
      entry.el.style.height = '0px';
      return;
    }
    entry.el.style.left = `${f(rect.left)}px`;
    entry.el.style.top = `${f(rect.top)}px`;
    entry.el.style.width = `${f(rect.width)}px`;
    entry.el.style.height = `${f(rect.height)}px`;
  }

  private refreshPlaceholders(): void {
    for (const [key, entry] of [...this.placeholders.entries()]) {
      if (entry.kind === 'sweep') {
        // The insertion animation rescales the node for ~480ms; follow it
        // until the 220ms sweep is over.
        if (!entry.node.isConnected) this.removePlaceholder(key, true);
        else this.placePlaceholder(entry);
      }
    }
  }

  private removePlaceholder(key: string, removeNode: boolean): void {
    const entry = this.placeholders.get(key);
    if (!entry) return;
    this.placeholders.delete(key);
    if (entry.timer !== null) window.clearTimeout(entry.timer);
    if (removeNode) entry.el.remove();
  }
}

/* -------------------------------------------------------------------------- */

function createSvg(): SVGSVGElement {
  const svg = document.createElementNS(SVGNS, 'svg');
  svg.setAttribute('aria-hidden', 'true');
  return svg;
}

function collectMedia(node: Element): Element[] {
  if (MEDIA_TAGS.has(node.tagName)) return [node];
  const found: Element[] = [];
  for (const child of Array.from(node.querySelectorAll(MEDIA_SELECTOR))) found.push(child);
  return found;
}

function isMedia(el: Element): boolean {
  return MEDIA_TAGS.has(el.tagName);
}

function setRect(el: SVGRectElement, x: number, y: number, w: number, h: number): void {
  el.setAttribute('x', f(x));
  el.setAttribute('y', f(y));
  el.setAttribute('width', f(w));
  el.setAttribute('height', f(h));
}

function setHandle(el: SVGRectElement, cx: number, cy: number): void {
  el.setAttribute('x', f(cx - 3.5));
  el.setAttribute('y', f(cy - 3.5));
}

function setLine(el: SVGLineElement, x1: number, y1: number, x2: number, y2: number): void {
  el.setAttribute('x1', f(x1));
  el.setAttribute('y1', f(y1));
  el.setAttribute('x2', f(x2));
  el.setAttribute('y2', f(y2));
}

function f(value: number): string {
  return (Math.round(value * 10) / 10).toString();
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/** Cyan leaders snap to a 10px multiple when it is within 5px. */
function snap10(value: number): number {
  const nearest = Math.round(value / SNAP_STEP) * SNAP_STEP;
  return Math.abs(value - nearest) <= SNAP_TOLERANCE ? nearest : value;
}

/** `tag#id`, else `tag.class`, else `tag` — the card's node label. */
function nodeLabel(el: Element): string {
  const tag = el.tagName.toLowerCase();
  if (el.id) return `${tag}#${el.id}`;
  const first = (el.getAttribute('class') || '').trim().split(/\s+/).filter(Boolean)[0];
  return first ? `${tag}.${first}` : tag;
}

function injectStyles(): void {
  if (stylesInjected) return;
  stylesInjected = true;
  const style = document.createElement('style');
  style.dataset.cursorSwarmWorkspace = '';
  style.textContent = `
.cs-work-surface{position:fixed;inset:0;pointer-events:none;overflow:visible;z-index:2147482100}
.cs-work-svg{position:absolute;left:0;top:0;width:100%;height:100%;overflow:visible;pointer-events:none;z-index:1}
.cs-work-placeholders{position:absolute;inset:0;pointer-events:none;z-index:2}
.cs-rulers{position:absolute;inset:0;pointer-events:none;z-index:3;opacity:1;
  transition:opacity .3s ease}
.cs-ruler{position:absolute;background:#2c2c2c;pointer-events:none;overflow:hidden}
.cs-ruler svg{display:block}
.cs-ruler-top{top:0;left:0;right:0;height:20px;border-bottom:1px solid #3a3a3a}
.cs-ruler-left{top:0;left:0;bottom:0;width:20px;border-right:1px solid #3a3a3a}
.cs-ruler-corner{position:absolute;top:0;left:0;width:20px;height:20px;background:#2c2c2c;z-index:4}
.cs-corner-cross{display:block;position:absolute;left:0;top:0;pointer-events:none}
.cs-rtext{font:500 9px "Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;fill:#8c8c8c}
.cs-work-badges{position:absolute;inset:0;pointer-events:none;z-index:5}
.cs-work-info{position:absolute;inset:0;pointer-events:none;z-index:6}
.cs-info-card{position:absolute;left:0;top:0;padding:7px 9px 8px;border-radius:8px;background:rgba(30,30,30,.94);
  -webkit-backdrop-filter:blur(12px);backdrop-filter:blur(12px);color:#fff;
  font:500 11px/15px "Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;white-space:nowrap;
  box-shadow:0 6px 20px rgba(0,0,0,.32),inset 0 0 0 1px rgba(255,255,255,.07);pointer-events:none}
.cs-info-card[data-veiled="1"]{opacity:0;visibility:hidden}
.cs-info-title{display:block;font:500 10px/14px "Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
  color:#cfcfcf;letter-spacing:.04em;margin-bottom:1px}
.cs-info-label{display:block;font-weight:600;margin-bottom:4px;font-variant-numeric:tabular-nums}
.cs-info-grid{display:grid;grid-template-columns:auto 1fr;column-gap:10px;font-variant-numeric:tabular-nums}
.cs-info-key{color:#9aa0a6}
.cs-info-value{color:#fff;text-align:right}
.cs-size-badge{position:absolute;left:0;top:0;padding:1px 4px;border-radius:2px;background:${BLUE};
  color:#fff;font:600 11px/16px "Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;white-space:nowrap;
  font-variant-numeric:tabular-nums;pointer-events:none;box-shadow:0 2px 8px rgba(0,0,0,.28);
  will-change:transform}
.cs-media-placeholder{position:absolute;left:0;top:0;background:#d9d9d9;border:1px dashed #8a8a8a;
  box-sizing:border-box;display:flex;align-items:center;justify-content:center;pointer-events:none;overflow:hidden}
.cs-media-placeholder svg{width:24px;height:24px;flex:none}
`;
  document.head.appendChild(style);
}

