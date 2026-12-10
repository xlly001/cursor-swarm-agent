import type { BridgeOp } from '../shared/types.ts';
import type { CursorAgent } from './cursor.ts';
import { sleep } from './dom.ts';
import type { Task } from './scheduler.ts';
import { viewport } from './viewport.ts';

/**
 * The DOM → runtime bridge.
 *
 * The overlay only ever edits the DOM, so a Three.js scene, a canvas chart or a
 * WebGL material is out of its reach — until the page registers a target here.
 * A target is a tiny contract: where the cursor should stand (`element`), how to
 * write a property (`set`), optionally how to read it (`get`) and how to fire a
 * method (`call`). Everything after that looks like any other task: the cursor
 * flies to the anchor, presses, the value tweens on the same clock, releases.
 *
 * The page owns the renderer, so the page stays the only thing that touches it.
 * That is also why this cannot go through a DOM query: `#scene` has no idea what
 * `rotateY` means, and guessing would be a lie.
 */
export interface BridgeTarget {
  /** DOM node the cursor hovers (canvas, wrapper, a legend, …). */
  element?: HTMLElement | null;
  /** Write one property. Receives interpolated numbers / hex strings. */
  set?: (prop: string, value: unknown) => void;
  /** Read one property, used as the tween's start when `from` is absent. */
  get?: (prop: string) => unknown;
  /** Imperative escape hatch for `action: 'call'`. */
  call?: (prop: string, args: unknown[]) => unknown;
  /** Human label shown in `list()` / diagnostics. */
  description?: string;
}

export type BridgeRegistry = Record<string, BridgeTarget>;

const targets = new Map<string, BridgeTarget>();
let installed = false;

/** Register (or replace) one or more targets. Returns the keys it accepted. */
export function registerBridgeTargets(registry: BridgeRegistry): string[] {
  const keys: string[] = [];
  for (const [key, target] of Object.entries(registry ?? {})) {
    if (!key || !target || typeof target !== 'object') continue;
    targets.set(key, target);
    keys.push(key);
  }
  return keys;
}

export function unregisterBridgeTarget(key: string): boolean {
  return targets.delete(key);
}

export function bridgeTarget(key: string): BridgeTarget | undefined {
  return targets.get(key);
}

export function listBridgeTargets(): Array<{ key: string; description?: string; anchor: boolean }> {
  return [...targets.entries()].map(([key, target]) => ({
    key,
    description: target.description,
    anchor: Boolean(target.element),
  }));
}

/**
 * `window.cursorSwarmBridge` — the public handle a page uses. Nothing else in
 * the overlay is required knowledge for a host: register once, then send a
 * `bridge` op from the CLI / MCP / SDK.
 */
export const cursorSwarmBridge = {
  register: registerBridgeTargets,
  unregister: unregisterBridgeTarget,
  list: listBridgeTargets,
  has: (key: string): boolean => targets.has(key),
  version: '0.1.0',
};

/** Installs the global handle once; safe to call on every overlay boot. */
export function installBridgeGlobal(): void {
  if (installed) return;
  installed = true;
  (window as unknown as { cursorSwarmBridge?: typeof cursorSwarmBridge }).cursorSwarmBridge =
    cursorSwarmBridge;
}

/* -------------------------------------------------------------------------- */
/* Animation                                                                  */
/* -------------------------------------------------------------------------- */

const FLIGHT_MS = 560;
const DEFAULT_TWEEN_MS = 900;

/** Numbers interpolate linearly; `#rrggbb` interpolates per channel. */
function interpolate(from: unknown, to: unknown, t: number): unknown {
  if (typeof from === 'number' && typeof to === 'number') return from + (to - from) * t;
  const a = typeof from === 'string' ? parseColor(from) : null;
  const b = typeof to === 'string' ? parseColor(to) : null;
  if (a && b) {
    const mix = (i: number): number => Math.round(a[i] + (b[i] - a[i]) * t);
    return `#${[0, 1, 2].map((i) => mix(i).toString(16).padStart(2, '0')).join('')}`;
  }
  return t < 1 ? from : to;
}

