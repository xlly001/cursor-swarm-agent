/**
 * Shared drag gesture: a cursor is eased along a straight screen line while a
 * caller-painted overlay follows its progress.
 *
 * Both the text-box ghost and the create frame are "the cursor holds the
 * button down and drags an outline", so the motion lives here instead of
 * being duplicated per animator (reference `moveTo(..., {drag:true})`,
 * swarm.js:2576-2590).
 */

import type { CursorAgent } from './cursor.ts';

export interface DragPoint {
  x: number;
  y: number;
}

export function easeOutCubic(t: number): number {
  return 1 - Math.pow(1 - t, 3);
}

/** Drives `cursor.follow()` frame by frame; `onStep` gets the eased 0..1. */
export function dragCursorBox(
  cursor: CursorAgent,
  from: DragPoint,
  to: DragPoint,
  duration: number,
  onStep: (progress: number) => void,
): Promise<void> {
  return new Promise((resolve) => {
    const started = performance.now();
    const step = (now: number): void => {
      const t = Math.min(1, Math.max(0, (now - started) / Math.max(1, duration)));
      const eased = easeOutCubic(t);
      cursor.follow(from.x + (to.x - from.x) * eased, from.y + (to.y - from.y) * eased);
      onStep(eased);
      if (t < 1) {
        requestAnimationFrame(step);
        return;
      }
      resolve();
    };
    requestAnimationFrame(step);
  });
}
