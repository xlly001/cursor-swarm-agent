import type { StyleChange } from '../shared/types.ts';
import type { CursorAgent } from './cursor.ts';
import { resolveElementWhenReady, sleep } from './dom.ts';
import type { Task } from './scheduler.ts';
import { viewport } from './viewport.ts';

/**
 * Style sources: inline `style` declarations, `class` edits (Tailwind utility
 * swaps included) and stylesheet-rule hits. The chip flies from the cursor to
 * the target, the target changes behind a 360ms transition, and a 360ms ring
 * marks the node. Nothing here reads layout per frame: one rect before the
 * flight, one rect for the ring.
 */
export async function animateStyle(
  task: Task & { kind: 'style' },
  cursor: CursorAgent,
  fxLayer: HTMLElement,
): Promise<void> {
  const el = await resolveElementWhenReady(task.selector);
  if (!el) throw new Error(`style target not found: ${task.selector}`);

  const classChange = findChange(task.changes, CLASS_PROP);
  const cssChange = findChange(task.changes, CSS_PROP);
  const inlineChanges = task.changes.filter(
    (change) => change.prop !== CLASS_PROP && change.prop !== CSS_PROP,
  );
  const classes = classChange
    ? diffUtilities(classChange.before, classChange.after)
    : EMPTY_UTILITY_DIFF;
  // Utilities map onto real CSS properties; an unknown token simply maps onto
  // nothing and the ring below is its fallback feedback.
  const utilityTransitions = uniqueProps([...classes.added, ...classes.removed].flatMap(utilityProps));
  const flightMs = cssChange ? 380 : classChange ? 480 : 560;
  const chipColor = pickColor(task.changes, classes, cursor.color);
  // Longer transitions keep a single style edit readable on screen; the op can
  // ask for it explicitly (`duration`) instead of inheriting the 360ms default.
  const styleMs = Math.min(4000, Math.max(120, Math.round(task.duration ?? STYLE_MS)));

  await viewport.ensureRectVisible(el.getBoundingClientRect(), { element: el });
  cursor.setAnchored(viewport.isViewportAnchored(el));
  const rect = el.getBoundingClientRect();
  const target = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  const start = { x: cursor.screenX, y: cursor.screenY };

  const chip = createChip(chipColor);
  fxLayer.appendChild(chip);
  const previousTransition = el.style.transition;
  let ring: HTMLElement | null = null;

  try {
    cursor.work(task.id);
    cursor.follow(target.x, target.y);

    const chipFlight = chip.animate(
      [
        { transform: `translate3d(${start.x - 11}px, ${start.y - 11}px, 0) scale(.9)` },
        { transform: `translate3d(${target.x - 11}px, ${target.y - 11}px, 0) scale(1)` },
      ],
      { duration: flightMs, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'forwards' },
    );

    await Promise.all([
      cursor.flyTo(target.x, target.y, flightMs),
      chipFlight.finished.catch(() => undefined),
    ]);

    // The ring is the visible receipt for *every* style source, which is what
    // makes an unrecognized utility (or a stylesheet rule) still readable.
    ring = createRing(el, chipColor, styleMs);
    fxLayer.appendChild(ring);

    const transitionProps = uniqueProps([
      ...inlineChanges.map((change) => change.prop),
      ...utilityTransitions,
    ]);
    if (transitionProps.length) {
      el.style.transition = transitionProps
        .map((prop) => `${prop} ${styleMs}ms cubic-bezier(.2,.8,.2,1)`)
        .join(', ');
    }

    // Inline declarations are the one source the overlay applies itself.
    for (const change of inlineChanges) el.style.setProperty(change.prop, change.after);
    // Class edits are applied by us too, behind the transition set above.
    // A stylesheet edit is applied by Vite, so that branch only rings.
    if (classChange) applyClass(el, classChange.after);

    await sleep(styleMs + 40);
    el.style.transition = previousTransition;

    const chipExit = chip.animate(
      [
        { transform: `translate3d(${target.x - 11}px, ${target.y - 11}px, 0) scale(1)`, opacity: 1 },
        {
          transform: `translate3d(${target.x - 11}px, ${target.y - 11}px, 0) scale(.35)`,
          opacity: 0,
        },
      ],
      { duration: 200, easing: 'ease-in', fill: 'forwards' },
    );
    await chipExit.finished.catch(() => undefined);

    cursor.follow(target.x, target.y);
    await sleep(60);
  } finally {
    // Every temporary thing this task painted is unwound here, including on a
    // failed or interrupted run: the element keeps no transition, no debris.
    el.style.transition = previousTransition;
    chip.remove();
    ring?.remove();
  }
}

/** Pseudo props: one StyleOp can carry a class edit or a stylesheet hit. */
const CLASS_PROP = 'class';
const CSS_PROP = 'css';
/** Length of every style-source transition, in ms. */
const STYLE_MS = 360;

interface UtilityDiff {
  added: string[];
  removed: string[];
}

const EMPTY_UTILITY_DIFF: UtilityDiff = { added: [], removed: [] };

function findChange(changes: StyleChange[], prop: string): StyleChange | undefined {
  return changes.find((change) => change.prop === prop);
}

function diffUtilities(before: string, after: string): UtilityDiff {
  const beforeTokens = before.split(/\s+/).filter(Boolean);
  const afterTokens = after.split(/\s+/).filter(Boolean);
  const beforeSet = new Set(beforeTokens);
  const afterSet = new Set(afterTokens);
  return {
    added: afterTokens.filter((token) => !beforeSet.has(token)),
    removed: beforeTokens.filter((token) => !afterSet.has(token)),
  };
}

function applyClass(el: HTMLElement, after: string): void {
  const value = after.trim();
  if (value) el.setAttribute('class', value);
  else el.removeAttribute('class');
}

