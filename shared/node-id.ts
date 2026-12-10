/**
 * Stable node ids shared by the Vite injector, the source diff model and the
 * in-page runtime fallback.
 *
 * The same three pieces must agree everywhere, otherwise a `[data-sw-id="..."]`
 * selector produced by the diff model would point at nothing in the live DOM:
 *
 * 1. `elementPath` — how a structural path string is spelled.
 * 2. `hash36`     — how a path turns into a short, deterministic id.
 * 3. `isDynamicElement` / `isComponentTag` — which nodes are never given an id.
 *
 * Everything here is dependency-free and runs both in Node and in a browser.
 */

/** Elements that are never walked, counted, or injected. */
export const SPECIAL_TAGS = new Set([
  'script',
  'style',
  'head',
  'meta',
  'link',
  'noscript',
  'template',
  'slot',
  'component',
  'transition',
  'transition-group',
  'keep-alive',
  'teleport',
  'suspense',
  'fragment',
]);

/** Attributes that make a node (and its subtree) unsafe to address by id. */
const DYNAMIC_ATTRS = [
  'v-for',
  'v-if',
  'v-else-if',
  'v-else',
  'v-slot',
  'v-html',
  'key',
  ':key',
  'v-bind:key',
  'data-sw-dyn',
];

/** `sw-` prefix for auto-generated ids, so they are easy to spot in a DOM dump. */
export const SW_ID_PREFIX = 'sw-';

/**
 * 32-bit FNV-1a mixed with a second avalanche step, rendered in base 36.
 * Two independent accumulators keep collisions rare enough for a dev overlay,
 * and the result is byte-identical in Node and in the browser.
 */
export function hash36(input: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    a = Math.imul(a ^ code, 0x01000193) >>> 0;
    b = Math.imul(b + code + i, 0x85ebca6b) >>> 0;
    b = (b ^ (b >>> 13)) >>> 0;
  }
  const left = a.toString(36).padStart(7, '0');
  const right = b.toString(36).padStart(7, '0');
  return `${left}${right}`.slice(0, 12);
}

/** `sw-<hash>` for a structural path such as `div:nth-of-type(1) > h1:nth-of-type(2)`. */
export function stableIdFromPath(path: string): string {
  return `${SW_ID_PREFIX}${hash36(path)}`;
}

/** One path segment: the tag plus its 1-based ordinal among same-tag siblings. */
export function elementPath(parentPath: string, tag: string, ordinal: number): string {
  const segment = `${tag}:nth-of-type(${ordinal})`;
  return parentPath ? `${parentPath} > ${segment}` : segment;
}

/** Per-parent ordinal counter, shared by every walker. */
export function childOrdinal(counts: Map<string, number>, tag: string): number {
  const next = (counts.get(tag) || 0) + 1;
  counts.set(tag, next);
  return next;
}

/** Vue/React components and web components: skipped together with their subtree. */
export function isComponentTag(rawTag: string): boolean {
  if (!rawTag) return false;
  const first = rawTag.charAt(0);
  return first === first.toUpperCase() && first !== first.toLowerCase()
    ? true
    : rawTag.includes('-');
}

/** True when the node itself is dynamic and must not receive a stable id. */
export function isDynamicAttrs(attrs: Record<string, string | undefined>): boolean {
  for (const name of Object.keys(attrs)) {
    const lower = name.toLowerCase();
    if (DYNAMIC_ATTRS.includes(lower)) return true;
  }
  return false;
}

/**
 * Final gate for "may this element get an auto id?".
 * `dynamicAncestor` is set when an ancestor was dynamic or a component, because
 * the injector skips whole subtrees and the diff model must agree.
 */
export function canAutoId(
  rawTag: string,
  attrs: Record<string, string | undefined>,
  dynamicAncestor: boolean,
): boolean {
  if (dynamicAncestor) return false;
  if (!rawTag) return false;
  if (SPECIAL_TAGS.has(rawTag.toLowerCase())) return false;
  if (isComponentTag(rawTag)) return false;
  if (isDynamicAttrs(attrs)) return false;
  return true;
}

/** `[data-sw-id="sw-..."]`, escaped the same way the diff model escapes it. */
export function swIdSelector(id: string): string {
  return `[data-sw-id="${id.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`;
}

/** Pull the `sw-`/manual id out of a `[data-sw-id="..."]` selector. */
export function swIdFromSelector(selector: string): string | null {
  const match = selector.match(/^\[data-sw-id="(.+)"\]$/);
  if (!match) return null;
  return match[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\');
}
