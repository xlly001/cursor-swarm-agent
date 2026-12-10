/**
 * `data-sw-id` injection for real Vue 3 / React projects.
 *
 * Three source shapes, one contract: an element the overlay may need to
 * address gets a stable `data-sw-id="sw-<hash>"`, unless it is already
 * identified (`id` / `data-sw-id`) or is dynamic — `v-for`, `v-if`,
 * `v-else-if` / `v-else`, keyed JSX, `{...props}`, `.map()` callbacks,
 * component subtrees, and template / slot machinery.
 *
 * Everything happens in memory inside Vite's `transform` / `transformIndexHtml`
 * hooks with `apply: 'serve'`: the file on disk is never rewritten, and the
 * returned MagicString map keeps the sourcemap chain intact.
 *
 * Path segment spelling and the "may this node get an id?" predicate live in
 * `shared/node-id.ts` and are shared with `shared/source-model.ts`, so the id
 * a diff produces for a node is the id the browser actually has.
 */
import MagicString from 'magic-string';
import { parse as parseVue } from '@vue/compiler-dom';
import { parse as parseJs } from '@babel/parser';
import { parse as parseHtml, type HTMLElement, NodeType } from 'node-html-parser';
import type { Plugin } from 'vite';
import {
  SPECIAL_TAGS,
  canAutoId,
  childOrdinal,
  elementPath,
  stableIdFromPath,
} from '../shared/node-id.ts';

const VUE_NODE_ELEMENT = 1;
const VUE_PROP_ATTRIBUTE = 6;

interface Edit {
  pos: number;
  text: string;
}

export interface SwIdTransformResult {
  code: string;
  map: ReturnType<MagicString['generateMap']>;
}

/** Files we are willing to touch. Everything else is passed through untouched. */
const INJECTABLE = /\.(vue|tsx|jsx|html?)$/i;

export function isInjectableId(id: string): boolean {
  if (id.includes('?')) return false; // SFC sub-requests (style/script blocks)
  if (id.includes('/node_modules/') || id.startsWith('\0')) return false;
  return INJECTABLE.test(id);
}

/** Entry point used by the cursor-swarm plugin's `transform` hook. */
export function injectSwIds(code: string, id: string): SwIdTransformResult | null {
  if (!isInjectableId(id)) return null;
  const clean = id.toLowerCase();
  if (clean.endsWith('.vue')) return transformVue(code, id);
  if (clean.endsWith('.tsx') || clean.endsWith('.jsx')) return transformJsx(code, id);
  if (clean.endsWith('.html') || clean.endsWith('.htm')) return transformHtml(code, id);
  return null;
}

/** HTML documents: the entry `index.html`, or any html served by Vite. */
export function injectSwIdsIntoHtml(html: string): string {
  let doc: HTMLElement;
  try {
    doc = parseHtml(html, { comment: true });
  } catch {
    return html;
  }
  const body = doc.querySelector('body') || doc;
  const edits: Edit[] = [];
  collectHtmlIds(body.childNodes, 'body', false, edits);
  return applyEdits(html, edits) ?? html;
}

function transformHtml(html: string, id: string): SwIdTransformResult | null {
  const doc = parseHtml(html, { comment: true });
  const body = doc.querySelector('body') || doc;
  const edits: Edit[] = [];
  collectHtmlIds(body.childNodes, 'body', false, edits);
  return finish(html, edits, id);
}

function collectHtmlIds(
  nodes: unknown[],
  parentPath: string,
  dynamicAncestor: boolean,
  edits: Edit[],
): void {
  const counts = new Map<string, number>();
  for (const raw of nodes) {
    const node = raw as HTMLElement & { nodeType: number };
    if (node.nodeType !== NodeType.ELEMENT_NODE) continue;
    const rawTag = node.rawTagName || node.tagName || '';
    const tag = rawTag.toLowerCase();
    if (!tag || SPECIAL_TAGS.has(tag)) continue;

    const ordinal = childOrdinal(counts, tag);
    const path = elementPath(parentPath, tag, ordinal);
    const attrs = node.attributes as Record<string, string>;
    const identified = Object.hasOwn(attrs, 'data-sw-id') || Object.hasOwn(attrs, 'id');
    const dynamic = !canAutoId(rawTag, attrs, dynamicAncestor);

    if (!dynamic && !identified) {
      const start = node.range?.[0];
      if (typeof start === 'number') {
        edits.push({
          pos: start + 1 + rawTag.length,
          text: ` data-sw-id="${stableIdFromPath(path)}"`,
        });
      }
    }
    collectHtmlIds(node.childNodes, path, dynamic, edits);
  }
}

