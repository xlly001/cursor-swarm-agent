/**
 * Mouse position in *world* coordinates, shared by every cursor.
 *
 * The reference keeps the pointer in its own `mouse` field and derives the
 * pointer velocity with an EMA (`tv += (instant - tv) * min(1, dt*18)`,
 * swarm.js:2464-2468). The flock uses the pointer as its orbit target, and the
 * 48px avoidance needs the pointer velocity to reflect the cursor's approach
 * speed, so both live here instead of inside one cursor.
 */

import { viewport } from './viewport.ts';

export interface PointerWorld {
  /** Pointer position in document (world) coordinates. */
  x: number;
  y: number;
  /** Pointer velocity in px/s, EMA smoothed. */
  vx: number;
  vy: number;
  /** False until the first `mousemove` (or after the pointer leaves). */
  active: boolean;
}

export const pointer: PointerWorld = { x: 0, y: 0, vx: 0, vy: 0, active: false };

let lastAt = 0;

/** Feed a real mouse event; positions are converted through the viewport. */
export function trackPointer(clientX: number, clientY: number): void {
  const world = viewport.toWorld(clientX, clientY);
  const now = performance.now();
  if (!pointer.active) {
    pointer.x = world.x;
    pointer.y = world.y;
    pointer.vx = 0;
    pointer.vy = 0;
    pointer.active = true;
    lastAt = now;
    return;
  }
  const dt = Math.max(0.004, (now - lastAt) / 1000);
  const k = Math.min(1, dt * 18);
  pointer.vx += ((world.x - pointer.x) / dt - pointer.vx) * k;
  pointer.vy += ((world.y - pointer.y) / dt - pointer.vy) * k;
  pointer.x = world.x;
  pointer.y = world.y;
  lastAt = now;
}

/** No more pointer in the page: the flock returns to its wandering centre. */
export function clearPointer(): void {
  pointer.active = false;
  pointer.vx = 0;
  pointer.vy = 0;
  lastAt = 0;
}
