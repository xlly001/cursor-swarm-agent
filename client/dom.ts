import { resolveAutoId } from './dom-ids.ts';
import { swIdFromSelector } from '../shared/node-id.ts';

export function resolveElement(selector: string): HTMLElement | null {
  try {
    const el = document.querySelector(selector);
    if (el instanceof HTMLElement) return el;
  } catch {
    // Invalid selector: fall through to the id fallback below.
  }
  // A `sw-` id can be missing at runtime (a framework remount, a node the
  // transform skipped). Recompute it from the DOM instead of failing the task.
  const autoId = swIdFromSelector(selector);
  return autoId ? resolveAutoId(autoId) : null;
}

/**
 * Structural tasks may be enqueued before their target exists (a create op
 * that is still animating). Poll on rAF until the node shows up, then give
 * up and let the task fail instead of blocking the queue forever.
 */
export async function resolveElementWhenReady(
  selector: string,
  timeoutMs = 3000,
): Promise<HTMLElement | null> {
  const immediate = resolveElement(selector);
  if (immediate) return immediate;

  return new Promise((resolve) => {
    const started = performance.now();
    let settled = false;
    let raf = 0;
    let timer = 0;

    const finish = (value: HTMLElement | null): void => {
      if (settled) return;
      settled = true;
      cancelAnimationFrame(raf);
      window.clearTimeout(timer);
      resolve(value);
    };

    const poll = (): void => {
      const el = resolveElement(selector);
      if (el) {
        finish(el);
        return;
      }
      if (performance.now() - started >= timeoutMs) {
        finish(null);
        return;
      }
      raf = requestAnimationFrame(poll);
    };

    raf = requestAnimationFrame(poll);
    // rAF stalls in a hidden tab; this timer keeps the promise from hanging.
    timer = window.setTimeout(() => finish(resolveElement(selector)), timeoutMs + 60);
  });
}

export function reducedMotion(): boolean {
  return (
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

const PROTECTED_IDS = new Set(['app']);

/**
 * Nodes the overlay must never remove or detach: the document scaffolding,
 * the demo root, and its own cursor / fx layers.
 */
export function isProtectedNode(el: Element): boolean {
  if (el === document.body || el === document.documentElement || el === document.head) return true;
  if (el.id && PROTECTED_IDS.has(el.id)) return true;
  return (
    el.classList.contains('cs-layer') ||
    el.classList.contains('cs-fx-layer') ||
    el.classList.contains('cs-hud') ||
    el.classList.contains('cs-cursor')
  );
}

export function getDirectText(el: HTMLElement): string {
  let text = '';
  for (const node of Array.from(el.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE) text += node.textContent || '';
  }
  return text;
}

export function setDirectText(el: HTMLElement, text: string): void {
  for (const node of Array.from(el.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE) el.removeChild(node);
  }
  el.appendChild(document.createTextNode(text));
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function flashElement(el: HTMLElement, color = '#7dd3fc'): void {
  const animation = el.animate(
    [
      { boxShadow: `0 0 0 0 ${color}00` },
      { boxShadow: `0 0 0 4px ${color}88` },
      { boxShadow: `0 0 0 0 ${color}00` },
    ],
    { duration: 520, easing: 'ease-out' },
  );
  void animation.finished.catch(() => undefined);
}

export function rectOf(el: Element): DOMRect {
  return el.getBoundingClientRect();
}