/* -------------------------------------------------------------------------- */
/* Vue 3 SFC                                                                  */
/* -------------------------------------------------------------------------- */

interface VueNode {
  type: number;
  tag?: string;
  props?: VueProp[];
  children?: VueNode[];
  loc?: { start?: { offset?: number } };
}

interface VueProp {
  type: number;
  name: string;
  arg?: { content?: string } | null;
  value?: { content?: string } | null;
}

function transformVue(code: string, id: string): SwIdTransformResult | null {
  const match = /<template\b[^>]*>([\s\S]*)<\/template>/i.exec(code);
  if (!match) return null;
  const base = match.index + match[0].indexOf('>') + 1;
  let children: VueNode[];
  try {
    const ast = parseVue(match[1], { comments: true }) as unknown as { children?: VueNode[] };
    children = ast.children || [];
  } catch {
    return null;
  }

  const edits: Edit[] = [];
  walkVue(children, '', false, base, edits);
  return finish(code, edits, id);
}

function walkVue(
  nodes: VueNode[],
  parentPath: string,
  dynamicAncestor: boolean,
  base: number,
  edits: Edit[],
): void {
  const counts = new Map<string, number>();
  for (const node of nodes) {
    if (node.type !== VUE_NODE_ELEMENT) continue;
    const rawTag = node.tag || '';
    const tag = rawTag.toLowerCase();
    if (!tag || SPECIAL_TAGS.has(tag)) continue;

    const ordinal = childOrdinal(counts, tag);
    const path = elementPath(parentPath, tag, ordinal);
    const attrs = vueAttrs(node);
    const identified = Object.hasOwn(attrs, 'data-sw-id') || Object.hasOwn(attrs, 'id');
    const dynamic = !canAutoId(rawTag, attrs, dynamicAncestor);

    if (!dynamic && !identified) {
      const offset = node.loc?.start?.offset;
      if (typeof offset === 'number') {
        edits.push({
          pos: base + offset + 1 + rawTag.length,
          text: ` data-sw-id="${stableIdFromPath(path)}"`,
        });
      }
    }
    walkVue(node.children || [], path, dynamic, base, edits);
  }
}

/** Normalise Vue's prop list into the shape the diff model sees in markup. */
function vueAttrs(node: VueNode): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const prop of node.props || []) {
    if (prop.type === VUE_PROP_ATTRIBUTE) {
      attrs[prop.name] = prop.value?.content ?? '';
      continue;
    }
    const arg = prop.arg?.content;
    if (arg) {
      const prefix = prop.name === 'bind' ? ':' : prop.name === 'on' ? '@' : prop.name;
      attrs[`${prefix}${arg}`] = '';
    }
    attrs[prop.name] = arg ?? '';
  }
  return attrs;
}

/* -------------------------------------------------------------------------- */
/* JSX / TSX                                                                  */
/* -------------------------------------------------------------------------- */

type AnyNode = Record<string, any>;

function transformJsx(code: string, id: string): SwIdTransformResult | null {
  let program: AnyNode;
  try {
    program = parseJs(code, {
      sourceType: 'module',
      plugins: ['jsx', 'typescript'],
      errorRecovery: true,
    }).program as unknown as AnyNode;
  } catch {
    return null;
  }

  const roots: AnyNode[] = [];
  collectJsxRoots(program, roots);
  const edits: Edit[] = [];
  // Root ordinals mirror `buildChildren(root, '')` in the diff model: only the
  // outermost JSX expression becomes the root element.
  const counts = new Map<string, number>();
  for (const root of roots) {
    if (root.type !== 'JSXElement') continue; // `<></>` has no addressable node
    const rawTag = jsxTagName(root.openingElement?.name as AnyNode);
    const tag = rawTag.toLowerCase();
    if (!tag || SPECIAL_TAGS.has(tag)) continue;
    walkJsx(root, elementPath('', tag, childOrdinal(counts, tag)), false, edits);
  }
  return finish(code, edits, id);
}

