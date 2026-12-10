/**
 * Operation normalisation shared by the HTTP endpoints and the streaming
 * service. This used to live inside server/index.ts; it was moved here
 * verbatim (including the delete / move / reorder branches) so
 * `server/index.ts` and `server/stream.ts` can both import it without a
 * circular dependency.
 *
 * Behaviour is intentionally unchanged from the original implementation.
 */
import type {
  BridgeOp,
  CreateOp,
  DeleteOp,
  MoveOp,
  ReorderOp,
  StyleChange,
  StyleOp,
  SwarmOp,
  TextOp,
} from '../shared/types.ts';

export function normalizeOps(raw: unknown, source: string, file?: string): SwarmOp[] {
  if (!Array.isArray(raw)) return [];
  const ops: SwarmOp[] = [];
  const used = new Set<string>();

  raw.forEach((item, index) => {
    if (!item || typeof item !== 'object') return;
    const input = item as Record<string, unknown>;
    let id = str(input.id) || `op-${Date.now().toString(36)}-${index}`;
    while (used.has(id)) id = `${id}-${index}`;
    used.add(id);

    const meta = {
      id,
      order: typeof input.order === 'number' ? input.order : index,
      deps: Array.isArray(input.deps) ? input.deps.filter((dep): dep is string => typeof dep === 'string') : [],
      source: str(input.source) || source,
      file: str(input.file) || file,
    };

    if (input.kind === 'text') {
      const selector = str(input.selector);
      const afterText = str(input.afterText) ?? str(input.text);
      if (!selector || afterText === undefined) return;
      const op: TextOp = {
        ...meta,
        kind: 'text',
        selector,
        beforeText: str(input.beforeText),
        afterText,
        edits: Array.isArray(input.edits) ? (input.edits as TextOp['edits']) : undefined,
        mode: input.mode === 'deep' ? 'deep' : input.mode === 'direct' ? 'direct' : undefined,
      };
      ops.push(op);
      return;
    }

    if (input.kind === 'create') {
      const parentSelector = str(input.parentSelector);
      const html = str(input.html);
      if (!parentSelector || !html) return;
      const selector = str(input.selector) || selectorFromHtml(html);
      if (!selector) return;
      const op: CreateOp = {
        ...meta,
        kind: 'create',
        parentSelector,
        index: typeof input.index === 'number' ? Math.max(0, input.index) : 0,
        html,
        selector,
      };
      ops.push(op);
      return;
    }

    if (input.kind === 'style') {
      const selector = str(input.selector);
      if (!selector || !Array.isArray(input.changes)) return;
      const changes: StyleChange[] = [];
      for (const item2 of input.changes) {
        if (!item2 || typeof item2 !== 'object') continue;
        const change = item2 as Record<string, unknown>;
        const prop = str(change.prop);
        const after = str(change.after);
        if (!prop || after === undefined) continue;
        changes.push({ prop, before: str(change.before) || '', after });
      }
      if (!changes.length) return;
      const duration =
        typeof input.duration === 'number' && Number.isFinite(input.duration)
          ? Math.min(4000, Math.max(120, Math.round(input.duration)))
          : undefined;
      const op: StyleOp = { ...meta, kind: 'style', selector, changes };
      if (duration !== undefined) op.duration = duration;
      ops.push(op);
      return;
    }

    if (input.kind === 'delete') {
      const selector = str(input.selector);
      const parentSelector = str(input.parentSelector);
      // The parent is not decoration: it drives the sibling FLIP and the
      // structural lock, so an op without it is not executable.
      if (!selector || !parentSelector) return;
      const op: DeleteOp = { ...meta, kind: 'delete', selector, parentSelector };
      ops.push(op);
      return;
    }

    if (input.kind === 'move') {
      const selector = str(input.selector);
      const parentSelector = str(input.parentSelector);
      const fromParentSelector = str(input.fromParentSelector);
      if (!selector || !parentSelector || !fromParentSelector) return;
      const op: MoveOp = {
        ...meta,
        kind: 'move',
        selector,
        parentSelector,
        fromParentSelector,
        index: typeof input.index === 'number' && Number.isFinite(input.index) ? Math.max(0, Math.trunc(input.index)) : 0,
      };
      ops.push(op);
      return;
    }

    if (input.kind === 'reorder') {
      const parentSelector = str(input.parentSelector);
      const rawItems = Array.isArray(input.items) ? input.items : Array.isArray(input.order) ? input.order : null;
      if (!parentSelector || !rawItems) return;
      const items = rawItems.filter((sel): sel is string => typeof sel === 'string' && sel.trim().length > 0);
      if (!items.length) return;
      const op: ReorderOp = { ...meta, kind: 'reorder', parentSelector, items };
      ops.push(op);
      return;
    }

    if (input.kind === 'bridge') {
      // `target` and `prop` are the contract; `selector` is only where the
      // cursor stands, so a page without a canvas still gets a valid op (the
      // overlay falls back to the middle of the viewport).
      const target = str(input.target);
      const prop = str(input.prop);
      const selector = str(input.selector) || 'body';
      if (!target || !prop) return;
      const action =
        input.action === 'set' || input.action === 'call' || input.action === 'tween'
          ? input.action
          : 'tween';
      const op: BridgeOp = { ...meta, kind: 'bridge', selector, target, prop, action };
      if (input.from !== undefined) op.from = input.from as number | string;
      if (input.to !== undefined) op.to = input.to as number | string;
      if (typeof input.duration === 'number' && Number.isFinite(input.duration)) {
        op.duration = Math.max(0, Math.trunc(input.duration));
      }
      if (Array.isArray(input.args)) op.args = input.args;
      ops.push(op);
    }
  });

  // A task inside a freshly inserted card must wait for the insertion.
  const creates = ops.filter((op): op is CreateOp => op.kind === 'create');
  for (const op of ops) {
    for (const create of creates) {
      if (op === create) continue;
      if (!opTargets(op).some((target) => target === create.selector || target.includes(create.selector))) {
        continue;
      }
      if (op.deps?.includes(create.id)) continue;
      op.deps = [...(op.deps || []), create.id];
    }
  }

  ops.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  return ops;
}

export function selectorFromHtml(html: string): string {
  const match = html.match(/data-sw-id\s*=\s*["']([^"']+)["']/i);
  return match ? `[data-sw-id="${match[1].replace(/"/g, '\\"')}"]` : '';
}

/** Every node a task touches, used to infer "this lives inside a new card". */
function opTargets(op: SwarmOp): string[] {
  if (op.kind === 'create') return [op.selector, op.parentSelector];
  if (op.kind === 'delete') return [op.selector, op.parentSelector];
  if (op.kind === 'move') return [op.selector, op.parentSelector, op.fromParentSelector];
  if (op.kind === 'reorder') return [op.parentSelector, ...op.items];
  return [op.selector];
}

export function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}
