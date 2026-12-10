import { parse, HTMLElement, NodeType } from 'node-html-parser';
import { charDiff } from './diff.ts';
import {
  SPECIAL_TAGS,
  canAutoId,
  childOrdinal,
  elementPath,
  stableIdFromPath,
  swIdSelector,
} from './node-id.ts';
import type { CreateOp, DeleteOp, StyleChange, StyleOp, SwarmOp, TextOp } from './types.ts';

export type SourceKind = 'html' | 'vue' | 'tsx' | 'jsx' | 'css' | 'unknown';

export interface SElement {
  tag: string;
  attrs: Record<string, string>;
  /** Text that belongs directly to this element (not descendants). */
  directText: string;
  /** Every descendant text node, excluding script / style / template / noscript. */
  textContent: string;
  children: SElement[];
  selector: string;
  key: string;
  index: number;
  outerHTML: string;
}

interface RootParse {
  selector: string;
  children: SElement[];
}

/** Shared with the injector so both walkers skip exactly the same nodes. */
const SKIP_TAGS = SPECIAL_TAGS;

/**
 * Tags that flow *inside* a line of text. A container whose element children
 * are all inline is treated as one text run, so the animation crosses them
 * instead of emitting one op per descendant.
 */
const INLINE_TAGS = new Set([
  'a', 'abbr', 'b', 'bdi', 'bdo', 'big', 'cite', 'code', 'data', 'del', 'dfn', 'em', 'font',
  'i', 'ins', 'kbd', 'label', 'mark', 'nobr', 'q', 'rp', 'rt', 'ruby', 's', 'samp', 'small',
  'span', 'strike', 'strong', 'sub', 'sup', 'time', 'tt', 'u', 'var', 'wbr',
]);

export function kindFromFile(file: string): SourceKind {
  const lower = file.toLowerCase();
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'html';
  if (lower.endsWith('.vue')) return 'vue';
  if (lower.endsWith('.tsx')) return 'tsx';
  if (lower.endsWith('.jsx')) return 'jsx';
  if (lower.endsWith('.css')) return 'css';
  return 'unknown';
}

export function buildOpsFromSource(
  file: string,
  beforeSrc: string,
  afterSrc: string,
  source = 'vite',
): SwarmOp[] {
  if (beforeSrc === afterSrc) return [];
  const kind = kindFromFile(file);
  if (kind === 'unknown') return [];

  // A stylesheet has no element tree: its ops are the selectors whose
  // declarations moved, and the overlay only highlights the matching nodes.
  if (kind === 'css') return finalizeOps(buildCssOps(beforeSrc, afterSrc), file, source);

  const before = parseSource(beforeSrc, kind);
  const after = parseSource(afterSrc, kind);
  if (!before || !after) return [];

  const ops: SwarmOp[] = [];
  diffLists(before.children, after.children, after.selector, ops);

  return finalizeOps(ops, file, source);
}

function finalizeOps(ops: SwarmOp[], file: string, source: string): SwarmOp[] {
  return ops.map((op, index) => ({
    ...op,
    id: op.id || `op-${index + 1}`,
    order: index,
    source,
    file,
  }));
}

function parseSource(src: string, kind: SourceKind): RootParse | null {
  try {
    if (kind === 'html') {
      const doc = parse(src);
      const body = doc.querySelector('body') || doc;
      return { selector: 'body', children: buildChildren(body, 'body') };
    }
    const markup = extractMarkup(src, kind);
    if (!markup.trim()) return null;
    const root = parse(markup);
    return { selector: 'body', children: buildChildren(root, '') };
  } catch {
    return null;
  }
}

function extractMarkup(src: string, kind: SourceKind): string {
  if (kind === 'vue') {
    const match = src.match(/<template\b[^>]*>([\s\S]*)<\/template>/i);
    return match ? match[1] : '';
  }
  if (kind === 'tsx' || kind === 'jsx') return extractJsxMarkup(src);
  return src;
}

