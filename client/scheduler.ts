import type { SwarmOp } from '../shared/types.ts';
import type { CursorAction, CursorAgent } from './cursor.ts';
import { playback } from './playback.ts';
import { viewport } from './viewport.ts';

export type TaskStatus = 'queued' | 'running' | 'done' | 'failed' | 'unsupported';

/**
 * Thrown by a runner that reached a node the overlay can never animate (a
 * cross-document `<iframe>`, `<object>` or `<embed>`). The scheduler settles it
 * as `unsupported` and immediately continues with the rest of the queue, so one
 * impossible target never blocks the batch.
 */
export class UnsupportedTargetError extends Error {
  constructor(selector: string) {
    super(`unsupported target: ${selector}`);
    this.name = 'UnsupportedTargetError';
  }
}

export function isUnsupportedTargetError(error: unknown): error is UnsupportedTargetError {
  return error instanceof UnsupportedTargetError;
}

/**
 * Spacing between two assignments at 1×. The HUD's speed switch divides it
 * (1× / 2× / 4×), which is the "任务派发间隔" half of the speed contract; the
 * per-character delay in `text-animator` is the other half. It paces the
 * ramp-up only — a task still finishes with exactly the same result.
 */
export const DISPATCH_GAP_MS = 45;

export interface SchedulerState {
  paused: boolean;
  /** Speed multiplier the scheduler is pacing at (1 / 2 / 4). */
  speed: number;
  /** Tasks that reached `done` since the page loaded. */
  doneCount: number;
  /** Tasks that reached `failed` since the page loaded. */
  failedCount: number;
  /** Tasks whose target cannot be animated (iframe / object / embed). */
  unsupportedCount: number;
  /** Tasks enqueued since the page loaded (done + failed + unsupported + queued + running). */
  totalCount: number;
  runningCount: number;
  queuedCount: number;
  /** Newest batch and its progress, which is what the HUD renders. */
  currentBatch: { batchId: string | null; total: number; done: number };
}

export type Task = SwarmOp & {
  status: TaskStatus;
  locks: string[];
  /** Batch this op arrived in; `undefined` for hand-made tasks. */
  batchId?: string;
  cursorId?: string;
  startedAt?: number;
  endedAt?: number;
  error?: string;
};

export interface SchedulerEvent {
  type: 'assign' | 'done' | 'fail' | 'unsupported';
  taskId: string;
  kind: SwarmOp['kind'];
  selector: string;
  locks: string[];
  cursorId: string;
  at: number;
  error?: string;
}

export type TaskRunner = (task: Task, cursor: CursorAgent) => Promise<void>;

/** One cursor's score for one task, as the greedy pick saw it. */
export interface AssignmentCandidate {
  cursorId: string;
  score: number;
  distance: number;
}

/**
 * The record of one assignment. `candidates` is the whole score table the
 * greedy pick evaluated *at that instant* (every idle cursor, this task), so a
 * test can verify the pick without replaying the scoring after cursors moved.
 */
export interface AssignmentRecord {
  taskId: string;
  cursorId: string;
  kind: SwarmOp['kind'];
  selector: string;
  score: number;
  distance: number;
  viewportPriority: number;
  at: number;
  candidates: AssignmentCandidate[];
}

/** Called once per task when it reaches `done` or `failed`. */
export type SettleListener = (task: Task) => void;

/**
 * Optional batch bookkeeping for callers that want a per-batch callback
 * instead of (or in addition to) the constructor-level settle listener.
 */
export interface EnqueueBatchMeta {
  batchId?: string;
  /** Called once, when the last task of this batch settles (done or failed). */
  onBatchDone?: (batchId: string) => void;
}

/**
 * Assigns tasks to idle cursors, respecting dependencies and a node-level
 * lock. Two tasks that touch the same selector can never run concurrently.
 *
 * The cursor pool is mutable: the swarm manager adds agents while the backlog
 * grows and removes them when they retire. Assignment itself is scored, not
 * round-robin (reference swarm.js:2284-2300):
 *
 *   score = viewportPriority * 1e6 + distance * 0.4 - typeBonus
 *
 * with `viewportPriority` 0 for a target inside the visible band, 1 above it
 * and 2 below it; `distance` in world pixels from the cursor to the target
 * centre; `typeBonus` 120 when a text task meets an I-beam (or a structural
 * task meets an arrow). The global minimum over (runnable task × idle cursor)
 * wins, then the next minimum, until nothing runnable is left.
 */
