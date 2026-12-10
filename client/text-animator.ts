import { charDiff, codePointToUtf16 } from '../shared/diff.ts';
import type { CursorAgent } from './cursor.ts';
import { flashElement, getDirectText, reducedMotion, resolveElementWhenReady, setDirectText, sleep } from './dom.ts';
import { dragCursorBox } from './gesture.ts';
import { t } from './i18n.ts';
import { playback } from './playback.ts';
import type { Task } from './scheduler.ts';
import { sfx } from './sfx.ts';
import {
  buildTextIndex,
  deleteCodePoint,
  insertTextAt,
  locateForDelete,
  locateForInsert,
  structureSignature,
  textOf,
  totalCodePoints,
  type TextSegment,
} from './text-index.ts';
import { viewport } from './viewport.ts';

interface Point {
  x: number;
  y: number;
  height: number;
}

/** Replacement selection fill (reference blue at 28%): `#0d99ff47`. */
const SELECTION_BLUE = '#0d99ff47';
/** Wider / taller than this and the target is framed with a drag ghost first. */
const TEXT_GHOST_MIN_WIDTH = 140;
/** Reference swarm.js:2809-2821 — the mirror grows through these sizes. */
const TITLE_GROW_STEPS = [24, 32, 40, 48, 56, 64, 72, 88, 104];
/** A growing mirror starts at this size, scaled up to the target afterwards. */
const TITLE_GROW_START = 18;

/**
 * Computed font size that should grow, or `0` when this node is body copy.
 * A `>= 28px` computed size or an `h1` / `h2` tag qualifies (reference
 * 2770 + 2809: `it.fs` decides, the tag is the fallback).
 */
function titleGrowTarget(el: HTMLElement, size: number): number {
  const tag = el.tagName;
  if (size >= 28 || tag === 'H1' || tag === 'H2') return size > TITLE_GROW_START ? size : 0;
  return 0;
}

/** Mirror-only font size + line-height, so the real node keeps its own size. */
function setMirrorFont(
  mirror: HTMLElement,
  size: number,
  lineHeightPx: number,
  baseFont: number,
): void {
  mirror.style.fontSize = `${size}px`;
  if (lineHeightPx > 0 && baseFont > 0) {
    mirror.style.lineHeight = `${(lineHeightPx * (size / baseFont)).toFixed(2)}px`;
  }
}

/**
 * Reference 2809-2821: step the mirror up through the size ladder, letting the
 * caret (`apply`) follow every step. The real node never changes font size —
 * only the mirror does, so the page lands at its authored size. `onStep`
 * receives the ladder index so the caller can pitch one `grow` cue per step.
 */
async function growMirrorFont(
  mirror: HTMLElement,
  target: number,
  lineHeightPx: number,
  baseFont: number,
  apply: () => void,
  onStep?: (step: number) => void,
): Promise<void> {
  const steps = TITLE_GROW_STEPS.filter((size) => size < target && size > TITLE_GROW_START);
  const pause = reducedMotion() ? 16 : 60;
  let step = 0;
  for (const size of [...steps, target]) {
    setMirrorFont(mirror, size, lineHeightPx, baseFont);
    apply();
    onStep?.(step++);
    await sleep(pause);
  }
}

/** Screen-x of a point as a viewport ratio (what the sfx pan is built from). */
function panRatio(x: number): number {
  return x / Math.max(1, window.innerWidth);
}

interface TextBox {
  left: number;
  top: number;
  width: number;
  height: number;
  lineHeight: number;
}

/**
 * Text-box gesture (reference 2772-2801): a cross cursor presses at the content
 * top-left, drags a ghost box to the end of the first line and only then turns
 * into the I-beam that types. Narrow single-line targets go straight to the
 * I-beam, exactly like the reference's `w < 140` shortcut.
 */
async function startTextBoxGesture(
  cursor: CursorAgent,
  box: TextBox,
  fxLayer: HTMLElement,
): Promise<() => void> {
  const lineHeight = Math.max(12, box.lineHeight);
  const wide = box.width > TEXT_GHOST_MIN_WIDTH || box.height > lineHeight * 1.6;

  if (!wide) {
    cursor.setShape('ibeam');
    cursor.tap();
    return () => undefined;
  }

  const ghost = document.createElement('div');
  ghost.className = 'cs-text-ghost';
  ghost.setAttribute('role', 'img');
  ghost.setAttribute('aria-label', t('workspace.textGhost'));
  Object.assign(ghost.style, {
    left: `${box.left.toFixed(2)}px`,
    top: `${box.top.toFixed(2)}px`,
    width: '0px',
    height: '0px',
  } as Partial<CSSStyleDeclaration>);
  const badge = document.createElement('div');
  badge.className = 'cs-text-ghost-badge';
  badge.textContent = `0 × ${Math.round(lineHeight)}`;
  ghost.appendChild(badge);
  fxLayer.appendChild(ghost);

  cursor.setShape('cross');
  // A straight approach into the corner, then the drag itself is straight too.
  await cursor.flyTo(box.left + 2, box.top + 2, 220 + Math.random() * 120, 0);
  cursor.tap();

  const firstLine = Math.min(box.height, lineHeight);
  await dragCursorBox(
    cursor,
    { x: box.left + 2, y: box.top + 2 },
    { x: box.left + box.width, y: box.top + firstLine },
    260 + Math.random() * 90,
    (progress) => {
      const w = Math.max(0, box.width * progress);
      const h = Math.max(0, firstLine * progress);
      ghost.style.width = `${w.toFixed(1)}px`;
      ghost.style.height = `${h.toFixed(1)}px`;
      badge.textContent = `${Math.round(w)} × ${Math.round(h)}`;
    },
  );
  cursor.tap();

  return () => {
    ghost
      .animate([{ opacity: 1 }, { opacity: 0 }], { duration: 120, easing: 'ease-out', fill: 'forwards' })
      .finished.then(() => ghost.remove())
      .catch(() => ghost.remove());
    window.setTimeout(() => ghost.remove(), 200);
  };
}