function buildChildren(parent: HTMLElement, parentPath: string, dynamicAncestor = false): SElement[] {
  const out: SElement[] = [];
  const tagCounts = new Map<string, number>();

  for (const child of parent.childNodes) {
    if (child.nodeType !== NodeType.ELEMENT_NODE) continue;
    const el = child as HTMLElement;
    const rawTag = el.rawTagName || el.tagName || '';
    const tag = rawTag.toLowerCase();
    if (!tag || SKIP_TAGS.has(tag)) continue;

    const ordinal = childOrdinal(tagCounts, tag);
    out.push(buildElement(el, parentPath, tag, rawTag, ordinal, out.length, dynamicAncestor));
  }

  return out;
}

function buildElement(
  el: HTMLElement,
  parentPath: string,
  tag: string,
  rawTag: string,
  tagOrdinal: number,
  index: number,
  dynamicAncestor: boolean,
): SElement {
  const attrs = { ...el.attributes };
  // The JSX sanitizer marks keyed / spread nodes with this marker; the marker
  // must never leak into the element's attributes or into a create op's HTML.
  const marked = Object.hasOwn(attrs, 'data-sw-dyn');
  delete attrs['data-sw-dyn'];
  const path = elementPath(parentPath, tag, tagOrdinal);

  let directText = '';
  for (const child of el.childNodes) {
    if (child.nodeType === NodeType.TEXT_NODE) directText += child.text;
  }

  const swid = attrs['data-sw-id'];
  const id = attrs.id;
  // Nodes the injector refuses to touch (components, v-for, v-if, keyed JSX)
  // keep the structural path selector: a derived id would point at nothing.
  const autoId =
    !swid && !id && canAutoId(rawTag, attrs, dynamicAncestor) ? stableIdFromPath(path) : '';
  const selector = swid
    ? `[data-sw-id="${escapeAttr(swid)}"]`
    : id
      ? `#${escapeCss(id)}`
      : autoId
        ? swIdSelector(autoId)
        : path;

  const children = buildChildren(el, path, dynamicAncestor || !canAutoId(rawTag, attrs, dynamicAncestor));
  // The signature deliberately ignores the text: a copy edit inside a node
  // must not change its identity, otherwise every text change would be read
  // as "one node disappeared, another node appeared".
  const key = swid
    ? `sid:${swid}`
    : id
      ? `id:${id}`
      : autoId
        ? `sid:${autoId}`
        : `sig:${tag}|${attrs.class || ''}`;

  return {
    tag,
    attrs,
    directText,
    textContent: collectText(el),
    children,
    selector,
    key,
    index,
    outerHTML: marked ? el.outerHTML.replace(/\s+data-sw-dyn="[^"]*"/, '') : el.outerHTML,
  };
}

/** Every descendant text node, ignoring script / style / template / noscript. */
function collectText(el: HTMLElement): string {
  let out = '';
  for (const child of el.childNodes) {
    if (child.nodeType === NodeType.TEXT_NODE) {
      out += child.text;
      continue;
    }
    if (child.nodeType !== NodeType.ELEMENT_NODE) continue;
    const tag = ((child as HTMLElement).rawTagName || '').toLowerCase();
    if (tag && SKIP_TAGS.has(tag)) continue;
    out += collectText(child as HTMLElement);
  }
  return out;
}

/** 跨 create 共享的序号，保证生成的 `data-sw-id` 不重复。 */
let createTextSeq = 0;

/**
 * 把一次新增元素的 HTML 拆成「空结构 + 逐文本节点」。
 *
 * 旧行为把整段 outerHTML 塞进一个 create，文字会跟着盒子一起弹出来，没有任何
 * 光标动作。这里把每个「纯文本叶子元素」的文字抽成独立 text op，create 只留
 * 空盒子，于是每个字都由某只光标逐字键入。
 *
 * 选择器带上 create 的根基选择器（`#hero #title`），服务端 normalize 的依赖
 * 补全会据此让 text op 等到盒子插入之后再执行。
 */
