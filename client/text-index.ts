/**
 * Global code-point index over the text nodes of one element.
 *
 * TreeWalker is the single source of truth for "code-point offset -> Text node
 * + local offset". Range objects are only ever used downstream for geometry
 * (caret position / highlight rectangles), never to mutate text.
 */

export interface TextSegment {
  node: Text;
  /** Global code-point start offset inside the host element. */
  start: number;
  /** Length in code points (not UTF-16 units). */
  length: number;
}

export interface TextIndexOptions {
  /** Include the host's own direct text even when the host is hidden. */
  includeHiddenRoot?: boolean;
  /** Ignore every visibility / display check (used while the host is hidden). */
  includeHidden?: boolean;
  /** Keep zero-length text nodes so the index maps 1:1 onto the DOM. */
  includeEmpty?: boolean;
}

const SKIP_SELECTOR = 'script,style,template,noscript';
const SKIP_TAGS = new Set(['script', 'style', 'template', 'noscript']);

export function buildTextIndex(
  root: HTMLElement,
  options: TextIndexOptions = {},
): TextSegment[] {
  const segments: TextSegment[] = [];
  let offset = 0;

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    const node = current as Text;
    const parent = node.parentElement;
    if (!parent) continue;
    if (parent.closest(SKIP_SELECTOR)) continue;

    if (!options.includeHidden) {
      const isRoot = parent === root;
      if (!(isRoot && options.includeHiddenRoot)) {
        const style = getComputedStyle(parent);
        if (style.display === 'none' || style.visibility === 'hidden') continue;
      }
    }

    const length = Array.from(node.data).length;
    if (!length && !options.includeEmpty) continue;

    segments.push({ node, start: offset, length });
    offset += length;
  }

  return segments;
}

export function textOf(segments: TextSegment[]): string {
  return segments.map((segment) => segment.node.data).join('');
}

export function totalCodePoints(segments: TextSegment[]): number {
  const last = segments[segments.length - 1];
  return last ? last.start + last.length : 0;
}

export interface TextLocation {
  segment: TextSegment;
  /** Local code-point offset inside `segment`. */
  offset: number;
  segmentIndex: number;
}

/** Resolve the code point that `delete` removes starting at `index`. */
export function locateForDelete(segments: TextSegment[], index: number): TextLocation | null {
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    if (index < segment.start + segment.length) {
      return { segment, offset: Math.max(0, index - segment.start), segmentIndex: i };
    }
  }
  const lastIndex = segments.length - 1;
  const last = segments[lastIndex];
  return last ? { segment: last, offset: last.length, segmentIndex: lastIndex } : null;
}

/**
 * Resolve where an insert at `index` lands. Boundaries prefer the *previous*
 * text node's tail, so typing at the edge of `<strong>` does not silently
 * inherit the inline element's weight on the first character.
 */
export function locateForInsert(segments: TextSegment[], index: number): TextLocation | null {
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    if (index > segment.start && index < segment.start + segment.length) {
      return { segment, offset: index - segment.start, segmentIndex: i };
    }
  }
  for (let i = segments.length - 1; i >= 0; i--) {
    const segment = segments[i];
    if (segment.start + segment.length === index) {
      return { segment, offset: segment.length, segmentIndex: i };
    }
  }
  for (let i = 0; i < segments.length; i++) {
    if (segments[i].start === index) {
      return { segment: segments[i], offset: 0, segmentIndex: i };
    }
  }
  return locateForDelete(segments, index);
}

/** Remove one code point from a segment; never touches innerHTML / textContent. */
export function deleteCodePoint(segment: TextSegment, offset: number): void {
  const chars = Array.from(segment.node.data);
  if (offset < 0 || offset >= chars.length) return;
  chars.splice(offset, 1);
  segment.node.data = chars.join('');
}

/** Insert text at a local code-point offset inside one text node. */
export function insertTextAt(segment: TextSegment, offset: number, text: string): void {
  const chars = Array.from(segment.node.data);
  const at = Math.max(0, Math.min(offset, chars.length));
  chars.splice(at, 0, ...Array.from(text));
  segment.node.data = chars.join('');
}

/**
 * Cheap fingerprint of the element subtree (tags + child counts, text excluded).
 * A change means HMR / a re-render swapped the structure under the animation.
 */
export function structureSignature(el: HTMLElement): string {
  const parts: string[] = [];
  const walk = (node: Element): void => {
    const children = Array.from(node.children).filter(
      (child) => !SKIP_TAGS.has(child.tagName.toLowerCase()),
    );
    parts.push(`${node.tagName.toLowerCase()}[${children.length}]`);
    for (const child of children) walk(child);
  };
  walk(el);
  return parts.join('/');
}