/**
 * Active mirrors re-align themselves on every scroll signal, so the fixed
 * mirror never lags the real node even before the next character step can
 * notice the epoch change.
 */
const realigners = new Set<() => void>();
let realignersBound = false;

function trackMirror(realign: () => void): () => void {
  realigners.add(realign);
  if (!realignersBound) {
    realignersBound = true;
    viewport.subscribe(() => {
      for (const realign of realigners) realign();
    });
  }
  return () => {
    realigners.delete(realign);
  };
}

function dispatchScrollEvent(name: string, selector: string, mode: string): void {
  document.dispatchEvent(new CustomEvent(name, { detail: { selector, mode } }));
}

/** A point inside the target, clamped into the visible band. */
function entryPoint(rect: DOMRectReadOnly, anchored = false): { x: number; y: number } {
  const x = rect.left + rect.width * 0.5;
  const y = rect.top + Math.min(rect.height * 0.5, 56);
  // A fixed / pinned sticky node lives in the window, not in the scrolling
  // box, so its entry point is clamped against the window viewport instead.
  if (anchored) {
    return {
      x: clamp(x, 24, (window.innerWidth || 0) - 24),
      y: clamp(y, 24, (window.innerHeight || 0) - 24),
    };
  }
  const geom = viewport.getGeom();
  return {
    x: clamp(x, geom.ox + 24, geom.ox + geom.vw - 24),
    y: clamp(y, geom.oy + 24, geom.oy + geom.vh - 24),
  };
}

function mirrorBox(
  el: HTMLElement,
  padLeft: number,
  padRight: number,
  padTop: number,
): { left: number; top: number; width: number; rect: DOMRect } {
  const rect = el.getBoundingClientRect();
  const width = Math.max(24, (el.clientWidth || rect.width) - padLeft - padRight);
  return { left: rect.left + padLeft, top: rect.top + padTop, width, rect };
}

/**
 * Types the new text character by character inside a fixed-size mirror, while
 * the real node stays in layout but is hidden. This is what makes the edit
 * read as "the cursor is writing" instead of "the page replayed a video".
 */