export class Scheduler {
  readonly queue: Task[] = [];
  readonly locks = new Map<string, string>();
  readonly events: SchedulerEvent[] = [];
  /** Most recent assignments, newest last (debug / HUD / tests). */
  readonly lastAssignments: AssignmentRecord[] = [];
  private cursorPool: CursorAgent[];
  private readonly runner: TaskRunner;
  private readonly onSettled: SettleListener | null;
  /** Tasks still settling per batch, for the optional `onBatchDone` callback. */
  private readonly pendingByBatch = new Map<string, { remaining: number; onDone: (batchId: string) => void }>();
  /** Per-batch progress for the HUD (`total` counts enqueued, `done` settled). */
  private readonly batchStats = new Map<string, { total: number; done: number }>();
  /** Newest batch; a later batch takes over the HUD even if this one is busy. */
  private activeBatchId: string | null = null;
  /** Lifetime counters, exposed by `getState()` for tests and the HUD. */
  private enqueuedTotal = 0;
  private doneTotal = 0;
  private failedTotal = 0;
  private unsupportedTotal = 0;
  /** `Date.now()` of the last assignment, for the speed-scaled dispatch gap. */
  private lastAssignAt = -Infinity;
  private pumpTimer: ReturnType<typeof setTimeout> | null = null;
  private seq = 0;

  constructor(cursors: CursorAgent[], runner: TaskRunner, onSettled: SettleListener | null = null) {
    this.cursorPool = [...cursors];
    this.runner = runner;
    this.onSettled = onSettled;
    // `playback` is the single truth: the HUD's Space key and the pause button
    // flip it directly, so the scheduler re-pumps on any resume it did not
    // initiate itself.
    playback.subscribe(() => {
      if (!playback.paused) this.pump();
    });
  }

  /** True while the swarm is paused; `playback` is the single source of truth. */
  get paused(): boolean {
    return playback.paused;
  }

  /**
   * Pause / resume dispatch. Queued tasks stay queued (nothing is assigned),
   * running animations finish their current step and freeze at the gate in
   * `text-animator`; resuming re-pumps the queue immediately.
   */
  setPaused(paused: boolean): void {
    if (!playback.setPaused(paused)) return;
    if (paused) {
      if (this.pumpTimer !== null) {
        clearTimeout(this.pumpTimer);
        this.pumpTimer = null;
      }
      return;
    }
    this.pump();
  }

  /** Speed multiplier currently pacing dispatch (1 / 2 / 4). */
  speedFactor(): number {
    return playback.speedFactor();
  }

  /**
   * Debug view of the run controls + counters. `totalCount` counts every task
   * ever enqueued; `doneCount` counts the ones that settled as done.
   */
  getState(): SchedulerState {
    return {
      paused: this.paused,
      speed: this.speedFactor(),
      doneCount: this.doneTotal,
      failedCount: this.failedTotal,
      unsupportedCount: this.unsupportedTotal,
      totalCount: this.enqueuedTotal,
      runningCount: this.runningCount(),
      queuedCount: this.queuedCount(),
      currentBatch: this.currentBatch(),
    };
  }

  /** Progress of the newest batch (what the HUD's bar and label read). */
  currentBatch(): { batchId: string | null; total: number; done: number } {
    if (!this.activeBatchId) return { batchId: null, total: 0, done: 0 };
    const stats = this.batchStats.get(this.activeBatchId);
    return {
      batchId: this.activeBatchId,
      total: stats ? stats.total : 0,
      done: stats ? stats.done : 0,
    };
  }

  /** Cursors currently in the pool (a snapshot copy, safe to read). */
  cursors(): CursorAgent[] {
    return [...this.cursorPool];
  }


  /** A newly spawned agent joins the rotation and picks up queued work. */
  addCursor(cursor: CursorAgent): void {
    if (this.cursorPool.some((candidate) => candidate.id === cursor.id)) return;
    this.cursorPool.push(cursor);
    this.pump();
  }

  /** Only an idle cursor may leave the rotation. */
  removeCursor(id: string): boolean {
    const cursor = this.cursorPool.find((candidate) => candidate.id === id);
    if (!cursor) return false;
    if (cursor.busy) return false;
    this.cursorPool = this.cursorPool.filter((candidate) => candidate.id !== id);
    return true;
  }

