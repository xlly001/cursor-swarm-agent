import type { CursorAgent } from './cursor.ts';
import { isProtectedNode, reducedMotion, resolveElement, resolveElementWhenReady, sleep } from './dom.ts';
import { dragCursorBox } from './gesture.ts';
import { t } from './i18n.ts';
import type { Task } from './scheduler.ts';
import { sfx } from './sfx.ts';
import { viewport, type ViewportGeom } from './viewport.ts';

const RED = '#F24822';

/** Screen-x of a point as a viewport ratio, matching the sfx pan mapping. */
function panRatio(x: number): number {
  return x / Math.max(1, window.innerWidth);
}

/**
 * Inserts a node the way the reference does (swarm.js:2760-2801 mirrored for
 * structure): a cross cursor presses at the target's top-left, drags a blue
 * frame with a `W × H` badge to the bottom-right, then the node fills in.
 * Media nodes are swept in by the work surface's own placeholder layer.
 */
export async function animateCreate(
  task: Task & { kind: 'create' },
  cursor: CursorAgent,
  fxLayer: HTMLElement,
): Promise<void> {
  const parent = await resolveElementWhenReady(task.parentSelector);
  if (!parent) throw new Error(`create parent not found: ${task.parentSelector}`);

  await viewport.ensureRectVisible(parent.getBoundingClientRect(), { element: parent });
  cursor.setAnchored(viewport.isViewportAnchored(parent));

  // If the node already exists (HMR or a repeated API call), remove it first
  // so we can animate a single clean insertion instead of producing a duplicate.
  const duplicate = resolveElement(task.selector);
  if (duplicate && duplicate.parentElement === parent) duplicate.remove();

  const template = document.createElement('template');
  template.innerHTML = task.html.trim();
  const node = template.content.firstElementChild as HTMLElement | null;
  if (!node) throw new Error('create op has no element HTML');

  const swid = selectorSwid(task.selector);
  if (swid && !node.hasAttribute('data-sw-id')) node.setAttribute('data-sw-id', swid);

  const parentRect = parent.getBoundingClientRect();
  cursor.work(task.id);
  await cursor.flyTo(
    Math.min(parentRect.right - 18, parentRect.left + 36),
    Math.min(parentRect.bottom - 18, parentRect.top + 34),
    520 + Math.random() * 180,
  );

  const beforeRects = measureFlip(elementChildren(parent));

  node.style.opacity = '0';
  node.style.transform = 'scale(0.98)';
  node.style.transformOrigin = '50% 50%';
  node.style.willChange = 'transform, opacity';
  const reference = parent.children[task.index] || null;
  parent.insertBefore(node, reference);

  const newRect = node.getBoundingClientRect();
  cursor.follow(newRect.left + newRect.width / 2, newRect.top + newRect.height / 2);

  // Siblings close the gap while the frame is being drawn, never after.
  const flipAnimations = flipFrom(beforeRects, 520);
  const frame = await drawCreateFrame(cursor, newRect, fxLayer);
  // The frame just closed on the node's box: one snap for the drawn frame.
  sfx.snap(panRatio(newRect.left + newRect.width / 2));

  cursor.tap();
  const entrance = node.animate(
    [
      { opacity: 0, transform: 'scale(0.98)' },
      { opacity: 1, transform: 'scale(1)' },
    ],
    { duration: 480, delay: 40, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'both' },
  );
  await Promise.all([entrance.finished.catch(() => undefined), ...flipAnimations]);

  entrance.cancel();
  node.style.opacity = '';
  node.style.transform = '';
  node.style.transformOrigin = '';
  node.style.willChange = '';
  frame.remove();
  cursor.setShape('arrow');
  // Landed: the created node's own mid tone, once per insertion.
  sfx.place(panRatio(newRect.left + newRect.width / 2));

  cursor.follow(newRect.left + newRect.width / 2, newRect.top + newRect.height / 2);
  await sleep(160);
}

/**
 * The cross-cursor frame: a fixed 1.5px blue box plus a live `W × H` badge.
 * It also carries `cs-create-outline`, so the existing e2e probe keeps seeing
 * the same outline hook it always did.
 */