export async function animateText(
  task: Task & { kind: 'text' },
  cursor: CursorAgent,
  fxLayer: HTMLElement,
): Promise<void> {
  const el = await resolveElementWhenReady(task.selector);
  if (!el) throw new Error(`text target not found: ${task.selector}`);

  // Scroll the node into view before anything is measured; rect/style are
  // re-read afterwards so the mirror starts on the post-scroll geometry.
  await viewport.ensureRectVisible(el.getBoundingClientRect(), { element: el });

  // Fixed / pinned sticky nodes never move with the scroll: after this the
  // cursor works in client coordinates for the rest of the task.
  const anchored = viewport.isViewportAnchored(el);
  cursor.setAnchored(anchored);

  const isDeep = task.mode === 'deep' || el.childElementCount > 0;
  if (isDeep) {
    await animateDeepText(task, cursor, fxLayer, el);
    return;
  }

  const liveText = getDirectText(el);
  const beforeText = task.beforeText ?? liveText;
  const afterText = task.afterText;
  const edits =
    task.edits && task.edits.length ? task.edits : charDiff(beforeText, afterText);

  if (beforeText === afterText) {
    flashElement(el, cursor.color);
    return;
  }
  if (!edits.length) {
    setDirectText(el, afterText);
    flashElement(el, cursor.color);
    return;
  }

  const style = getComputedStyle(el);
  let rect = el.getBoundingClientRect();
  if (style.display === 'none' || style.visibility === 'hidden' || rect.width < 2 || rect.height < 2) {
    setDirectText(el, afterText);
    return;
  }

  // Move the cursor onto the (already visible) target before the mirror
  // appears, so the first typing frame has an on-screen cursor.
  const entry = entryPoint(rect, anchored);
  cursor.work(task.id);
  await cursor.flyTo(entry.x, entry.y, 480 + Math.random() * 180);
  rect = el.getBoundingClientRect();

  const padLeft = parseFloat(style.paddingLeft) || 0;
  const padRight = parseFloat(style.paddingRight) || 0;
  const padTop = parseFloat(style.paddingTop) || 0;
  const padBottom = parseFloat(style.paddingBottom) || 0;
  const contentWidth = Math.max(24, (el.clientWidth || rect.width) - padLeft - padRight);
  const lineHeightPx = parseFloat(style.lineHeight) || 0;
  const baseFont = parseFloat(style.fontSize) || 0;
  const growTarget = titleGrowTarget(el, baseFont);

  // Wide or multi-line copy is framed by a cross cursor first, then typed by
  // the I-beam (reference 2772-2801). Narrow copy skips straight to the beam.
  const closeGhost = await startTextBoxGesture(
    cursor,
    {
      left: rect.left + padLeft,
      top: rect.top + padTop,
      width: contentWidth,
      height: Math.max(24, rect.height - padTop - padBottom),
      lineHeight: lineHeightPx || Math.max(16, baseFont * 1.3),
    },
    fxLayer,
  );
  // The drag took ~300ms; re-measure so the mirror starts on live geometry.
  rect = el.getBoundingClientRect();

  const mirror = document.createElement('div');
  mirror.dataset.swMirror = '';
  // Tag the mirror with the selector it is typing for: the element's own text
  // stays at the old value until the swap, so this is the only exact way to
  // tell which target a growing mirror belongs to (probes and tests read it).
  mirror.dataset.swFor = task.selector ?? '';
  mirror.className = 'cs-text-mirror';
  // A growing title types small and grows afterwards (reference 2770).
  const mirrorFont = growTarget ? TITLE_GROW_START : baseFont;
  Object.assign(mirror.style, {
    position: 'fixed',
    left: `${rect.left + padLeft}px`,
    top: `${rect.top + padTop}px`,
    width: `${contentWidth}px`,
    margin: '0',
    padding: '0',
    border: '0',
    boxSizing: 'border-box',
    pointerEvents: 'none',
    background: 'transparent',
    color: style.color,
    fontFamily: style.fontFamily,
    fontSize: style.fontSize,
    fontWeight: style.fontWeight,
    fontStyle: style.fontStyle,
    fontVariant: style.fontVariant,
    fontFeatureSettings: style.fontFeatureSettings,
    lineHeight: growTarget && lineHeightPx ? `${(lineHeightPx * (mirrorFont / baseFont)).toFixed(2)}px` : style.lineHeight,
    letterSpacing: style.letterSpacing,
    wordSpacing: style.wordSpacing,
    textTransform: style.textTransform,
    textAlign: style.textAlign,
    textIndent: style.textIndent,
    direction: style.direction,
    whiteSpace: 'pre-wrap',
    overflow: 'visible',
    transform: 'none',
    zIndex: '2147482000',
  } as Partial<CSSStyleDeclaration>);
  if (mirrorFont !== baseFont) mirror.style.fontSize = `${mirrorFont}px`;

  // Gradient text (background-clip: text) has a transparent `color`; mirroring
  // that verbatim would make the typing invisible. Recreate the gradient on
  // the mirror instead, with a solid fallback for exotic cases.
  if (isTransparentColor(style.color) && style.backgroundImage && style.backgroundImage !== 'none') {
    mirror.style.backgroundImage = style.backgroundImage;
    mirror.style.backgroundSize = style.backgroundSize;
    mirror.style.backgroundPosition = style.backgroundPosition;
    mirror.style.backgroundRepeat = style.backgroundRepeat;
    mirror.style.backgroundClip = 'text';
    (mirror.style as CSSStyleDeclaration & { webkitBackgroundClip?: string }).webkitBackgroundClip = 'text';
    (mirror.style as CSSStyleDeclaration & { webkitTextFillColor?: string }).webkitTextFillColor = 'transparent';
    mirror.style.color = 'transparent';
  } else if (isTransparentColor(style.color)) {
    mirror.style.color = '#e9effc';
  }

  const span = document.createElement('span');
  span.style.display = 'block';
  span.style.whiteSpace = 'pre-wrap';
  span.style.wordBreak = 'break-word';
  span.style.overflowWrap = 'break-word';
  span.style.overflow = 'visible';
  const textNode = document.createTextNode(beforeText);
  span.appendChild(textNode);
  mirror.appendChild(span);
  document.body.appendChild(mirror);

  const caret = document.createElement('div');
  caret.className = 'cs-text-caret';
  caret.style.background = cursor.color;
  caret.style.boxShadow = `0 0 8px ${cursor.color}aa`;
  fxLayer.appendChild(caret);

  const prevVisibility = el.style.visibility;
  el.style.visibility = 'hidden';
  el.setAttribute('aria-busy', 'true');

  const chars = Array.from(beforeText);
  let caretIndex = edits[0]?.index || 0;
  let lastCaret = caretPoint(textNode, span, caretIndex, rect);
  let scrollEpoch = viewport.scrollEpoch;

  let highlightBoxes: HTMLElement[] = [];
  const removeHighlight = () => {
    for (const box of highlightBoxes) {
      box.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 140, easing: 'ease-out' }).finished
        .then(() => box.remove())
        .catch(() => box.remove());
    }
    highlightBoxes = [];
  };

  /**
   * Re-anchor the fixed mirror to the node's *current* client rect and rebuild
   * the caret from the live text index. Called by a scroll signal immediately
   * and again when the typing loop notices the epoch change.
   */
  const realign = (): void => {
    const box = mirrorBox(el, padLeft, padRight, padTop);
    rect = box.rect;
    mirror.style.left = `${box.left}px`;
    mirror.style.top = `${box.top}px`;
    mirror.style.width = `${box.width}px`;
    lastCaret = caretPoint(textNode, span, caretIndex, rect);
    paintCaret(lastCaret);
    cursor.follow(lastCaret.x + 2, lastCaret.y + lastCaret.height / 2);
  };

  const coordinateScroll = async (): Promise<void> => {
    if (viewport.scrollEpoch === scrollEpoch) return;
    viewport.pauses += 1;
    dispatchScrollEvent('cursor-swarm:scroll-pause', task.selector, 'text');
    await viewport.waitForScrollIdle(800);
    removeHighlight();
    realign();
    scrollEpoch = viewport.scrollEpoch;
    dispatchScrollEvent('cursor-swarm:scroll-resume', task.selector, 'text');
  };

  const untrack = trackMirror(realign);
  // A scroll can land while the cursor is still flying in; re-anchor once the
  // subscription exists so the mirror never starts from the stale entry rect.
  realign();
  scrollEpoch = viewport.scrollEpoch;

  paintCaret(lastCaret);
  cursor.follow(lastCaret.x + 2, lastCaret.y + lastCaret.height / 2);
  await cursor.flyTo(lastCaret.x + 2, lastCaret.y + lastCaret.height / 2, 200 + Math.random() * 120);

  try {
    for (const edit of edits) {
      if (edit.type === 'delete') {
        const count = Math.min(Array.from(edit.text).length, chars.length - edit.index);
        if (count <= 0) continue;

        highlightBoxes = paintHighlight(textNode, span, edit.index, count, fxLayer);
        await sleep(150);

        for (let k = count - 1; k >= 0; k--) {
          // Pause freeze point: the character already on screen stays; the
          // next one waits for resume.
          await playback.gate();
          await coordinateScroll();
          const removed = chars.splice(edit.index + k, 1)[0];
          textNode.data = chars.join('');
          caretIndex = edit.index + k;
          lastCaret = caretPoint(textNode, span, caretIndex, rect);
          paintCaret(lastCaret);
          cursor.follow(lastCaret.x + 2, lastCaret.y + lastCaret.height / 2);
          // Backspace is still a keystroke: the visual press stays silent,
          // the key tick carries the sound.
          cursor.tap(true);
          sfx.key(panRatio(lastCaret.x), /\s/.test(removed ?? ''));
          // Backspace runs faster than typing: a replace reads as "quick erase,
          // then write", and the cursor is still the one doing every key.
          await sleep(backspaceDelay());
        }
        removeHighlight();
        await sleep(100);
      } else {
        const inserted = Array.from(edit.text);
        for (let k = 0; k < inserted.length; k++) {
          await playback.gate();
          await coordinateScroll();
          chars.splice(edit.index + k, 0, inserted[k]);
          textNode.data = chars.join('');
          caretIndex = edit.index + k + 1;
          lastCaret = caretPoint(textNode, span, caretIndex, rect);
          paintCaret(lastCaret);
          cursor.follow(lastCaret.x + 2, lastCaret.y + lastCaret.height / 2);
          // Every keystroke is a press pulse, so the cursor stays "held down";
          // the audible part is the key tick, never a second press click.
          cursor.tap(true);
          sfx.key(panRatio(lastCaret.x), /\s/.test(inserted[k]));
          await sleep(typingDelay());
        }
      }
    }

    const finalText = chars.join('');
    if (finalText !== afterText) {
      textNode.data = afterText;
    }

    // Titles grow after the writing lands: 18 → ladder → authored size, with
    // the caret rebuilt on every step (reference 2809-2821).
    if (growTarget) {
      await growMirrorFont(
        mirror,
        growTarget,
        lineHeightPx,
        baseFont,
        () => {
          lastCaret = caretPoint(textNode, span, caretIndex, rect);
          paintCaret(lastCaret);
          cursor.follow(lastCaret.x + 2, lastCaret.y + lastCaret.height / 2);
        },
        (step) => sfx.grow(step, panRatio(cursor.screenX)),
      );
    }

    await sleep(130);
    setDirectText(el, afterText);
    mirror.remove();
    el.style.visibility = prevVisibility;
    el.removeAttribute('aria-busy');
  } finally {
    // A failed task must never leave the real node invisible.
    if (el.hasAttribute('aria-busy')) {
      setDirectText(el, afterText);
      el.style.visibility = prevVisibility;
      el.removeAttribute('aria-busy');
    }
    removeHighlight();
    mirror.remove();
    caret.remove();
    closeGhost();
    cursor.setShape('arrow');
    untrack();
    cursor.follow(lastCaret.x + 2, lastCaret.y + lastCaret.height / 2);
  }

  function paintCaret(point: Point): void {
    caret.style.transform = `translate3d(${point.x.toFixed(2)}px, ${point.y.toFixed(2)}px, 0)`;
    caret.style.height = `${Math.max(12, point.height).toFixed(2)}px`;
  }
}