function splitCreateText(
  html: string,
  baseSelector: string,
): { html: string; texts: Array<{ selector: string; text: string }> } {
  const texts: Array<{ selector: string; text: string }> = [];
  let root: HTMLElement;
  try {
    root = parse(html, { comment: false });
  } catch {
    return { html, texts };
  }
  const first = root.childNodes.find((node) => node.nodeType === NodeType.ELEMENT_NODE) as
    | HTMLElement
    | undefined;
  if (!first) return { html, texts };

  const walk = (el: HTMLElement): void => {
    const tag = (el.rawTagName || '').toLowerCase();
    if (SKIP_TAGS.has(tag)) return;
    const hasElementChild = el.childNodes.some((node) => node.nodeType === NodeType.ELEMENT_NODE);
    const ownText = el.childNodes
      .filter((node) => node.nodeType === NodeType.TEXT_NODE)
      .map((node) => node.text)
      .join('')
      .trim();

    // 只拆「没有元素子节点」的纯文本元素；混合内容保持原样，避免破坏行内标签。
    if (!hasElementChild && ownText) {
      const existing = el.getAttribute('data-sw-id');
      const domId = el.getAttribute('id');
      let leaf: string;
      if (existing) {
        leaf = `[data-sw-id="${existing}"]`;
      } else if (domId) {
        leaf = `#${domId}`;
      } else {
        createTextSeq += 1;
        const generated = `sw-t${createTextSeq}`;
        el.setAttribute('data-sw-id', generated);
        leaf = `[data-sw-id="${generated}"]`;
      }
      const selector = baseSelector && baseSelector !== leaf ? `${baseSelector} ${leaf}` : leaf;
      texts.push({ selector, text: ownText });
      el.set_content('');
      return;
    }

    for (const child of el.childNodes) {
      if (child.nodeType === NodeType.ELEMENT_NODE) walk(child as HTMLElement);
    }
  };

  walk(first);
  return { html: first.outerHTML, texts };
}

function diffLists(
  beforeList: SElement[],
  afterList: SElement[],
  parentSelector: string,
  ops: SwarmOp[],
  skipText = false,
): void {
  const beforeMap = mapByOccurrence(beforeList);
  const afterMap = mapByOccurrence(afterList);
  const usedBefore = new Set<SElement>();

  // Same children, different order -> one reorder op for the whole parent.
  if (isPureReorder(beforeList, afterList, beforeMap)) {
    const reorder = {
      id: '',
      kind: 'reorder' as const,
      parentSelector,
      items: afterList.map((el) => el.selector),
    };
    ops.push(reorder);
  }

  // A node without a stable id keys off its class (`sig:tag|class`), so a pure
  // class edit would read as "one node left, another arrived" — a delete plus a
  // create instead of a style animation. Re-pair those before the main loop,
  // and only when the class attribute is the *single* difference.
  const renames = matchClassRenames(beforeList, afterList, beforeMap, afterMap);

  for (const [key, afterEl] of afterMap) {
    const beforeEl = beforeMap.get(key) ?? renames.get(afterEl);
    if (!beforeEl) {
      // 新增节点：结构先落位，文字再逐节点键入（不再整块弹出来）。
      const split = splitCreateText(afterEl.outerHTML, afterEl.selector);
      const create: CreateOp = {
        id: '',
        kind: 'create',
        parentSelector,
        index: afterEl.index,
        html: split.html,
        selector: afterEl.selector,
      };
      ops.push(create);
      for (const item of split.texts) {
        ops.push({
          id: '',
          kind: 'text',
          selector: item.selector,
          beforeText: '',
          afterText: item.text,
        });
      }
      continue;
    }

    usedBefore.add(beforeEl);
    // An ancestor that already "owns" the whole text run stops its descendants
    // from emitting their own text ops; structure / style ops still go through.
    const textHandled = diffElement(beforeEl, afterEl, ops, skipText);
    diffLists(beforeEl.children, afterEl.children, afterEl.selector, ops, skipText || textHandled);
  }

  // Before-only nodes are explicit removals. Cross-parent moves are not
  // inferred here: without an identity pass that would be a guess.
  for (const el of beforeList) {
    if (usedBefore.has(el) || !isDeletable(el)) continue;
    const remove: DeleteOp = {
      id: '',
      kind: 'delete',
      selector: el.selector,
      parentSelector,
    };
    ops.push(remove);
  }
}

