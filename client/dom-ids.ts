/**
 * Runtime id fallback for Vue / React pages.
 *
 * The Vite injector gives every static element an id *before* the page runs.
 * This module covers what the transform cannot see: nodes that only exist after
 * a framework renders (mount, HMR remount, async content). It never overwrites
 * a manual `id` or `data-sw-id`, and it only stamps nodes the overlay
 * actually addresses — never a blanket pass over the document, because a
 * blanket pass would put ids inside `v-for` / `.map()` lists that are exactly
 * the nodes those ids cannot describe.
 *
 * Ids are derived from the nearest id-bearing ancestor, which makes them
 * independent of how deep a component sits in the application shell.
 */
import { hash36, swIdFromSelector, SW_ID_PREFIX } from '../shared/node-id.ts';

const pending = new Set<string>();
let index: Map<string, HTMLElement> | null = null;
let observer: MutationObserver | null = null;
let scheduled = 0;
let installed = false;

/** Start watching the document (idempotent). */
export function installDomIds(): void {
  if (installed) return;
  installed = true;
  observer = new MutationObserver((records) => {
    let relevant = false;
    for (const record of records) {
      if (record.type === 'attributes') {
        // Our own stamping must not trigger a new pass.
        if (record.attributeName === 'data-sw-id') continue;
        relevant = true;
      } else if (record.addedNodes.length || record.removedNodes.length) {
        relevant = true;
      }
      if (relevant) break;
    }
    if (!relevant) return;
    schedulePass();
  });
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['id', 'data-sw-id', 'class'],
  });
}

/**
 * Public contract: every element the overlay needs to address gets a stable
 * `sw-` id if it does not already have one. Selectors that do not resolve yet
 * (framework still rendering) are retried after the DOM settles.
 */
export function stampSelectors(selectors: string[]): void {
  for (const selector of selectors) {
    if (!selector) continue;
    const el = query(selector);
    if (el) {
      ensureSwId(el);
      pending.delete(selector);
      continue;
    }
    pending.add(selector);
  }
}

/** `[data-sw-id="sw-abc"]` -> the matching element, computing ids on demand. */
export function resolveAutoId(id: string): HTMLElement | null {
  if (!index) index = buildIndex();
  return index.get(id) ?? null;
}

export function ensureSwId(el: HTMLElement): string {
  const existing = el.getAttribute('data-sw-id');
  if (existing) return existing;
  if (el.id) return el.id;
  const id = autoIdFor(el);
  el.setAttribute('data-sw-id', id);
  index?.set(id, el);
  return id;
}

/** Best-effort id for an element inside a framework-rendered tree. */
export function autoIdFor(el: HTMLElement): string {
  const segments: string[] = [];
  let node: HTMLElement = el;
  let anchor = '';
  while (node && node !== document.body && node.parentElement) {
    const parent: HTMLElement = node.parentElement;
    if (parent !== document.body) {
      const manual = parent.getAttribute('data-sw-id') || parent.id;
      if (manual) {
        anchor = manual;
        break;
      }
    }
    const tag = node.tagName.toLowerCase();
    let ordinal = 0;
    for (const sibling of Array.from(parent.children)) {
      const siblingTag = sibling.tagName.toLowerCase();
      if (siblingTag !== tag) continue;
      ordinal++;
      if (sibling === node) break;
    }
    segments.unshift(`${tag}:nth-of-type(${ordinal})`);
    node = parent;
    if (node === document.body) break;
  }
  const path = segments.join(' > ');
  return `${SW_ID_PREFIX}${hash36(`${anchor}|${path}`)}`;
}

/* -------------------------------------------------------------------------- */

function schedulePass(): void {
  if (scheduled) return;
  // Coalesce a burst of framework mutations into one pass after the frame.
  scheduled = requestAnimationFrame(() => {
    scheduled = 0;
    index = null;
    for (const selector of [...pending]) {
      const el = query(selector);
      if (!el) continue;
      ensureSwId(el);
      pending.delete(selector);
    }
  });
}

function query(selector: string): HTMLElement | null {
  try {
    const el = document.querySelector(selector);
    return el instanceof HTMLElement ? el : null;
  } catch {
    return null;
  }
}

function buildIndex(): Map<string, HTMLElement> {
  const map = new Map<string, HTMLElement>();
  const walk = (root: Element): void => {
    for (const el of Array.from(root.children)) {
      if (!(el instanceof HTMLElement)) continue;
      if (isOverlayNode(el)) continue;
      if (el.hasAttribute('data-sw-id') || el.id) {
        map.set(el.getAttribute('data-sw-id') || el.id, el);
      } else {
        map.set(autoIdFor(el), el);
      }
      walk(el);
    }
  };
  walk(document.body);
  return map;
}

function isOverlayNode(el: HTMLElement): boolean {
  return (
    el.classList.contains('cs-layer') ||
    el.classList.contains('cs-fx-layer') ||
    el.classList.contains('cs-hud') ||
    el.classList.contains('cs-cursor') ||
    el.dataset.cursorSwarm !== undefined
  );
}

/** Convenience for the overlay: stamp every selector in a batch. */
export function stampOpSelectors(selectors: Array<string | undefined>): void {
  const unique = new Set<string>();
  for (const selector of selectors) {
    if (!selector) continue;
    if (swIdFromSelector(selector)) continue; // already addressable by id
    unique.add(selector);
  }
  if (unique.size) stampSelectors([...unique]);
}