  /** Replace the whole pool (tests / teardown). Busy cursors are kept. */
  setCursors(list: CursorAgent[]): void {
    const busy = this.cursorPool.filter((cursor) => cursor.busy);
    this.cursorPool = [...list.filter((cursor) => !busy.includes(cursor)), ...busy];
    this.pump();
  }

  /**
   * `batchId` travels with every task so the overlay can tell the service
   * "this whole batch is replayed" — which is what releases the Vite HMR gate.
   *
   * The second argument also accepts `{ batchId, onBatchDone }`; the callback
   * fires once when the last task of that batch settles, which is the
   * `client:batch-done` signal of the streaming protocol.
   */
  enqueue(ops: SwarmOp[], meta?: string | EnqueueBatchMeta): void {
    if (!ops.length) return;
    const batchId = typeof meta === 'string' ? meta : meta?.batchId;
    const onBatchDone = typeof meta === 'object' && meta ? meta.onBatchDone : undefined;
    const ids = new Set(this.queue.map((task) => task.id));
    for (const op of ops) {
      let id = op.id || `task-${++this.seq}`;
      while (ids.has(id)) id = `${op.id}-${++this.seq}`;
      ids.add(id);
      const task: Task = {
        ...op,
        id,
        batchId,
        status: 'queued',
        locks: lockKeys(op),
        deps: (op.deps || []).filter((dep) => dep !== id),
      };
      this.queue.push(task);
    }
    if (batchId && onBatchDone) {
      const entry = this.pendingByBatch.get(batchId);
      if (entry) entry.remaining += ops.length;
      else this.pendingByBatch.set(batchId, { remaining: ops.length, onDone: onBatchDone });
    }
    this.queue.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    this.enqueuedTotal += ops.length;
    if (batchId) {
      const stats = this.batchStats.get(batchId);
      if (stats) stats.total += ops.length;
      else this.batchStats.set(batchId, { total: ops.length, done: 0 });
      // The HUD follows the newest batch, so a fresh batch takes over the bar.
      this.activeBatchId = batchId;
      this.pruneBatchStats();
    }
    this.pump();
  }

  /** Keep the per-batch table bounded on a long-lived page. */
  private pruneBatchStats(): void {
    const LIMIT = 12;
    while (this.batchStats.size > LIMIT) {
      const oldest = this.batchStats.keys().next();
      if (oldest.done) break;
      this.batchStats.delete(oldest.value);
    }
  }

  snapshot() {
    return this.queue.map((task) => ({
      id: task.id,
      kind: task.kind,
      selector: targetOf(task),
      status: task.status,
      locks: task.locks,
      deps: task.deps || [],
      batchId: task.batchId,
      // Provenance: one local service can feed several pages at once, so a
      // caller must be able to tell its own tasks from a neighbour's.
      file: task.file,
      source: task.source,
      cursorId: task.cursorId,
      startedAt: task.startedAt,
      endedAt: task.endedAt,
      error: task.error,
    }));
  }

  /** Batches still waiting for their last task to settle. */
  pendingBatchCount(): number {
    return this.pendingByBatch.size;
  }

  runningCount(): number {
    return this.queue.filter((task) => task.status === 'running').length;
  }

  queuedCount(): number {
    return this.queue.filter((task) => task.status === 'queued').length;
  }