/**
 * A reorder is only emitted when the parent kept exactly the same children
 * and only their order changed. Selector stability matters: the overlay
 * resolves these selectors *before* moving anything, so `tag:nth-of-type()`
 * paths (which describe the old order) would point at the wrong nodes.
 */
function isPureReorder(
  beforeList: SElement[],
  afterList: SElement[],
  beforeMap: Map<string, SElement>,
): boolean {
  if (beforeList.length < 2 || beforeList.length !== afterList.length) return false;
  const beforeKeys = occurrenceKeys(beforeList);
  const afterKeys = occurrenceKeys(afterList);
  if (!afterKeys.every((key) => beforeMap.has(key))) return false;
  if (beforeKeys.join('|') === afterKeys.join('|')) return false;
  return afterList.every((el) => isStableSelector(el.selector));
}

function occurrenceKeys(list: SElement[]): string[] {
  const counts = new Map<string, number>();
  return list.map((el) => {
    const n = counts.get(el.key) || 0;
    counts.set(el.key, n + 1);
    return `${el.key}#${n}`;
  });
}

function isStableSelector(selector: string): boolean {
  return selector.startsWith('[data-sw-id=') || selector.startsWith('#');
}

/**
 * Pairs "before" / "after" nodes whose only difference is the class attribute.
 * Both must sit on the same structural path (the path ignores `class`), so the
 * pair is provably the same node; any other attribute difference keeps the old
 * delete + create reading.
 */
function matchClassRenames(
  beforeList: SElement[],
  afterList: SElement[],
  beforeMap: Map<string, SElement>,
  afterMap: Map<string, SElement>,
): Map<SElement, SElement> {
  const matchedBefore = new Set<SElement>();
  const matchedAfter = new Set<SElement>();
  for (const [key, afterEl] of afterMap) {
    const beforeEl = beforeMap.get(key);
    if (!beforeEl) continue;
    matchedBefore.add(beforeEl);
    matchedAfter.add(afterEl);
  }
  const renames = new Map<SElement, SElement>();
  for (const afterEl of afterList) {
    if (matchedAfter.has(afterEl)) continue;
    const beforeEl = beforeList.find(
      (candidate) => !matchedBefore.has(candidate) && sameNodeButClass(candidate, afterEl),
    );
    if (!beforeEl) continue;
    matchedBefore.add(beforeEl);
    matchedAfter.add(afterEl);
    renames.set(afterEl, beforeEl);
  }
  return renames;
}

function sameNodeButClass(before: SElement, after: SElement): boolean {
  if (before.tag !== after.tag || before.selector !== after.selector) return false;
  // Id-bearing nodes never come through here: their key ignores the class.
  if (isStableSelector(after.selector)) return false;
  const beforeAttrs: Record<string, string> = { ...before.attrs };
  const afterAttrs: Record<string, string> = { ...after.attrs };
  delete beforeAttrs.class;
  delete afterAttrs.class;
  const beforeKeys = Object.keys(beforeAttrs);
  const afterKeys = Object.keys(afterAttrs);
  if (beforeKeys.length !== afterKeys.length) return false;
  return beforeKeys.every((attr) => beforeAttrs[attr] === afterAttrs[attr]);
}

const PROTECTED_IDS = new Set(['app']);

function isDeletable(el: SElement): boolean {
  if (el.tag === 'body' || el.tag === 'html' || el.tag === 'head') return false;
  if (el.attrs.id && PROTECTED_IDS.has(el.attrs.id)) return false;
  // Template / JSX expressions are resolved at runtime; the same removal
  // could be an intentional conditional, so leave them alone.
  return !isDynamicText(el.outerHTML);
}

