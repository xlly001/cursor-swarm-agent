/**
 * Shared wire types between the Vite watcher, the local service, the CLI and
 * the in-page overlay. Keep this file dependency-free so it can be bundled
 * both for Node and for the browser.
 */

export type EditType = 'delete' | 'insert';

export interface Edit {
  type: EditType;
  /** Index in code points inside the *current* working string. */
  index: number;
  text: string;
}

export interface OpMeta {
  id: string;
  order?: number;
  deps?: string[];
  source?: string;
  file?: string;
}

export interface TextOp extends OpMeta {
  kind: 'text';
  selector: string;
  /** Optional: the overlay can derive it from the live DOM when omitted. */
  beforeText?: string;
  afterText: string;
  edits?: Edit[];
  /**
   * `direct` (default): only the element's own direct text nodes.
   * `deep`: every text node inside the element, crossing inline children
   * such as `<strong>` / `<em>` / `<a>` while keeping that structure alive.
   */
  mode?: 'direct' | 'deep';
}

export interface CreateOp extends OpMeta {
  kind: 'create';
  parentSelector: string;
  /** Index among the parent's element children. */
  index: number;
  html: string;
  /** Selector of the node that will be created (usually data-sw-id). */
  selector: string;
}

export interface StyleChange {
  prop: string;
  before: string;
  after: string;
}

export interface StyleOp extends OpMeta {
  kind: 'style';
  selector: string;
  changes: StyleChange[];
  /** Transition length in ms for this op; the overlay default is 360. */
  duration?: number;
}

/**
 * Remove an existing node. `parentSelector` is required: the overlay needs it
 * to FLIP the surviving siblings, and the scheduler needs it as a structural
 * lock so two edits of the same parent never interleave.
 */
export interface DeleteOp extends OpMeta {
  kind: 'delete';
  selector: string;
  parentSelector: string;
}

/**
 * Move an existing node to another (or the same) parent without recreating it.
 * `fromParentSelector` is required as well: both parents reflow, so both
 * parents must be locked and both must be FLIP-compensated.
 */
export interface MoveOp extends OpMeta {
  kind: 'move';
  selector: string;
  /** Destination parent. */
  parentSelector: string;
  /** Origin parent; used for FLIP measurement and for the structural lock. */
  fromParentSelector: string;
  /** Destination index among the destination parent's element children. */
  index: number;
}

/**
 * Reorder the element children of one parent. `items` must list every child
 * (selectors of the existing nodes) in the wanted order. The name avoids
 * clashing with `OpMeta.order`, which is the numeric scheduling order.
 */
export interface ReorderOp extends OpMeta {
  kind: 'reorder';
  parentSelector: string;
  items: string[];
}

/**
 * A property on a non-DOM runtime (Three.js, canvas, WebGL, a chart instance)
 * that the page registered through `window.cursorSwarmBridge`.
 *
 * The cursor still has a real DOM anchor (`selector`, usually the canvas or its
 * wrapper) so it can fly there, press, drag and release like everywhere else;
 * the *writes* are handed to the page's own `set` / `call`, which is the only
 * place that knows how to talk to the renderer. Numbers and hex colours are
 * interpolated on the overlay's clock, so a bridge tween looks exactly like a
 * CSS tween next to it.
 */
export interface BridgeOp extends OpMeta {
  kind: 'bridge';
  /** DOM anchor the cursor travels to (canvas / wrapper). */
  selector: string;
  /** Key the page registered, e.g. `orbit`, `mesh-spin`, `sky-color`. */
  target: string;
  /** Property name, or method name when `action` is `call`. */
  prop: string;
  /** Explicit start value; omitted = read through the target's `get`. */
  from?: number | string;
  /** End value. Required unless `action` is `call`. */
  to?: number | string;
  /** Tween length in ms (default 900). Ignored by `call`. */
  duration?: number;
  /** `tween` (default) interpolates, `set` writes once, `call` invokes. */
  action?: 'tween' | 'set' | 'call';
  /** Arguments for `action: 'call'`. */
  args?: unknown[];
}

export type SwarmOp = TextOp | CreateOp | StyleOp | DeleteOp | MoveOp | ReorderOp | BridgeOp;

export interface BatchMessage {
  type: 'batch';
  batchId: string;
  createdAt: number;
  source: string;
  file?: string;
  ops: SwarmOp[];
  /** Set only for batches produced by a streaming producer. */
  streamId?: string;
  blockId?: string;
  /** Index of the part when a committed block is split into batches. */
  part?: number;
}

export interface HelloMessage {
  type: 'hello';
  serverTime: number;
  cursorCount: number;
  clients: number;
}

export type ServerMessage = BatchMessage | HelloMessage;

export interface ApplyRequest {
  ops?: Array<Partial<SwarmOp> & Record<string, unknown>>;
  file?: string;
  before?: string;
  after?: string;
  source?: string;
}