  /**
   * Greedy global assignment: score every (runnable task, idle cursor) pair,
   * assign the smallest score, then repeat. Locks and dependencies are re-read
   * on every pass, so a lock taken by one pick immediately removes the tasks
   * that collide with it.
   */
  private pump(): void {
    // Paused: nothing leaves the queue. A resume calls `pump()` again.
    if (playback.paused) return;
    const targets = new Map<string, ResolvedTarget>();
    for (;;) {
      const idle = this.cursorPool.filter((cursor) => !cursor.busy);
      if (!idle.length) return;

      let best: {
        task: Task;
        cursor: CursorAgent;
        score: number;
        distance: number;
        priority: number;
        candidates: AssignmentCandidate[];
      } | null = null;

      for (const task of this.queue) {
        if (task.status !== 'queued' || !this.isRunnable(task)) continue;
        const target = this.resolveTarget(task, targets);
        const candidates: AssignmentCandidate[] = [];
        let taskBest: { cursor: CursorAgent; score: number; distance: number } | null = null;
        for (const cursor of idle) {
          const distance = Math.hypot(cursor.x - target.x, cursor.y - target.y);
          const score = target.priority * 1e6 + distance * 0.4 - typeBonus(task, cursor);
          candidates.push({ cursorId: cursor.id, score, distance });
          if (!taskBest || score < taskBest.score) taskBest = { cursor, score, distance };
        }
        if (!taskBest) continue;
        if (!best || taskBest.score < best.score) {
          best = { task, ...taskBest, priority: target.priority, candidates };
        }
      }

      if (!best) return;
      // Speed-scaled dispatch spacing: a big pool does not start every task on
      // the same tick. 1× → 45ms, 2× → 22.5ms, 4× → 11.25ms between starts.
      const now = Date.now();
      const wait = this.lastAssignAt + DISPATCH_GAP_MS / this.speedFactor() - now;
      if (wait > 0) {
        this.schedulePump(wait);
        return;
      }
      this.lastAssignAt = now;
      this.assign(best.task, best.cursor, {
        score: best.score,
        distance: best.distance,
        priority: best.priority,
        candidates: best.candidates,
      });
    }
  }

  /** One pending pump timer at most; a later caller just lets it fire. */
  private schedulePump(delayMs: number): void {
    if (this.pumpTimer !== null) return;
    this.pumpTimer = setTimeout(() => {
      this.pumpTimer = null;
      this.pump();
    }, Math.max(1, Math.ceil(delayMs)));
  }

  /**
   * World-space centre of the task's target node. A missing node (or an
   * invalid selector) falls back to the viewport centre instead of throwing.
   */
  private resolveTarget(task: Task, cache: Map<string, ResolvedTarget>): ResolvedTarget {
    const cached = cache.get(task.id);
    if (cached) return cached;

    const vp = viewport.worldViewport();
    let x = vp.x + vp.width / 2;
    let y = vp.y + vp.height / 2;
    try {
      const el = document.querySelector(targetOf(task));
      if (el) {
        const rect = el.getBoundingClientRect();
        // `pointToWorld` keeps fixed / pinned sticky targets in client space,
        // so their priority does not slide under a scroll.
        const point = viewport.pointToWorld(rect.left + rect.width / 2, rect.top + rect.height / 2, el);
        x = point.x;
        y = point.y;
      }
    } catch {
      // Invalid selector: keep the viewport centre.
    }

    // 0 = inside the visible band, 1 = above it, 2 = below it.
    const top = vp.y - 40;
    const priority = y >= top && y <= vp.y + vp.height ? 0 : y < top ? 1 : 2;
    const target: ResolvedTarget = { x, y, priority };
    cache.set(task.id, target);
    return target;
  }

  private isRunnable(task: Task): boolean {
    for (const lock of task.locks) {
      if (this.locks.has(lock)) return false;
    }
    for (const dep of task.deps || []) {
      const other = this.queue.find((candidate) => candidate.id === dep);
      if (
        other &&
        other.status !== 'done' &&
        other.status !== 'failed' &&
        other.status !== 'unsupported'
      ) {
        return false;
      }
    }
    return true;
  }

  private assign(
    task: Task,
    cursor: CursorAgent,
    pick: {
      score: number;
      distance: number;
      priority: number;
      candidates: AssignmentCandidate[];
    },
  ): void {
    task.status = 'running';
    task.cursorId = cursor.id;
    task.startedAt = Date.now();
    for (const lock of task.locks) this.locks.set(lock, task.id);
    cursor.busy = true;
    cursor.taskId = task.id;
    // Label's second line (module 13): the action follows the *task kind*,
    // not the painted shape. Written once per assignment, cleared by `rest()`.
    cursor.setAction(actionOf(task.kind));
    this.events.push({
      type: 'assign',
      taskId: task.id,
      kind: task.kind,
      selector: targetOf(task),
      locks: task.locks,
      cursorId: cursor.id,
      at: task.startedAt,
    });
    this.lastAssignments.push({
      taskId: task.id,
      cursorId: cursor.id,
      kind: task.kind,
      selector: targetOf(task),
      score: pick.score,
      distance: pick.distance,
      viewportPriority: pick.priority,
      at: task.startedAt,
      candidates: pick.candidates,
    });
    if (this.lastAssignments.length > 400) this.lastAssignments.shift();

    void this.runner(task, cursor)
      .then(() => this.finish(task, 'done'))
      .catch((error: unknown) => {
        // One impossible target (an iframe / object / embed) must not fail the
        // batch: it settles as `unsupported` and the pump moves on.
        if (isUnsupportedTargetError(error)) {
          task.error = error.message;
          this.finish(task, 'unsupported');
          return;
        }
        task.error = error instanceof Error ? error.message : String(error);
        console.warn('[cursor-swarm] task failed', task.id, task.error);
        this.finish(task, 'failed');
      });
  }

