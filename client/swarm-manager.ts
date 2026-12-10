/**
 * SwarmManager — the mutable pool of CursorAgents.
 *
 * Ported from the reference rebuild (swarm.js:22-38, 2157-2172, 2367-2407):
 *
 * - a pool that starts at MIN (8) and grows to MAX (48) with the backlog and
 *   the scroll speed, never as a fixed cast;
 * - `want = clamp(MIN + floor(|velocity| / 40) + floor(backlog / 2), MIN, MAX)`
 *   recomputed every update, spawns from the left / right edge of the *current*
 *   visible world rectangle, one agent per 35 ms at most;
 * - idle agents retire 2.5 s after their last task, but only while the pool
 *   still holds more than MIN agents (`leaving` agents no longer count as
 *   active). Busy and flying agents are never retired.
 *
 * The manager owns pooling only. Physics, painting and projection stay in
 * `CursorAgent`; task assignment stays in `Scheduler`.
 */

import { CursorAgent } from './cursor.ts';
import { viewport } from './viewport.ts';

export const SWARM_MIN_AGENTS = 8;
export const SWARM_MAX_AGENTS = 48;
/** Minimum gap between two spawns, in ms (reference 0.035 s). */
export const SWARM_SPAWN_COOLDOWN_MS = 35;
/** Seconds an idle agent must stay idle before it may leave (reference 2.5 s). */
export const SWARM_IDLE_RETIRE_SECONDS = 2.5;

/** Name pool (swarm.js:22-27), cycled by agent index. */
export const SWARM_NAMES = [
  'Ada', 'Linus', 'Grace', 'Alan', 'Margaret', 'Ken', 'Barbara', 'Dennis',
  'Radia', 'Guido', 'Frances', 'Bjarne', 'Hedy', 'Tim', 'Katherine', 'Edsger',
  'Joan', 'Donald', 'Sophie', 'Niklaus', 'Anita', 'Brian', 'Mary', 'Rob',
  'Ida', 'Yukihiro', 'Shafi', 'Leslie', 'Jean', 'Vint', 'Lynn', 'Bram',
] as const;

/** Colour pool (swarm.js:28-31), cycled by agent index. */
export const SWARM_COLORS = [
  '#F24E1E', '#A259FF', '#1ABCFE', '#0ACF83', '#FF7262', '#FFC700',
  '#9747FF', '#E8467C', '#14AE5C', '#0D99FF', '#FF8A00', '#00B5CE',
] as const;

/** One frame's worth of pool inputs, reported by the overlay. */
export interface SwarmUpdateInput {
  /** Queued (not yet running) tasks; drives pool growth. */
  backlog: number;
  /** Vertical scroll speed in px/s; drives pool growth while scrolling. */
  scrollVelocity: number;
  /** `performance.now()` of this frame. */
  now: number;
  /**
   * Real-time code volume (lines of the scene graph / source being edited).
   * Optional and 0 by default, so existing tests and pages are unchanged.
   * Every 6 lines adds one agent, capped by MAX.
   */
  codeVolume?: number;
}

/** Debug / HUD view of the pool. */
export interface SwarmSnapshot {
  /** Agents in the pool that are not leaving (busy + idle). */
  active: number;
  /** Agents ever created, including the initial MIN. */
  spawned: number;
  /** Agents that finished leaving and left the pool. */
  retired: number;
  /** Agents currently flying out; still in the pool but not active. */
  leaving: number;
  /** Backlog reported by the last update. */
  backlog: number;
  min: number;
  max: number;
  /** Target size the last update asked for. */
  want: number;
  /** Real-time code volume used by the last update (0 when not provided). */
  codeVolume: number;
}

interface AgentMeta {
  /** Initial MIN agents never retire, so the pool can never starve. */
  home: boolean;
  leaving: boolean;
  /** Seconds spent idle since the last task / flight. */
  idleFor: number;
  /** `performance.now()` at which the leaving agent is dropped. */
  removeAt: number;
}

const LEAVE_FLIGHT_MS = 620;
const LEAVE_REMOVE_MS = 700;

export class SwarmManager {
  /** Live pool. Order is stable except for spawns / removals. */
  readonly cursors: CursorAgent[] = [];
  readonly min: number;
  readonly max: number;