function parseColor(value: string): [number, number, number] | null {
  const hex = /^#([0-9a-f]{6})$/i.exec(value.trim());
  if (!hex) return null;
  const n = Number.parseInt(hex[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

const easeInOut = (t: number): number => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

/**
 * One bridge task: fly to the anchor, press, tween (or set / call), release.
 * Throws when the page never registered the target — the scheduler turns that
 * into a visible `unsupported` chip instead of a silent no-op.
 */
export async function animateBridge(
  task: Task & { kind: 'bridge' },
  cursor: CursorAgent,
  fxLayer: HTMLElement,
): Promise<void> {
  const target = targets.get(task.target);
  if (!target) throw new Error(`bridge target not registered: ${task.target}`);

  const anchor = target.element ?? null;
  if (anchor) await viewport.ensureRectVisible(anchor.getBoundingClientRect(), { element: anchor });
  const rect = anchor?.getBoundingClientRect() ?? null;
  const point = rect
    ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
    : { x: window.innerWidth / 2, y: window.innerHeight / 2 };

  const ring = anchor ? createRing(anchor, cursor.color) : null;
  if (ring) fxLayer.appendChild(ring);

  try {
    cursor.work(task.id);
    cursor.follow(point.x, point.y);
    await cursor.flyTo(point.x, point.y, FLIGHT_MS);

    if (task.action === 'call') {
      if (typeof target.call !== 'function') {
        throw new Error(`bridge target ${task.target} has no call()`);
      }
      cursorDrag(cursor);
      target.call(task.prop, task.args ?? []);
      await sleep(220);
      cursorRelease(cursor);
      return;
    }

    if (typeof target.set !== 'function') {
      throw new Error(`bridge target ${task.target} has no set()`);
    }

    const duration = Math.max(0, Number(task.duration ?? (task.action === 'set' ? 0 : DEFAULT_TWEEN_MS)));
    const startValue =
      task.from !== undefined ? task.from : typeof target.get === 'function' ? target.get(task.prop) : task.to;
    const endValue = task.to;

    if (!duration) {
      cursorDrag(cursor);
      target.set(task.prop, endValue);
      await sleep(180);
      cursorRelease(cursor);
      return;
    }

    cursorDrag(cursor);
    const startedAt = performance.now();
    // The page writes on every frame here on purpose: a mesh rotation is not a
    // CSS transition, so the tween has to be computed and pushed by someone.
    await new Promise<void>((resolve) => {
      const step = (): void => {
        const elapsed = performance.now() - startedAt;
        const t = Math.min(1, elapsed / duration);
        target.set?.(task.prop, interpolate(startValue, endValue, easeInOut(t)));
        if (t < 1) requestAnimationFrame(step);
        else resolve();
      };
      requestAnimationFrame(step);
    });
    cursorRelease(cursor);
    await sleep(80);
  } finally {
    ring?.remove();
    cursorRelease(cursor);
  }
}

/** Press state + a tiny drag wobble, so the gesture reads as "grabbing". */
function cursorDrag(cursor: CursorAgent): void {
  cursor.press = 1;
  const origin = { x: cursor.screenX, y: cursor.screenY };
  let frame = 0;
  const wobble = (): void => {
    frame += 1;
    if (frame > 90 || cursor.press === 0) return;
    cursor.follow(origin.x + Math.sin(frame / 6) * 6, origin.y + Math.cos(frame / 7) * 5);
    requestAnimationFrame(wobble);
  };
  requestAnimationFrame(wobble);
}

function cursorRelease(cursor: CursorAgent): void {
  cursor.press = 0;
}

function createRing(el: HTMLElement, color: string): HTMLElement {
  const rect = el.getBoundingClientRect();
  const ring = document.createElement('div');
  ring.className = 'cs-style-ring';
  ring.setAttribute('aria-hidden', 'true');
  Object.assign(ring.style, {
    position: 'fixed',
    left: `${rect.left - 3}px`,
    top: `${rect.top - 3}px`,
    width: `${Math.max(0, rect.width) + 6}px`,
    height: `${Math.max(0, rect.height) + 6}px`,
    border: `2px solid ${color}`,
    borderRadius: '10px',
    boxShadow: `0 0 0 3px ${color}33, 0 12px 32px ${color}26`,
    pointerEvents: 'none',
    zIndex: '2147482650',
  } as Partial<CSSStyleDeclaration>);
  const animation = ring.animate([{ opacity: 0.95 }, { opacity: 0 }], {
    duration: 900,
    easing: 'ease-out',
    fill: 'forwards',
  });
  void animation.finished.catch(() => undefined);
  return ring;
}