/**
 * Emits the text op for the *highest* stable container that owns the change.
 * Returns true when this element produced a text op, which tells `diffLists`
 * to skip text for the whole subtree (one deep op instead of one op per
 * `<strong>` / `<em>` - otherwise the inline children would fight over the
 * same characters).
 */
function diffElement(
  before: SElement,
  after: SElement,
  ops: SwarmOp[],
  skipText = false,
): boolean {
  const textHandled = skipText ? false : diffText(before, after, ops);

  const changes: StyleChange[] = [];
  // Class is a style source of its own: the animator swaps the attribute behind
  // a transition and maps the utility tokens it added / removed onto the CSS
  // properties those tokens move.
  const classChange = diffClass(before.attrs.class, after.attrs.class);
  if (classChange) changes.push(classChange);

  const beforeStyle = parseStyle(before.attrs.style);
  const afterStyle = parseStyle(after.attrs.style);
  for (const prop of new Set([...Object.keys(beforeStyle), ...Object.keys(afterStyle)])) {
    const b = beforeStyle[prop] || '';
    const a = afterStyle[prop] || '';
    if (b !== a) changes.push({ prop, before: b, after: a });
  }
  if (changes.length) {
    const styleOp: StyleOp = {
      id: '',
      kind: 'style',
      selector: after.selector,
      changes,
    };
    ops.push(styleOp);
  }

  return textHandled;
}

/**
 * `class` before → after. Only the attribute string is carried: which utilities
 * appeared / disappeared is decided by the animator, so the diff model never
 * needs a Tailwind engine of its own. Template / JSX expressions are left alone
 * because a runtime binding cannot be replayed by a static edit.
 */
function diffClass(before?: string, after?: string): StyleChange | null {
  const previous = (before || '').trim();
  const next = (after || '').trim();
  if (previous === next) return null;
  if (isDynamicText(previous) || isDynamicText(next)) return null;
  return { prop: 'class', before: previous, after: next };
}

function diffText(before: SElement, after: SElement, ops: SwarmOp[]): boolean {
  const beforeText = before.textContent;
  const afterText = after.textContent;
  if (beforeText === afterText) return false;
  // A container with block children is a layout of text blocks, not one run:
  // recursing keeps the op on the block that actually changed instead of
  // hiding (and retyping) the whole page.
  if (!isTextRun(after)) return false;
  if (!sameStructure(before, after)) return false;
  if (!afterText.trim().length && !beforeText.trim().length) return false;
  if (isDynamicText(afterText)) return false;

  const deep = after.children.length > 0;
  const textOp: TextOp = {
    id: '',
    kind: 'text',
    selector: after.selector,
    beforeText,
    afterText,
    edits: charDiff(beforeText, afterText),
    mode: deep ? 'deep' : 'direct',
  };
  ops.push(textOp);
  return true;
}

/** True when every element child flows inside the same line of text. */
function isTextRun(el: SElement): boolean {
  return el.children.every((child) => INLINE_TAGS.has(child.tag));
}

/** Structural stability (children identity, recursively), text excluded. */
function sameStructure(before: SElement, after: SElement): boolean {
  if (before.children.length !== after.children.length) return false;
  return before.children.every((child, index) => {
    const other = after.children[index];
    if (!other) return false;
    if (child.key !== other.key || child.tag !== other.tag) return false;
    return sameStructure(child, other);
  });
}

function mapByOccurrence(list: SElement[]): Map<string, SElement> {
  const counts = new Map<string, number>();
  const map = new Map<string, SElement>();
  for (const el of list) {
    const n = counts.get(el.key) || 0;
    counts.set(el.key, n + 1);
    map.set(`${el.key}#${n}`, el);
  }
  return map;
}

function parseStyle(value?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!value) return out;
  for (const part of value.split(';')) {
    const colon = part.indexOf(':');
    if (colon < 0) continue;
    const prop = part.slice(0, colon).trim().toLowerCase();
    if (!prop) continue;
    out[prop] = part.slice(colon + 1).trim();
  }
  return out;
}