  private finish(task: Task, status: 'done' | 'failed' | 'unsupported'): void {
    task.status = status;
    task.endedAt = Date.now();
    if (status === 'done') this.doneTotal += 1;
    else if (status === 'unsupported') this.unsupportedTotal += 1;
    else this.failedTotal += 1;
    if (task.batchId) {
      const stats = this.batchStats.get(task.batchId);
      if (stats) stats.done += 1;
    }
    for (const lock of task.locks) {
      if (this.locks.get(lock) === task.id) this.locks.delete(lock);
    }
    this.events.push({
      type: status === 'done' ? 'done' : status === 'unsupported' ? 'unsupported' : 'fail',
      taskId: task.id,
      kind: task.kind,
      selector: targetOf(task),
      locks: task.locks,
      cursorId: task.cursorId || '',
      at: task.endedAt,
      error: task.error,
    });
    const cursor = this.cursorPool.find((candidate) => candidate.id === task.cursorId);
    cursor?.rest();
    this.onSettled?.(task);
    this.creditBatch(task);
    this.pump();
  }

  /** Decrements the batch counter and fires `onBatchDone` on the last task. */
  private creditBatch(task: Task): void {
    if (!task.batchId) return;
    const entry = this.pendingByBatch.get(task.batchId);
    if (!entry) return;
    entry.remaining -= 1;
    if (entry.remaining > 0) return;
    this.pendingByBatch.delete(task.batchId);
    entry.onDone(task.batchId);
  }
}

interface ResolvedTarget {
  x: number;
  y: number;
  priority: number;
}

/** Reference: a type match is worth 120 score points. */
const TYPE_BONUS = 120;

/**
 * Typing looks more natural on the I-beam, structural work on an arrow. The
 * bonus only reorders near ties; the viewport term (1e6) still dominates.
 */
function typeBonus(task: Task, cursor: CursorAgent): number {
  if (task.kind === 'text') return cursor.kind === 'ibeam' ? TYPE_BONUS : 0;
  return cursor.kind === 'arrow' ? TYPE_BONUS : 0;
}

function lockKeys(op: SwarmOp): string[] {
  // A bridge target is its own serial domain: two cursors may work on the same
  // canvas as long as they drive different properties.
  if (op.kind === 'bridge') return [`bridge:${op.target}`];
  if (op.kind === 'create') return [`node:${op.selector}`, `parent:${op.parentSelector}`];
  if (op.kind === 'delete') return [`node:${op.selector}`, `parent:${op.parentSelector}`];
  if (op.kind === 'move') {
    const keys = [`node:${op.selector}`, `parent:${op.parentSelector}`];
    if (op.fromParentSelector) keys.push(`parent:${op.fromParentSelector}`);
    return keys;
  }
  if (op.kind === 'reorder') return [`parent:${op.parentSelector}`, ...op.items.map((sel) => `node:${sel}`)];
  return [`node:${op.selector}`];
}

/** A reorder op has no single node; log its parent as the target instead. */
function targetOf(op: SwarmOp): string {
  return op.kind === 'reorder' ? op.parentSelector : op.selector;
}

/**
 * Task kind → label action (module 13). One mapping for the whole engine, so
 * the second label line can never disagree with what the cursor is doing:
 * `text` types, `create` draws the target frame first, `delete` removes,
 * `move` / `reorder` move, and everything else is a style change.
 */
function actionOf(kind: SwarmOp['kind']): CursorAction {
  switch (kind) {
    case 'text':
      return 'typing';
    case 'create':
      return 'drawing';
    case 'delete':
      return 'deleting';
    case 'move':
    case 'reorder':
      return 'moving';
    case 'bridge':
      return 'driving';
    default:
      return 'styling';
  }
}