/**
 * Per-character delay. The HUD's speed switch stretches / compresses it
 * (1× 30-60ms, 4× 7.5-15ms) without touching the final text.
 */
function typingDelay(): number {
  return playback.scaled(30 + Math.random() * 30);
}

/** Erasing is a held backspace, not a keystroke per character. */
function backspaceDelay(): number {
  return typingDelay() * 0.5;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function isTransparentColor(value: string): boolean {
  return (
    value === 'transparent' ||
    /rgba?\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0(?:\.0+)?\s*\)/i.test(value)
  );
}

function caretPoint(node: Text, span: HTMLElement, cpIndex: number, fallback: DOMRect): Point {
  const text = node.data;
  const total = Array.from(text).length;
  const index = Math.max(0, Math.min(cpIndex, total));
  const utf = codePointToUtf16(text, index);

  try {
    if (!text.length) {
      const box = span.getBoundingClientRect();
      return { x: box.left, y: box.top, height: box.height || fallback.height };
    }

    const range = document.createRange();
    if (utf >= text.length) {
      range.setStart(node, Math.max(0, text.length - 1));
      range.setEnd(node, text.length);
      const rects = range.getClientRects();
      const box = rects[rects.length - 1] || span.getBoundingClientRect();
      return { x: box.right, y: box.top, height: box.height || fallback.height };
    }

    range.setStart(node, utf);
    range.setEnd(node, Math.min(text.length, utf + 1));
    const rects = range.getClientRects();
    const box = rects[0] || span.getBoundingClientRect();
    return { x: box.left, y: box.top, height: box.height || fallback.height };
  } catch {
    const box = span.getBoundingClientRect();
    return { x: box.left, y: box.top, height: box.height || fallback.height };
  }
}