async function drawCreateFrame(
  cursor: CursorAgent,
  rect: DOMRect,
  fxLayer: HTMLElement,
): Promise<{ remove: () => void }> {
  const ghost = document.createElement('div');
  ghost.className = 'cs-create-ghost cs-create-outline';
  ghost.setAttribute('role', 'img');
  ghost.setAttribute('aria-label', t('workspace.createGhost'));
  Object.assign(ghost.style, {
    left: `${rect.left.toFixed(2)}px`,
    top: `${rect.top.toFixed(2)}px`,
    width: '0px',
    height: '0px',
  } as Partial<CSSStyleDeclaration>);

  const badge = document.createElement('div');
  badge.className = 'cs-create-ghost-badge';
  badge.textContent = '0 × 0';
  ghost.appendChild(badge);
  fxLayer.appendChild(ghost);

  cursor.setShape('cross');
  await cursor.flyTo(rect.left + 3, rect.top + 3, 300 + Math.random() * 110, 0);
  cursor.tap();

  await dragCursorBox(
    cursor,
    { x: rect.left + 3, y: rect.top + 3 },
    { x: rect.right - 3, y: rect.bottom - 3 },
    300 + Math.random() * 80,
    (progress) => {
      const w = Math.max(0, rect.width * progress);
      const h = Math.max(0, rect.height * progress);
      ghost.style.width = `${w.toFixed(1)}px`;
      ghost.style.height = `${h.toFixed(1)}px`;
      badge.textContent = `${Math.round(w)} × ${Math.round(h)}`;
    },
  );
  cursor.tap();

  return {
    remove: () => {
      ghost
        .animate([{ opacity: 1 }, { opacity: 0 }], {
          duration: 140,
          easing: 'ease-out',
          fill: 'forwards',
        })
        .finished.then(() => ghost.remove())
        .catch(() => ghost.remove());
      window.setTimeout(() => ghost.remove(), 200);
    },
  };
}

/**
 * Delete selection (module 08): a red overlay above the node. The node itself
 * never gets a `filter`, so nothing can linger on it after the task.
 */