  /** Fired when a new agent joins the pool (scheduler.addCursor). */
  onSpawn: ((cursor: CursorAgent) => void) | null = null;
  /** Fired when an agent starts leaving (scheduler.removeCursor). */
  onRetire: ((cursor: CursorAgent) => void) | null = null;

  private readonly layer: HTMLElement;
  private readonly meta = new Map<string, AgentMeta>();
  private spawned = 0;
  private retired = 0;
  private idSeq = 0;
  private lastSpawnAt = -Infinity;
  private lastNow = 0;
  private lastBacklog = 0;
  private lastCodeVolume = 0;
  private want = SWARM_MIN_AGENTS;
  /** Optional hard cap on the pool, set by the host page (`?agents=`). 0 = off. */
  private cap = 0;

  /** Pin the pool size; 0 clears the cap and gives growth back to the backlog. */
  setAgentCap(value: number): void {
    this.cap = Number.isFinite(value) && value > 0 ? Math.min(SWARM_MAX_AGENTS, Math.floor(value)) : 0;
  }

  constructor(layer: HTMLElement, initial = SWARM_MIN_AGENTS) {
    this.layer = layer;
    this.min = SWARM_MIN_AGENTS;
    this.max = SWARM_MAX_AGENTS;

    const count = Math.max(0, Math.floor(initial));
    const area = viewport.worldViewport();
    for (let i = 0; i < count; i++) {
      // Evenly spread across the visible world rectangle, so the flock reads
      // as "already here" instead of piling up in one corner.
      const x = area.x + area.width * (0.18 + (i / Math.max(1, count - 1)) * 0.64);
      const y = area.y + area.height * (0.22 + Math.random() * 0.3);
      const cursor = this.create(x, y);
      const meta = this.meta.get(cursor.id);
      if (meta) meta.home = true;
    }
  }

  /**
   * Advance the pool one frame: drop agents whose leave flight finished,
   * accumulate idle time, retire idle agents above MIN, then grow towards
   * `want` (one spawn per cooldown window).
   */
  update({ backlog, scrollVelocity, now, codeVolume = 0 }: SwarmUpdateInput): void {
    const dt = this.lastNow ? Math.min(0.05, Math.max(0, (now - this.lastNow) / 1000)) : 0;
    this.lastNow = now;
    this.lastBacklog = Math.max(0, Math.floor(Number.isFinite(backlog) ? backlog : 0));
    this.lastCodeVolume = Math.max(0, Math.floor(Number.isFinite(codeVolume) ? codeVolume : 0));

    // 1. Remove agents whose leave flight already finished.
    this.retiredDue(now);

    // 2. Idle accounting. A cursor that is busy or flying is not idle.
    for (const cursor of this.cursors) {
      const meta = this.meta.get(cursor.id);
      if (!meta || meta.leaving) continue;
      if (cursor.busy || cursor.mode !== 'idle') {
        meta.idleFor = 0;
        continue;
      }
      meta.idleFor += dt;
    }

    // 3. Retiring: only idle agents, only above MIN, never the initial cast —
    // unless the page pinned a pool smaller than that cast (`?agents=4`), in
    // which case the extra originals have to leave or they sit there idle.
    const overCap = this.cap > 0 && this.activeCount() > this.cap;
    // MIN is the floor only while no page pinned a smaller pool: `?agents=4`
    // has to be able to shrink the crowd below the default cast of eight.
    const floorCount = this.cap > 0 ? Math.min(this.min, Math.max(1, Math.floor(this.cap))) : this.min;
    for (const cursor of this.cursors) {
      if (this.activeCount() <= floorCount) break;
      const meta = this.meta.get(cursor.id);
      if (!meta || meta.leaving) continue;
      if (meta.home && !overCap) continue;
      if (meta.idleFor <= SWARM_IDLE_RETIRE_SECONDS && !overCap) continue;
      this.leave(cursor, meta, now);
    }

    // 4. Growth: `want` follows the backlog, the scroll speed and — when a page
    // provides it — the real-time code volume (every 6 lines = one agent).
    const speed = Math.abs(Number.isFinite(scrollVelocity) ? scrollVelocity : 0);
    const codeBoost = Math.floor(this.lastCodeVolume / 6);
    this.want = clamp(
      SWARM_MIN_AGENTS + Math.floor(speed / 40) + Math.floor(this.lastBacklog / 2) + codeBoost,
      SWARM_MIN_AGENTS,
      SWARM_MAX_AGENTS,
    );
    // A host can pin the crowd (playground `?agents=12`): the page is a fixed
    // surface, so a pool larger than its parallel targets leaves cursors with
    // nothing to do — they can only drift. Pinning keeps every agent working.
    if (Number.isFinite(this.cap) && this.cap > 0) {
      this.want = Math.min(this.want, Math.max(1, Math.floor(this.cap)));
    }

    if (this.activeCount() < this.want && now - this.lastSpawnAt >= SWARM_SPAWN_COOLDOWN_MS) {
      const cursor = this.spawn();
      this.lastSpawnAt = now;
      this.onSpawn?.(cursor);
    }
  }