function paintHighlight(
  node: Text,
  span: HTMLElement,
  start: number,
  length: number,
  fxLayer: HTMLElement,
): HTMLElement[] {
  const text = node.data;
  const s = codePointToUtf16(text, start);
  const e = codePointToUtf16(text, start + length);
  const range = document.createRange();
  range.setStart(node, Math.max(0, Math.min(s, text.length)));
  range.setEnd(node, Math.max(0, Math.min(e, text.length)));
  let rects = Array.from(range.getClientRects());
  if (!rects.length) rects = [span.getBoundingClientRect()];

  const boxes: HTMLElement[] = [];
  for (const rect of rects) {
    const box = document.createElement('div');
    box.className = 'cs-text-highlight cs-text-selection';
    Object.assign(box.style, {
      position: 'fixed',
      left: `${rect.left}px`,
      top: `${rect.top}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
      background: SELECTION_BLUE,
      pointerEvents: 'none',
      borderRadius: '2px',
      zIndex: '2147482500',
      opacity: '0',
    } as Partial<CSSStyleDeclaration>);
    fxLayer.appendChild(box);
    box.animate([{ opacity: 0 }, { opacity: 1 }], {
      duration: 130,
      easing: 'ease-out',
      fill: 'forwards',
    });
    boxes.push(box);
  }
  return boxes;
}

/* -------------------------------------------------------------------------- */
/* Deep mode: mixed content nodes (text + inline children)                     */
/* -------------------------------------------------------------------------- */

/** Above this size a per-character animation would crawl; degrade instead. */
const MAX_DEEP_CODE_POINTS = 4000;

/**
 * Types through a deep clone of the real node so `<strong>` / `<em>` / `<a>`
 * survive, while the real node keeps its layout box (visibility:hidden).
 * TreeWalker (text-index) is the source of truth; Range is geometry only.
 */
async function animateDeepText(
  task: Task & { kind: 'text' },
  cursor: CursorAgent,
  fxLayer: HTMLElement,
  el: HTMLElement,
): Promise<void> {
  const hostSegments = buildTextIndex(el);
  const liveText = textOf(hostSegments);
  const beforeText = task.beforeText ?? liveText;
  const afterText = task.afterText;

  if (beforeText === afterText) {
    flashElement(el, cursor.color);
    return;
  }

  if (
    codePoints(beforeText).length > MAX_DEEP_CODE_POINTS ||
    codePoints(afterText).length > MAX_DEEP_CODE_POINTS
  ) {
    degradeDeepText(task, el, afterText, 'text too long', cursor.color);
    return;
  }

  // The source said one thing, the live page shows another: HMR or a
  // re-render already replaced the subtree, so do not fake a typing pass.
  if (task.beforeText !== undefined && liveText !== task.beforeText) {
    degradeDeepText(task, el, afterText, 'live text differs from source baseline', cursor.color);
    return;
  }

  const style = getComputedStyle(el);
  let rect = el.getBoundingClientRect();
  if (style.display === 'none' || style.visibility === 'hidden' || rect.width < 2 || rect.height < 2) {
    writeFinalText(el, afterText);
    return;
  }

  const edits = task.edits && task.edits.length ? task.edits : charDiff(beforeText, afterText);
  if (!edits.length) {
    writeFinalText(el, afterText);
    flashElement(el, cursor.color);
    return;
  }

  const padLeft = parseFloat(style.paddingLeft) || 0;
  const padRight = parseFloat(style.paddingRight) || 0;
  const padTop = parseFloat(style.paddingTop) || 0;
  const padBottom = parseFloat(style.paddingBottom) || 0;
  const lineHeightPx = parseFloat(style.lineHeight) || 0;
  const baseFont = parseFloat(style.fontSize) || 0;
  const growTarget = titleGrowTarget(el, baseFont);
  const contentWidth = Math.max(24, (el.clientWidth || rect.width) - padLeft - padRight);

  // Same "cursor arrives first, then the mirror appears" order as direct mode.
  const anchored = viewport.isViewportAnchored(el);
  const entry = entryPoint(rect, anchored);
  cursor.work(task.id);
  await cursor.flyTo(entry.x, entry.y, 480 + Math.random() * 180);
  rect = el.getBoundingClientRect();

  // Same text-box gesture as direct mode: frame first, then type.
  const closeGhost = await startTextBoxGesture(
    cursor,
    {
      left: rect.left + padLeft,
      top: rect.top + padTop,
      width: contentWidth,
      height: Math.max(24, rect.height - padTop - padBottom),
      lineHeight: lineHeightPx || Math.max(16, baseFont * 1.3),
    },
    fxLayer,
  );
  rect = el.getBoundingClientRect();

  const signature = structureSignature(el);
  const mirrorFont = growTarget ? TITLE_GROW_START : baseFont;
  const mirror = buildDeepMirror(
    el,
    style,
    rect,
    { left: padLeft, right: padRight, top: padTop },
    mirrorFont,
    baseFont,
    lineHeightPx,
  );
  document.body.appendChild(mirror);

  let mirrorSegments = buildTextIndex(mirror);
  if (!totalCodePoints(mirrorSegments)) {
    mirror.remove();
    writeFinalText(el, afterText);
    flashElement(el, cursor.color);
    return;
  }

  const caret = document.createElement('div');
  caret.className = 'cs-text-caret';
  caret.style.background = cursor.color;
  caret.style.boxShadow = `0 0 8px ${cursor.color}aa`;
  fxLayer.appendChild(caret);

  const prevVisibility = el.style.visibility;
  el.style.visibility = 'hidden';
  el.setAttribute('aria-busy', 'true');

  let caretIndex = edits[0]?.index || 0;
  let lastPoint: Point = caretPointInIndex(mirrorSegments, caretIndex, mirror, rect);
  let scrollEpoch = viewport.scrollEpoch;

  let highlightBoxes: HTMLElement[] = [];
  let lastInlineParent: HTMLElement | null = null;
  let aborted = false;

  const clearHighlight = (): void => {
    fadeOutBoxes(highlightBoxes);
    highlightBoxes = [];
  };

  /** Re-anchor the cloned mirror and rebuild the caret from the live tree. */
  const realign = (): void => {
    const box = mirrorBox(el, padLeft, padRight, padTop);
    rect = box.rect;
    mirror.style.left = `${box.left}px`;
    mirror.style.top = `${box.top}px`;
    mirror.style.width = `${box.width}px`;
    lastPoint = caretPointInIndex(mirrorSegments, caretIndex, mirror, rect);
    paintCaretEl(caret, lastPoint);
    cursor.follow(lastPoint.x + 2, lastPoint.y + lastPoint.height / 2);
  };

  const coordinateScroll = async (): Promise<void> => {
    if (viewport.scrollEpoch === scrollEpoch) return;
    viewport.pauses += 1;
    dispatchScrollEvent('cursor-swarm:scroll-pause', task.selector, 'deep');
    await viewport.waitForScrollIdle(800);
    clearHighlight();
    realign();
    scrollEpoch = viewport.scrollEpoch;
    dispatchScrollEvent('cursor-swarm:scroll-resume', task.selector, 'deep');
  };

  const untrack = trackMirror(realign);
  // Re-anchor the deep mirror too, in case the page scrolled during the entry
  // flight after `buildDeepMirror` measured the node.
  realign();
  scrollEpoch = viewport.scrollEpoch;

  paintCaretEl(caret, lastPoint);
  cursor.follow(lastPoint.x + 2, lastPoint.y + lastPoint.height / 2);
  await cursor.flyTo(lastPoint.x + 2, lastPoint.y + lastPoint.height / 2, 200 + Math.random() * 120);

  // Crossing a `<strong>` / `<em>` / `<a>` boundary flashes that element so the
  // caret movement stays readable even when the glyphs do not move.
  const noteInlineCross = async (index: number): Promise<void> => {
    const total = totalCodePoints(mirrorSegments);
    if (!total) return;
    const loc = locateForDelete(mirrorSegments, Math.min(index, total - 1));
    const parent = loc?.segment.node.parentElement ?? null;
    if (!parent) return;
    if (parent === el) {
      lastInlineParent = null;
      return;
    }
    if (parent === lastInlineParent) return;
    lastInlineParent = parent;
    const animation = parent.animate(
      [
        { boxShadow: `0 0 0 0 ${cursor.color}00` },
        { boxShadow: `0 0 0 2px ${cursor.color}66` },
        { boxShadow: `0 0 0 0 ${cursor.color}00` },
      ],
      { duration: 320, easing: 'ease-out' },
    );
    void animation.finished.catch(() => undefined);
    await sleep(60);
  };

  try {
    for (const edit of edits) {
      if (!el.isConnected || structureSignature(el) !== signature) {
        aborted = true;
        break;
      }

      if (edit.type === 'delete') {
        const count = Math.min(codePoints(edit.text).length, totalCodePoints(mirrorSegments) - edit.index);
        if (count <= 0) continue;

        highlightBoxes = paintTextHighlight(mirrorSegments, edit.index, count, mirror, fxLayer);
        await sleep(150);

        // Right to left: every step keeps the offsets of the remaining text.
        for (let k = count - 1; k >= 0; k--) {
          await playback.gate();
          await coordinateScroll();
          const loc = locateForDelete(mirrorSegments, edit.index + k);
          if (!loc) break;
          deleteCodePoint(loc.segment, loc.offset);
          mirrorSegments = buildTextIndex(mirror);
          caretIndex = edit.index + k;
          lastPoint = caretPointInIndex(mirrorSegments, caretIndex, mirror, rect);
          paintCaretEl(caret, lastPoint);
          cursor.follow(lastPoint.x + 2, lastPoint.y + lastPoint.height / 2);
          cursor.tap(true);
          sfx.key(panRatio(lastPoint.x), /\s/.test(codePoints(edit.text)[k] ?? ''));
          await noteInlineCross(edit.index + k);
          await sleep(backspaceDelay());
        }
        clearHighlight();
        await sleep(100);
        continue;
      }

      const inserted = codePoints(edit.text);
      for (let k = 0; k < inserted.length; k++) {
        await playback.gate();
        await coordinateScroll();
        const loc = locateForInsert(mirrorSegments, edit.index + k);
        if (!loc) break;
        insertTextAt(loc.segment, loc.offset, inserted[k]);
        mirrorSegments = buildTextIndex(mirror);
        caretIndex = edit.index + k + 1;
        lastPoint = caretPointInIndex(mirrorSegments, caretIndex, mirror, rect);
        paintCaretEl(caret, lastPoint);
        cursor.follow(lastPoint.x + 2, lastPoint.y + lastPoint.height / 2);
        cursor.tap(true);
        sfx.key(panRatio(lastPoint.x), /\s/.test(inserted[k]));
        await noteInlineCross(edit.index + k + 1);
        await sleep(typingDelay());
      }
    }

    if (aborted) {
      // Subtree changed under us: write the truth, flash, keep the structure.
      console.warn(`[cursor-swarm] deep text aborted, structure changed: ${task.selector}`);
      applyFinalText(el, mirror, afterText);
      clearHighlight();
      mirror.remove();
      el.style.visibility = prevVisibility;
      el.removeAttribute('aria-busy');
      flashElement(el, cursor.color);
      return;
    }

    const mirrorText = textOf(
      buildTextIndex(mirror, { includeHidden: true, includeEmpty: true }),
    );
    if (mirrorText !== afterText) {
      console.warn(`[cursor-swarm] deep text landed off target, writing final text: ${task.selector}`);
      writeFinalText(mirror, afterText);
    }

    if (growTarget) {
      await growMirrorFont(
        mirror,
        growTarget,
        lineHeightPx,
        baseFont,
        () => {
          lastPoint = caretPointInIndex(mirrorSegments, caretIndex, mirror, rect);
          paintCaretEl(caret, lastPoint);
          cursor.follow(lastPoint.x + 2, lastPoint.y + lastPoint.height / 2);
        },
        (step) => sfx.grow(step, panRatio(cursor.screenX)),
      );
    }

    await sleep(130);
    applyFinalText(el, mirror, afterText);
    mirror.remove();
    el.style.visibility = prevVisibility;
    el.removeAttribute('aria-busy');
  } finally {
    // A failed task must never leave the real node invisible or text-less.
    if (el.hasAttribute('aria-busy')) {
      applyFinalText(el, mirror, afterText);
      el.style.visibility = prevVisibility;
      el.removeAttribute('aria-busy');
    }
    clearHighlight();
    mirror.remove();
    caret.remove();
    closeGhost();
    cursor.setShape('arrow');
    untrack();
    cursor.follow(lastPoint.x + 2, lastPoint.y + lastPoint.height / 2);
  }
}

function degradeDeepText(
  task: Task & { kind: 'text' },
  el: HTMLElement,
  afterText: string,
  reason: string,
  color = '#7dd3fc',
): void {
  console.warn(`[cursor-swarm] deep text degraded (${reason}): ${task.selector}`);
  writeFinalText(el, afterText);
  flashElement(el, color);
}

/** Deep clone of the real node: same inline structure, no identity attributes. */
function buildDeepMirror(
  el: HTMLElement,
  style: CSSStyleDeclaration,
  rect: DOMRect,
  pad: { left: number; right: number; top: number },
  fontSize: number,
  baseFont: number,
  lineHeightPx: number,
): HTMLElement {
  const mirror = el.cloneNode(true) as HTMLElement;
  stripMirrorIdentity(mirror);
  mirror.dataset.swMirror = '';
  // Tag the mirror with the selector it is typing for: the element's own text
  // stays at the old value until the swap, so this is the only exact way to
  // tell which target a growing mirror belongs to (probes and tests read it).
  mirror.dataset.swFor = el.getAttribute('data-sw-id') ? `[data-sw-id="${el.getAttribute('data-sw-id')}"]` : '';
  mirror.setAttribute('aria-hidden', 'true');
  mirror.classList.add('cs-text-mirror');

  const contentWidth = Math.max(24, (el.clientWidth || rect.width) - pad.left - pad.right);

  Object.assign(mirror.style, {
    position: 'fixed',
    left: `${rect.left + pad.left}px`,
    top: `${rect.top + pad.top}px`,
    width: `${contentWidth}px`,
    margin: '0',
    padding: '0',
    border: '0',
    boxSizing: 'border-box',
    pointerEvents: 'none',
    background: 'transparent',
    color: style.color,
    fontFamily: style.fontFamily,
    fontSize: `${fontSize}px`,
    fontWeight: style.fontWeight,
    fontStyle: style.fontStyle,
    fontVariant: style.fontVariant,
    fontFeatureSettings: style.fontFeatureSettings,
    // A growing title keeps its authored line-height ratio at every step.
    lineHeight:
      lineHeightPx > 0 && baseFont > 0
        ? `${(lineHeightPx * (fontSize / baseFont)).toFixed(2)}px`
        : style.lineHeight,
    letterSpacing: style.letterSpacing,
    wordSpacing: style.wordSpacing,
    textTransform: style.textTransform,
    textAlign: style.textAlign,
    textIndent: style.textIndent,
    direction: style.direction,
    whiteSpace: 'pre-wrap',
    overflow: 'visible',
    transform: 'none',
    zIndex: '2147482000',
  } as Partial<CSSStyleDeclaration>);

  // Same gradient-text fallback as the direct mirror: a transparent `color`
  // would otherwise render the typing invisible.
  if (isTransparentColor(style.color) && style.backgroundImage && style.backgroundImage !== 'none') {
    mirror.style.backgroundImage = style.backgroundImage;
    mirror.style.backgroundSize = style.backgroundSize;
    mirror.style.backgroundPosition = style.backgroundPosition;
    mirror.style.backgroundRepeat = style.backgroundRepeat;
    mirror.style.backgroundClip = 'text';
    (mirror.style as CSSStyleDeclaration & { webkitBackgroundClip?: string }).webkitBackgroundClip = 'text';
    (mirror.style as CSSStyleDeclaration & { webkitTextFillColor?: string }).webkitTextFillColor = 'transparent';
    mirror.style.color = 'transparent';
  } else if (isTransparentColor(style.color)) {
    mirror.style.color = '#e9effc';
  }

  return mirror;
}

function stripMirrorIdentity(root: HTMLElement): void {
  root.removeAttribute('id');
  root.removeAttribute('data-sw-id');
  for (const node of Array.from(root.querySelectorAll('[id], [data-sw-id]'))) {
    node.removeAttribute('id');
    node.removeAttribute('data-sw-id');
  }
}

/**
 * Write `finalText` into the mirror, then copy it node by node into the real
 * element. Never `textContent` / `innerHTML`: `<strong>` must survive even when
 * it ends up empty.
 */
function applyFinalText(host: HTMLElement, mirror: HTMLElement, finalText: string): void {
  const mirrorSegments = buildTextIndex(mirror, { includeHidden: true, includeEmpty: true });
  const hostSegments = buildTextIndex(host, { includeHidden: true, includeEmpty: true });

  if (mirrorSegments.length && mirrorSegments.length === hostSegments.length) {
    for (let i = 0; i < hostSegments.length; i++) {
      hostSegments[i].node.data = mirrorSegments[i].node.data;
    }
    if (textOf(hostSegments) === finalText) return;
  }

  if (!hostSegments.length) {
    host.appendChild(document.createTextNode(finalText));
    return;
  }

  const lengths =
    mirrorSegments.length === hostSegments.length
      ? mirrorSegments.map((segment) => segment.length)
      : hostSegments.map((segment) => segment.length);
  distributeText(hostSegments, finalText, lengths);
}

/** Safe write for the degrade path: no mirror, same per-node discipline. */
function writeFinalText(host: HTMLElement, text: string): void {
  const segments = buildTextIndex(host, { includeHidden: true, includeEmpty: true });
  if (!segments.length) {
    host.appendChild(document.createTextNode(text));
    return;
  }
  distributeText(segments, text, segments.map((segment) => segment.length));
}

function distributeText(segments: TextSegment[], text: string, lengths: number[]): void {
  const chars = codePoints(text);
  let offset = 0;
  segments.forEach((segment, index) => {
    const isLast = index === segments.length - 1;
    const remaining = Math.max(0, chars.length - offset);
    const take = isLast ? remaining : Math.min(lengths[index] ?? 0, remaining);
    segment.node.data = chars.slice(offset, offset + take).join('');
    offset += take;
  });
}

function caretPointInIndex(
  segments: TextSegment[],
  index: number,
  root: HTMLElement,
  fallback: DOMRect,
): Point {
  const total = totalCodePoints(segments);
  const rootBox = root.getBoundingClientRect();
  const rootPoint: Point = {
    x: rootBox.left,
    y: rootBox.top,
    height: rootBox.height || fallback.height,
  };
  if (!total) return rootPoint;

  const clamped = Math.max(0, Math.min(index, total));
  if (clamped >= total) {
    const last = segments[segments.length - 1];
    return segmentEdge(last, 'right') ?? rootPoint;
  }

  const loc = locateForDelete(segments, clamped);
  if (!loc) return rootPoint;
  const { segment, offset, segmentIndex } = loc;

  if (offset >= segment.length) {
    // Boundary at the end of this text node: borrow the first glyph of the
    // next one so the caret visibly crosses into `<strong>` instead of sticking.
    const next = segments[segmentIndex + 1];
    if (next) {
      const rect = measureRange(next, 0, 1)[0];
      if (rect) return { x: rect.left, y: rect.top, height: rect.height || fallback.height };
    }
    return segmentEdge(segment, 'right') ?? rootPoint;
  }

  const box = measureRange(segment, offset, offset + 1)[0];
  if (box) return { x: box.left, y: box.top, height: box.height || fallback.height };
  return segmentEdge(segment, 'left') ?? rootPoint;
}

function segmentEdge(segment: TextSegment, side: 'left' | 'right'): Point | null {
  const length = codePoints(segment.node.data).length;
  if (!length) {
    const parent = segment.node.parentElement;
    if (!parent) return null;
    const box = parent.getBoundingClientRect();
    return { x: side === 'right' ? box.right : box.left, y: box.top, height: box.height };
  }
  const rect = measureRange(segment, length - 1, length)[0];
  if (!rect) return null;
  return { x: side === 'right' ? rect.right : rect.left, y: rect.top, height: rect.height };
}

/** A Range over `[fromCp, toCp)` of one text node, measured only. */
function measureRange(segment: TextSegment, fromCp: number, toCp: number): DOMRect[] {
  const text = segment.node.data;
  const from = codePointToUtf16(text, fromCp);
  const to = codePointToUtf16(text, toCp);
  if (to <= from) return [];
  try {
    const range = document.createRange();
    range.setStart(segment.node, Math.min(from, text.length));
    range.setEnd(segment.node, Math.min(to, text.length));
    return Array.from(range.getClientRects());
  } catch {
    return [];
  }
}

/**
 * Deletion highlight. Each text node the range touches gets its own rectangles,
 * so a delete that crosses `<strong>` draws several inverted boxes instead of
 * one box that stops at the inline boundary.
 */
function paintTextHighlight(
  segments: TextSegment[],
  start: number,
  count: number,
  root: HTMLElement,
  fxLayer: HTMLElement,
): HTMLElement[] {
  const end = start + count;
  const rects: DOMRect[] = [];

  for (const segment of segments) {
    const segmentEnd = segment.start + segment.length;
    if (segmentEnd <= start || segment.start >= end) continue;
    const from = Math.max(0, start - segment.start);
    const to = Math.min(segment.length, end - segment.start);
    if (to <= from) continue;
    const measured = measureRange(segment, from, to);
    if (measured.length) {
      rects.push(...measured);
      continue;
    }
    const parent = segment.node.parentElement;
    if (parent) rects.push(parent.getBoundingClientRect());
  }

  if (!rects.length) rects.push(root.getBoundingClientRect());

  const boxes: HTMLElement[] = [];
  for (const rect of rects) {
    const box = document.createElement('div');
    box.className = 'cs-text-highlight cs-text-selection';
    Object.assign(box.style, {
      position: 'fixed',
      left: `${rect.left}px`,
      top: `${rect.top}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
      background: SELECTION_BLUE,
      pointerEvents: 'none',
      borderRadius: '2px',
      zIndex: '2147482500',
      opacity: '0',
    } as Partial<CSSStyleDeclaration>);
    fxLayer.appendChild(box);
    box.animate([{ opacity: 0 }, { opacity: 1 }], {
      duration: 130,
      easing: 'ease-out',
      fill: 'forwards',
    });
    boxes.push(box);
  }
  return boxes;
}

function fadeOutBoxes(boxes: HTMLElement[]): void {
  for (const box of boxes) {
    box.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 140, easing: 'ease-out' }).finished
      .then(() => box.remove())
      .catch(() => box.remove());
  }
}

function paintCaretEl(caret: HTMLElement, point: Point): void {
  caret.style.transform = `translate3d(${point.x.toFixed(2)}px, ${point.y.toFixed(2)}px, 0)`;
  caret.style.height = `${Math.max(12, point.height).toFixed(2)}px`;
}

function codePoints(text: string): string[] {
  return Array.from(text);
}