function paintDeleteSelection(
  rect: DOMRect,
  fxLayer: HTMLElement,
): { el: HTMLElement; remove: () => void } {
  const el = document.createElement('div');
  el.className = 'cs-delete-selection';
  el.setAttribute('role', 'img');
  el.setAttribute('aria-label', t('workspace.deleteSelection'));
  Object.assign(el.style, {
    left: `${rect.left.toFixed(2)}px`,
    top: `${rect.top.toFixed(2)}px`,
    width: `${rect.width.toFixed(2)}px`,
    height: `${rect.height.toFixed(2)}px`,
    background: 'rgba(242,72,34,.14)',
    border: `2px solid ${RED}`,
  } as Partial<CSSStyleDeclaration>);
  fxLayer.appendChild(el);
  return {
    el,
    remove: () => {
      el.animate([{ opacity: 1 }, { opacity: 0 }], {
        duration: 120,
        easing: 'ease-out',
        fill: 'forwards',
      })
        .finished.then(() => el.remove())
        .catch(() => el.remove());
      window.setTimeout(() => el.remove(), 200);
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Module 01 · delete / move / reorder                                        */
/* -------------------------------------------------------------------------- */

const FLIP_EASING = 'cubic-bezier(.2,.8,.2,1)';
const FLIP_DURATION = 520;

interface WorldBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Every FLIP pair is captured in *world* coordinates. Before and after are
 * taken in one scroll state; if the page scrolled while measuring, the
 * measurement is repeated instead of mixing two coordinate frames.
 */
interface FlipSnapshot {
  epoch: number;
  boxes: Map<HTMLElement, WorldBox>;
}

function toWorldBox(rect: DOMRectReadOnly, geom: ViewportGeom, node?: HTMLElement): WorldBox {
  // `rectToWorld` keeps fixed / pinned sticky nodes in client coordinates, so
  // a scroll between the two snapshots cannot fake a layout shift for them.
  const box = viewport.rectToWorld(rect, geom, node);
  return { x: box.x, y: box.y, width: box.width, height: box.height };
}

function measureFlip(nodes: HTMLElement[]): FlipSnapshot {
  for (let attempt = 0; attempt < 4; attempt++) {
    const epoch = viewport.scrollEpoch;
    const geom = viewport.getGeom();
    const boxes = new Map<HTMLElement, WorldBox>();
    for (const node of nodes) {
      if (!node.isConnected) continue;
      boxes.set(node, toWorldBox(node.getBoundingClientRect(), geom, node));
    }
    const check = viewport.getGeom();
    if (viewport.scrollEpoch === epoch && check.sx === geom.sx && check.sy === geom.sy) {
      return { epoch, boxes };
    }
  }

  const geom = viewport.getGeom();
  const boxes = new Map<HTMLElement, WorldBox>();
  for (const node of nodes) {
    if (node.isConnected) boxes.set(node, toWorldBox(node.getBoundingClientRect(), geom, node));
  }
  return { epoch: viewport.scrollEpoch, boxes };
}

function elementChildren(parent: HTMLElement): HTMLElement[] {
  return Array.from(parent.children).filter(
    (child): child is HTMLElement => child instanceof HTMLElement,
  );
}

/**
 * FLIP compensation from a world-space snapshot. The delta is computed in
 * document units, so a scroll between the before and after measurement can
 * never produce a mixed-frame offset.
 */
function flipFrom(before: FlipSnapshot, duration = FLIP_DURATION): Promise<unknown>[] {
  const pending: Promise<unknown>[] = [];
  if (duration <= 0 || !before.boxes.size) return pending;

  let after: Map<HTMLElement, WorldBox> | null = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const epoch = viewport.scrollEpoch;
    const geom = viewport.getGeom();
    const boxes = new Map<HTMLElement, WorldBox>();
    for (const node of before.boxes.keys()) {
      if (!node.isConnected) continue;
      boxes.set(node, toWorldBox(node.getBoundingClientRect(), geom, node));
    }
    const check = viewport.getGeom();
    if (viewport.scrollEpoch === epoch && check.sx === geom.sx && check.sy === geom.sy) {
      after = boxes;
      break;
    }
  }
  if (!after) return pending;

  for (const [node, beforeBox] of before.boxes) {
    const afterBox = after.get(node);
    if (!afterBox) continue;
    const dx = beforeBox.x - afterBox.x;
    const dy = beforeBox.y - afterBox.y;
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
    const animation = node.animate(
      [{ translate: `${dx.toFixed(2)}px ${dy.toFixed(2)}px` }, { translate: '0px 0px' }],
      { duration, easing: FLIP_EASING },
    );
    pending.push(animation.finished.catch(() => undefined));
  }
  return pending;
}

/** Small localized chip above the target so structural edits are readable. */
function showOpBadge(
  label: string,
  color: string,
  x: number,
  y: number,
  fxLayer: HTMLElement,
): { remove: () => void } {
  const badge = document.createElement('div');
  badge.className = 'cs-op-badge';
  badge.textContent = label;
  badge.style.left = `${Math.round(x)}px`;
  badge.style.top = `${Math.round(y)}px`;
  badge.style.color = color;
  badge.style.borderColor = `${color}88`;
  badge.style.boxShadow = `0 8px 20px rgba(0,0,0,.35), 0 0 14px ${color}55`;
  fxLayer.appendChild(badge);

  const enter = badge.animate(
    [
      { opacity: 0, translate: '0px 6px' },
      { opacity: 1, translate: '0px 0px' },
    ],
    { duration: 180, easing: 'ease-out', fill: 'both' },
  );
  void enter.finished.catch(() => undefined);

  return {
    remove: () => {
      const exit = badge.animate(
        [{ opacity: 1 }, { opacity: 0, translate: '0px -4px' }],
        { duration: 160, easing: 'ease-in', fill: 'forwards' },
      );
      exit.finished.then(() => badge.remove()).catch(() => badge.remove());
    },
  };
}

interface SurfaceState {
  filter: string;
  opacity: string;
  transform: string;
  transition: string;
  willChange: string;
  visibility: string;
}

function readSurface(el: HTMLElement): SurfaceState {
  return {
    filter: el.style.filter,
    opacity: el.style.opacity,
    transform: el.style.transform,
    transition: el.style.transition,
    willChange: el.style.willChange,
    visibility: el.style.visibility,
  };
}

/** Failure must never leave a half-transparent or inverted node behind. */
function restoreSurface(el: HTMLElement, state: SurfaceState): void {
  el.style.filter = state.filter;
  el.style.opacity = state.opacity;
  el.style.transform = state.transform;
  el.style.transition = state.transition;
  el.style.willChange = state.willChange;
  el.style.visibility = state.visibility;
}

/**
 * Delete: fly in with the arrow, mark the node with a red selection overlay
 * for 170ms, scale/fade it out, detach it, then let the siblings close the gap
 * with FLIP. The node is never filter-inverted — the red cue is an overlay.
 */
export async function animateDelete(
  task: Task & { kind: 'delete' },
  cursor: CursorAgent,
  fxLayer: HTMLElement,
): Promise<void> {
  const node = await resolveElementWhenReady(task.selector);
  if (!node) throw new Error(`delete target not found: ${task.selector}`);
  if (isProtectedNode(node)) throw new Error(`refusing to delete a protected node: ${task.selector}`);

  const parent = node.parentElement;
  if (!parent) throw new Error(`delete target has no parent: ${task.selector}`);
  const declaredParent = resolveElement(task.parentSelector);
  if (declaredParent && declaredParent !== parent) {
    console.warn(
      `[cursor-swarm] delete parent mismatch: ${task.parentSelector} is not the parent of ${task.selector}`,
    );
  }

  await viewport.ensureRectVisible(node.getBoundingClientRect(), { element: node });
  cursor.setAnchored(viewport.isViewportAnchored(node));
  const rect = node.getBoundingClientRect();
  const surface = readSurface(node);
  const badge = showOpBadge(
    t('op.delete'),
    cursor.color,
    rect.left + Math.min(rect.width / 2, 48),
    rect.top,
    fxLayer,
  );
  const instant = reducedMotion();
  let exit: Animation | null = null;
  let removed = false;
  let selection: { el: HTMLElement; remove: () => void } | null = null;

  cursor.setShape('arrow');
  cursor.work(task.id);
  cursor.follow(rect.left + rect.width / 2, rect.top + rect.height / 2);

  try {
    if (!instant) {
      await cursor.flyTo(
        rect.left + Math.min(rect.width / 2, 48),
        rect.top + rect.height / 2,
        460 + Math.random() * 180,
      );
    }
    cursor.tap();

    // 1. Red selection overlay: reads as "grabbed by the cursor", and the
    //    node keeps its own pixels (no invert / difference blending).
    selection = paintDeleteSelection(rect, fxLayer);
    // Confirming the grab: one short snap, then the node leaves.
    sfx.snap(panRatio(rect.left + rect.width / 2));
    node.style.willChange = 'opacity, transform';
    node.style.transition = instant ? '' : 'opacity 140ms ease-out';
    await sleep(instant ? 0 : 170);

    // 2. Exit animation, not an instant removal.
    if (!instant) {
      exit = node.animate(
        [
          { opacity: 1, transform: 'scale(1)' },
          { opacity: 0, transform: 'scale(.92)' },
        ],
        { duration: 300, easing: 'cubic-bezier(.4,0,.2,1)', fill: 'both' },
      );
      await exit.finished.catch(() => undefined);
    }

    // 3. Detach, then let surviving siblings close the gap.
    const siblings = elementChildren(parent).filter((child) => child !== node);
    const beforeRects = measureFlip(siblings);
    node.remove();
    removed = true;
    // The slot is empty now: one mid tone for the landing point.
    sfx.place(panRatio(rect.left + rect.width / 2));
    await Promise.all(flipFrom(beforeRects, instant ? 0 : FLIP_DURATION));
    await sleep(instant ? 0 : 80);
  } finally {
    restoreSurface(node, surface);
    if (exit) exit.cancel();
    selection?.remove();
    badge.remove();
    if (!removed && node.isConnected) node.style.visibility = surface.visibility;
    cursor.follow(rect.left + rect.width / 2, rect.top + rect.height / 2);
    await sleep(instant ? 0 : 100);
  }
}

/**
 * Move: record both parents' children, atomically re-parent the *same* element
 * with one insertBefore, then FLIP the moved node and both parents' siblings.
 */
export async function animateMove(
  task: Task & { kind: 'move' },
  cursor: CursorAgent,
  fxLayer: HTMLElement,
): Promise<void> {
  const node = await resolveElementWhenReady(task.selector);
  if (!node) throw new Error(`move target not found: ${task.selector}`);
  if (isProtectedNode(node)) throw new Error(`refusing to move a protected node: ${task.selector}`);

  const destination = await resolveElementWhenReady(task.parentSelector);
  if (!destination) throw new Error(`move destination not found: ${task.parentSelector}`);
  if (isProtectedNode(destination)) {
    throw new Error(`refusing to move into a protected node: ${task.parentSelector}`);
  }

  const origin = node.parentElement;
  if (!origin) throw new Error(`move target has no parent: ${task.selector}`);
  const declaredOrigin = resolveElement(task.fromParentSelector);
  if (declaredOrigin && declaredOrigin !== origin) {
    console.warn(
      `[cursor-swarm] move origin mismatch: ${task.fromParentSelector} is not the parent of ${task.selector}`,
    );
  }

  await viewport.ensureRectVisible(node.getBoundingClientRect(), { element: node });
  cursor.setAnchored(viewport.isViewportAnchored(node));
  const rect = node.getBoundingClientRect();
  const surface = readSurface(node);
  const badge = showOpBadge(
    t('op.move'),
    cursor.color,
    rect.left + Math.min(rect.width / 2, 48),
    rect.top,
    fxLayer,
  );
  const instant = reducedMotion();

  // A move is an alt-drag: the reference uses the duplicate-arrow shape.
  cursor.setShape('dup');
  cursor.work(task.id);
  cursor.follow(rect.left + rect.width / 2, rect.top + rect.height / 2);

  try {
    if (!instant) {
      await cursor.flyTo(
        rect.left + Math.min(rect.width / 2, 48),
        rect.top + rect.height / 2,
        460 + Math.random() * 160,
      );
    }
    cursor.tap();

    // Both parents reflow, so every child of both parents is measured.
    const moving = new Set<HTMLElement>([
      ...elementChildren(origin),
      ...elementChildren(destination),
    ]);
    const beforeRects = measureFlip([...moving]);

    // Target index is computed *without* the moved node, so forward moves
    // inside one parent land exactly where the caller asked.
    const targetChildren = elementChildren(destination).filter((child) => child !== node);
    const index = Math.max(0, Math.min(targetChildren.length, Math.trunc(task.index) || 0));
    const reference = targetChildren[index] || null;
    destination.insertBefore(node, reference);

    const flips = flipFrom(beforeRects, instant ? 0 : FLIP_DURATION);
    const afterRect = node.getBoundingClientRect();
    cursor.follow(afterRect.left + afterRect.width / 2, afterRect.top + afterRect.height / 2);
    sfx.place(panRatio(afterRect.left + afterRect.width / 2));
    await Promise.all(flips);
    await sleep(instant ? 0 : 70);
  } finally {
    restoreSurface(node, surface);
    badge.remove();
    cursor.setShape('arrow');
    await sleep(instant ? 0 : 100);
  }
}

/**
 * Reorder: `order` is the complete child order. `append()` moves the existing
 * nodes, then every child FLIPs from its previous slot to its new one.
 */
export async function animateReorder(
  task: Task & { kind: 'reorder' },
  cursor: CursorAgent,
  fxLayer: HTMLElement,
): Promise<void> {
  const parent = await resolveElementWhenReady(task.parentSelector);
  if (!parent) throw new Error(`reorder parent not found: ${task.parentSelector}`);
  if (isProtectedNode(parent)) throw new Error(`refusing to reorder a protected node: ${task.parentSelector}`);

  const nodes: HTMLElement[] = [];
  for (const selector of task.items) {
    const el = await resolveElementWhenReady(selector);
    if (!el) throw new Error(`reorder child not found: ${selector}`);
    if (el.parentElement !== parent) {
      throw new Error(`reorder child is not inside ${task.parentSelector}: ${selector}`);
    }
    if (nodes.includes(el)) throw new Error(`reorder order repeats a child: ${selector}`);
    nodes.push(el);
  }

  const children = elementChildren(parent);
  const missing = children.filter((child) => !nodes.includes(child));
  if (missing.length) {
    console.warn(
      `[cursor-swarm] reorder order incomplete for ${task.parentSelector}; ${missing.length} child(ren) kept at the end`,
    );
  }

  await viewport.ensureRectVisible(parent.getBoundingClientRect(), { element: parent });
  cursor.setAnchored(viewport.isViewportAnchored(parent));
  const rect = parent.getBoundingClientRect();
  const badge = showOpBadge(
    t('op.reorder'),
    cursor.color,
    rect.left + Math.min(rect.width / 2, 64),
    rect.top,
    fxLayer,
  );
  const instant = reducedMotion();

  cursor.work(task.id);
  cursor.follow(rect.left + rect.width / 2, rect.top + 12);

  try {
    if (!instant) {
      await cursor.flyTo(
        rect.left + Math.min(rect.width / 2, 64),
        rect.top + 12,
        440 + Math.random() * 160,
      );
    }

    const beforeRects = measureFlip(children);
    parent.append(...nodes, ...missing);
    sfx.place(panRatio(rect.left + rect.width / 2));
    await Promise.all(flipFrom(beforeRects, instant ? 0 : FLIP_DURATION));
    await sleep(instant ? 0 : 60);
  } finally {
    badge.remove();
    await sleep(instant ? 0 : 100);
  }
}

function selectorSwid(selector: string): string | null {
  const match = selector.match(/^\[data-sw-id="(.+)"\]$/);
  if (!match) return null;
  return match[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\');
}