  /** Agents in the pool that are not leaving. */
  activeCount(): number {
    let active = 0;
    for (const cursor of this.cursors) {
      if (!this.meta.get(cursor.id)?.leaving) active += 1;
    }
    return active;
  }

  /**
   * Drop every leaving agent whose flight is over. Returns true when the pool
   * changed, so the caller can tell the scheduler to re-pump if it wants to.
   */
  retiredDue(now: number): boolean {
    let changed = false;
    for (const cursor of [...this.cursors]) {
      const meta = this.meta.get(cursor.id);
      if (!meta || !meta.leaving || now < meta.removeAt) continue;
      cursor.el.remove();
      const index = this.cursors.indexOf(cursor);
      if (index >= 0) this.cursors.splice(index, 1);
      this.meta.delete(cursor.id);
      this.retired += 1;
      changed = true;
    }
    return changed;
  }

  /** Spawn one agent at the left or right edge of the visible world rect. */
  spawn(): CursorAgent {
    const area = viewport.worldViewport();
    const left = Math.random() < 0.5;
    const x = left ? area.x - 40 : area.x + area.width + 40;
    const y = area.y + (0.2 + Math.random() * 0.6) * Math.max(1, area.height);
    const cursor = this.create(x, y);
    return cursor;
  }

  snapshot(): SwarmSnapshot {
    let leaving = 0;
    for (const cursor of this.cursors) {
      if (this.meta.get(cursor.id)?.leaving) leaving += 1;
    }
    return {
      active: this.cursors.length - leaving,
      spawned: this.spawned,
      retired: this.retired,
      leaving,
      backlog: this.lastBacklog,
      min: this.min,
      max: this.max,
      want: this.want,
      codeVolume: this.lastCodeVolume,
    };
  }

  /* ------------------------------------------------------------------ */

  private create(worldX: number, worldY: number): CursorAgent {
    // The constructor index is the stable sequence: it drives both the
    // `cursor-<n>` id and the name / colour cycle, so a respawn never reuses
    // an id or a label.
    const seq = this.idSeq++;
    const name = SWARM_NAMES[seq % SWARM_NAMES.length];
    const color = SWARM_COLORS[seq % SWARM_COLORS.length];
    // Both pane kinds exist from the start; the scheduler's type preference
    // (text → ibeam, structure → arrow) needs them to be able to matter.
    const kind = seq % 2 === 0 ? 'arrow' : 'ibeam';
    const cursor = new CursorAgent(seq, name, color, kind, this.layer, viewport.worldViewport());
    cursor.x = worldX;
    cursor.y = worldY;
    cursor.vx = 0;
    cursor.vy = 0;
    this.cursors.push(cursor);
    this.meta.set(cursor.id, { home: false, leaving: false, idleFor: 0, removeAt: 0 });
    this.spawned += 1;
    return cursor;
  }

  private leave(cursor: CursorAgent, meta: AgentMeta, now: number): void {
    meta.leaving = true;
    meta.removeAt = now + LEAVE_REMOVE_MS;
    const area = viewport.worldViewport();
    const left = cursor.x < area.x + area.width / 2;
    const x = left ? area.x - 160 : area.x + area.width + 160;
    const y = area.y - 80 + Math.random() * (area.height + 160);
    // The pool decides; the cursor only knows how to fly out of the page.
    void cursor.flyToWorld(x, y, LEAVE_FLIGHT_MS).catch(() => undefined);
    this.onRetire?.(cursor);
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