function uniqueProps(props: string[]): string[] {
  const out: string[] = [];
  for (const prop of props) if (prop && !out.includes(prop)) out.push(prop);
  return out;
}

function createChip(color: string): HTMLDivElement {
  const chip = document.createElement('div');
  chip.className = 'cs-style-chip';
  chip.setAttribute('aria-hidden', 'true');
  Object.assign(chip.style, {
    position: 'fixed',
    left: '0',
    top: '0',
    width: '22px',
    height: '22px',
    borderRadius: '7px',
    background: color,
    boxShadow: `0 0 0 2px rgba(255,255,255,.35), 0 8px 24px ${color}88`,
    pointerEvents: 'none',
    zIndex: '2147482700',
    opacity: '0.95',
  } as Partial<CSSStyleDeclaration>);
  return chip;
}

/** Fixed frame around the target that fades out over `STYLE_MS`. */
function createRing(el: HTMLElement, color: string, ms = STYLE_MS): HTMLElement {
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
  const animation = ring.animate(
    [
      { opacity: 0.95, transform: 'scale(1)' },
      { opacity: 0.6, transform: 'scale(1.008)' },
      { opacity: 0, transform: 'scale(1.014)' },
    ],
    { duration: ms, easing: 'ease-out', fill: 'forwards' },
  );
  void animation.finished.catch(() => undefined);
  return ring;
}

/* -------------------------------------------------------------------------- */
/* Tailwind-ish utility → CSS property map                                    */
/* -------------------------------------------------------------------------- */

const COLOR_SHADES = '50|100|200|300|400|500|600|700|800|900|950';
const COLOR_FAMILIES =
  'slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose';

/** A bare Tailwind color token: `white`, `blue-500`, `#0f172a`, `[#abc]`. */
const COLOR_TOKEN = new RegExp(
  `^(?:transparent|current|inherit|black|white|(?:${COLOR_FAMILIES})-(?:${COLOR_SHADES})|#(?:[0-9a-f]{3,8})|\\[[^\\]]+\\])$`,
  'i',
);

const SIDE_PROPS: Record<string, string[]> = {
  '': ['padding-top', 'padding-right', 'padding-bottom', 'padding-left'],
  x: ['padding-left', 'padding-right'],
  y: ['padding-top', 'padding-bottom'],
  t: ['padding-top'],
  r: ['padding-right'],
  b: ['padding-bottom'],
  l: ['padding-left'],
};

const MARGIN_PROPS: Record<string, string[]> = {
  '': ['margin-top', 'margin-right', 'margin-bottom', 'margin-left'],
  x: ['margin-left', 'margin-right'],
  y: ['margin-top', 'margin-bottom'],
  t: ['margin-top'],
  r: ['margin-right'],
  b: ['margin-bottom'],
  l: ['margin-left'],
};

/**
 * The utilities this engine understands. Not a Tailwind compiler: eight
 * families, enough for the edits a real project makes on a live page:
 * background / text color / padding / margin / border color / border width /
 * border radius / shadow / opacity. Anything else falls back to the ring, which
 * keeps an unrecognized token visibly acknowledged instead of silently dropped.
 */
function utilityProps(name: string): string[] {
  const bare = name.replace(/^!/, '');
  if (/^bg-/.test(bare)) {
    return COLOR_TOKEN.test(bare.slice(3)) ? ['background-color'] : [];
  }
  if (/^text-/.test(bare)) {
    return COLOR_TOKEN.test(bare.slice(5)) ? ['color'] : [];
  }
  if (/^border-(?:x|y|t|r|b|l|s|e)-/.test(bare)) {
    return COLOR_TOKEN.test(bare.replace(/^border-(?:x|y|t|r|b|l|s|e)-/, '')) ? ['border-color'] : [];
  }
  if (/^border-/.test(bare) && COLOR_TOKEN.test(bare.slice(7))) return ['border-color'];
  if (bare === 'border' || /^border-\d+$/.test(bare)) return ['border-width'];
  if (/^rounded/.test(bare)) return ['border-radius'];
  if (/^shadow/.test(bare)) return ['box-shadow'];
  if (/^opacity-/.test(bare)) return ['opacity'];

  const spacing = /^([pm])([xytrbl])?-(?=\d|\[|px|auto)/.exec(bare);
  if (spacing) {
    const family = spacing[1] === 'p' ? SIDE_PROPS : MARGIN_PROPS;
    return family[spacing[2] || ''] || [];
  }
  return [];
}

/** Chip / ring tints for the fixture-level tokens; unknown ones use the cursor. */
const COLOR_HEX: Record<string, string> = {
  'blue-500': '#3b82f6',
  'emerald-500': '#10b981',
  'sky-400': '#38bdf8',
  'red-500': '#ef4444',
  'amber-500': '#f59e0b',
  'slate-900': '#0f172a',
  blue: '#3b82f6',
  emerald: '#10b981',
  white: '#ffffff',
  black: '#000000',
};

function colorHexOf(token: string): string | null {
  const bare = token.replace(/^(bg|text|border)-/, '').replace(/^(accent|ring)-/, '');
  if (COLOR_HEX[bare]) return COLOR_HEX[bare];
  if (/^#[0-9a-f]{3,8}$/i.test(bare)) return bare;
  return null;
}

function pickColor(changes: StyleChange[], classes: UtilityDiff, fallback: string): string {
  const colorChange = changes.find(
    (change) => change.prop === 'background-color' || change.prop === 'background' || change.prop === 'color',
  );
  if (colorChange?.after) return colorChange.after;
  for (const token of classes.added) {
    const hex = colorHexOf(token);
    if (hex) return hex;
  }
  return fallback;
}