/**
 * Outermost JSX expressions only. Descending *into* a JSXElement here would
 * also reach `{items.map(...)}` callbacks, whose elements must stay untouched.
 */
function collectJsxRoots(node: AnyNode, out: AnyNode[]): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectJsxRoots(item as AnyNode, out);
    return;
  }
  if (node.type === 'JSXElement' || node.type === 'JSXFragment') {
    out.push(node);
    return;
  }
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'range' || key === 'extra') continue;
    const value = node[key];
    if (value && typeof value === 'object') collectJsxRoots(value as AnyNode, out);
  }
}

function walkJsx(element: AnyNode, path: string, dynamicAncestor: boolean, edits: Edit[]): void {
  const opening = element.openingElement as AnyNode | undefined;
  if (!opening) return;
  const rawTag = jsxTagName(opening.name as AnyNode);
  const tag = rawTag.toLowerCase();
  if (!tag || SPECIAL_TAGS.has(tag)) return;

  const attrs: Record<string, string> = {};
  for (const attr of (opening.attributes || []) as AnyNode[]) {
    if (attr.type === 'JSXAttribute') {
      const name = attr.name?.name ?? attr.name?.name?.name ?? attr.name?.type;
      attrs[typeof name === 'string' ? name : String(name)] = '';
    } else {
      attrs['data-sw-dyn'] = '1'; // {...props}
    }
  }

  const identified = Object.hasOwn(attrs, 'data-sw-id') || Object.hasOwn(attrs, 'id');
  const dynamic = !canAutoId(rawTag, attrs, dynamicAncestor);
  if (!dynamic && !identified) {
    const nameEnd = opening.name?.end;
    if (typeof nameEnd === 'number') {
      edits.push({ pos: nameEnd, text: ` data-sw-id="${stableIdFromPath(path)}"` });
    }
  }

  // Only direct JSX children are walked: elements inside `{...}` expressions
  // (`.map()` callbacks, conditional helpers) are never injected.
  const counts = new Map<string, number>();
  for (const child of (element.children || []) as AnyNode[]) {
    if (child.type !== 'JSXElement') continue;
    const childTag = jsxTagName(child.openingElement?.name as AnyNode).toLowerCase();
    if (!childTag || SPECIAL_TAGS.has(childTag)) continue;
    walkJsx(child, elementPath(path, childTag, childOrdinal(counts, childTag)), dynamic, edits);
  }
}

function jsxTagName(name: AnyNode | undefined): string {
  if (!name) return '';
  if (name.type === 'JSXIdentifier') return String(name.name ?? '');
  if (name.type === 'JSXMemberExpression') {
    return `${jsxTagName(name.object as AnyNode)}.${jsxTagName(name.property as AnyNode)}`;
  }
  if (name.type === 'JSXNamespacedName') {
    return `${jsxTagName(name.namespace as AnyNode)}:${jsxTagName(name.name as AnyNode)}`;
  }
  return '';
}

/* -------------------------------------------------------------------------- */

function applyEdits(code: string, edits: Edit[]): string | null {
  if (!edits.length) return null;
  const ms = new MagicString(code);
  for (const edit of edits) ms.appendLeft(edit.pos, edit.text);
  return ms.toString();
}

function finish(code: string, edits: Edit[], id: string): SwIdTransformResult | null {
  if (!edits.length) return null;
  const ms = new MagicString(code);
  for (const edit of edits) ms.appendLeft(edit.pos, edit.text);
  return {
    code: ms.toString(),
    map: ms.generateMap({ hires: 'boundary', source: id, includeContent: true }),
  };
}

/** Vite plugin wrapper, for a project that wants the injector on its own. */
export default function injectSwIdPlugin(): Plugin {
  return {
    name: 'cursor-swarm:inject-sw-id',
    apply: 'serve',
    enforce: 'pre',
    transform(code, id) {
      return injectSwIds(code, id);
    },
    transformIndexHtml(html) {
      return injectSwIdsIntoHtml(html);
    },
  };
}