function isDynamicText(text: string): boolean {
  return /\{\{|\{%|<%|\$\{/.test(text);
}

/* -------------------------------------------------------------------------- */
/* Stylesheet diffs                                                            */
/* -------------------------------------------------------------------------- */

/**
 * The most nodes one stylesheet edit may highlight. A stylesheet change is a
 * "which rules moved" question, not a full-page repaint: the overlay rings the
 * matching elements, so a runaway list would flash the whole document.
 */
const CSS_OP_LIMIT = 6;
const CSS_SELECTOR_MAX = 160;

/** Selectors the overlay can hand to `querySelector` without guessing. */
function isHighlightableSelector(selector: string): boolean {
  if (!selector || selector.length > CSS_SELECTOR_MAX) return false;
  if (selector.includes('{') || selector.includes('}') || selector.includes('@')) return false;
  // Pseudo classes / elements and keyframe steps describe a *state*, not a node.
  if (selector.includes(':')) return false;
  if (selector.includes('%')) return false;
  if (selector === '*' || selector.includes('*')) return false;
  // Tailwind escapes (`sm\:p-4`) are not valid runtime selectors.
  if (selector.includes('\\')) return false;
  return true;
}

/**
 * Splits a stylesheet into `selector -> declarations`. Nested at-rules
 * (`@media`, `@supports`, `@layer`, `@container`) are descended into; `@` blocks
 * with no rules inside (`@font-face`, `@keyframes`) simply contribute nothing.
 */
export function parseCssRules(source: string): Map<string, string> {
  const rules = new Map<string, string>();
  const clean = source.replace(/\/\*[\s\S]*?\*\//g, '');

  const walk = (css: string): void => {
    let preludeStart = 0;
    for (let i = 0; i < css.length; i++) {
      if (css[i] === ';') {
        // A top-level statement (`@import …;`) has no body.
        preludeStart = i + 1;
        continue;
      }
      if (css[i] !== '{') continue;
      const close = closingBrace(css, i);
      if (close < 0) return;
      const prelude = css.slice(preludeStart, i).trim();
      const body = css.slice(i + 1, close);
      if (prelude.startsWith('@')) {
        walk(body);
      } else if (prelude) {
        const declarations = normalizeDeclarations(body);
        if (declarations) {
          for (const part of prelude.split(',')) {
            const selector = part.trim();
            if (!selector) continue;
            // The cascade keeps the last declaration block for a selector.
            rules.set(selector, declarations);
          }
        }
      }
      i = close;
      preludeStart = close + 1;
    }
  };

  walk(clean);
  return rules;
}

/** Index of the `}` closing the block opened at `open`, honouring quotes. */
function closingBrace(css: string, open: number): number {
  let depth = 0;
  let quote = '';
  for (let i = open; i < css.length; i++) {
    const ch = css[i];
    if (quote) {
      if (ch === quote && css[i - 1] !== '\\') quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function normalizeDeclarations(body: string): string {
  return body
    .replace(/\s+/g, ' ')
    .replace(/\s*([:;{}])\s*/g, '$1')
    .replace(/;\s*$/, '')
    .trim();
}

/**
 * One `style` op per changed selector, carrying the rule that moved. The
 * *values* are applied by Vite's own CSS hot update; the overlay only needs the
 * selector so it knows which nodes to ring for 360ms.
 */
function buildCssOps(beforeSrc: string, afterSrc: string): SwarmOp[] {
  const beforeRules = parseCssRules(beforeSrc);
  const afterRules = parseCssRules(afterSrc);
  const ops: SwarmOp[] = [];
  for (const [selector, declarations] of afterRules) {
    const previous = beforeRules.get(selector);
    if (previous === declarations) continue;
    if (!isHighlightableSelector(selector)) continue;
    const op: StyleOp = {
      id: '',
      kind: 'style',
      selector,
      changes: [{ prop: 'css', before: previous || '', after: declarations }],
    };
    ops.push(op);
    if (ops.length >= CSS_OP_LIMIT) break;
  }
  return ops;
}

function escapeAttr(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function escapeCss(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, (ch) => `\\${ch.codePointAt(0)!.toString(16)} `);
}

/* -------------------------------------------------------------------------- */
/* Best-effort JSX extraction                                                 */
/* -------------------------------------------------------------------------- */

function extractJsxMarkup(src: string): string {
  let jsx = findReturnedJsx(src);
  if (!jsx) return '';
  jsx = jsx.replace(/\{\/\*[\s\S]*?\*\/\}/g, '');
  // `key={...}` and `{...props}` make a JSX node dynamic. Record that *before*
  // the expressions are stripped, so the diff model agrees with the injector
  // about which nodes may never receive a stable id.
  jsx = jsx.replace(/\s+key=\{/g, ' data-sw-dyn="1" key={');
  jsx = jsx.replace(/(<[A-Za-z][\w.$-]*)(\s*\{\.\.\.)/g, '$1 data-sw-dyn="1"$2');
  jsx = convertStyleObjects(jsx);
  jsx = jsx.replace(/\bclassName=/g, 'class=').replace(/\bhtmlFor=/g, 'for=');
  jsx = stripJsxExpressions(jsx);
  jsx = jsx.replace(/<\/?>/g, '');
  jsx = jsx.replace(/\s+[\w:-]+=(?=\s|\/?>)/g, '');
  return jsx;
}

function findReturnedJsx(src: string): string {
  const candidates: string[] = [];

  const patterns = [/return\s*\(/g, /=>\s*\(/g];
  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(src))) {
      const open = match.index + match[0].length - 1;
      const close = findMatching(src, open, '(', ')');
      if (close > open) candidates.push(src.slice(open + 1, close));
    }
  }

  if (!candidates.length) {
    const arrow = src.search(/=>\s*</);
    if (arrow >= 0) candidates.push(src.slice(src.indexOf('<', arrow)));
  }

  candidates.sort((a, b) => b.length - a.length);
  return candidates[0]?.trim() || '';
}

function findMatching(src: string, start: number, open: string, close: string): number {
  let depth = 0;
  let quote = '';
  let escaped = false;
  let lineComment = false;
  let blockComment = false;

  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];

    if (lineComment) {
      if (ch === '\n') lineComment = false;
      continue;
    }
    if (blockComment) {
      if (ch === '*' && next === '/') {
        blockComment = false;
        i++;
      }
      continue;
    }
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '/' && next === '/') {
      lineComment = true;
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      blockComment = true;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function stripJsxExpressions(src: string): string {
  let out = '';
  for (let i = 0; i < src.length; i++) {
    if (src[i] !== '{') {
      out += src[i];
      continue;
    }
    const close = findMatching(src, i, '{', '}');
    if (close < 0) {
      out += src[i];
      continue;
    }
    out += ' ';
    i = close;
  }
  return out;
}

function convertStyleObjects(src: string): string {
  return src.replace(/style=\{\{([^{}]*)\}\}/g, (_all, body: string) => {
    const declarations = splitTopLevel(body, ',')
      .map((entry) => {
        const colon = entry.indexOf(':');
        if (colon < 0) return '';
        const key = entry.slice(0, colon).trim();
        let value = entry.slice(colon + 1).trim();
        if (!/^[A-Za-z_$][\w$]*$/.test(key)) return '';
        if (!/^(['"`]).*\1$/.test(value) && !/^-?\d+(\.\d+)?$/.test(value)) return '';
        value = value.replace(/^['"`]|['"`]$/g, '');
        const prop = key.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`);
        return `${prop}: ${value}`;
      })
      .filter(Boolean);
    return declarations.length ? `style="${declarations.join('; ')}"` : '';
  });
}

function splitTopLevel(value: string, separator: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quote = '';
  let depth = 0;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (quote) {
      current += ch;
      if (ch === quote && value[i - 1] !== '\\') quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    if (ch === ')' || ch === ']' || ch === '}') depth--;
    if (ch === separator && depth === 0) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current);
  return parts;
}
