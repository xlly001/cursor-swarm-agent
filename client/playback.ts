/**
 * Playback — the runtime control state shared by the HUD, the scheduler and
 * the animators.
 *
 * One owner, no second flag: the HUD only renders this state, `Scheduler`
 * reads `paused` / `speed` to gate dispatch, and `text-animator` reads `speed`
 * for the per-character delay plus `gate()` for the freeze point. Keeping it
 * in a dependency-free module avoids `scheduler -> hud` (UI) imports, which
 * would make the engine depend on the toolbar that visualises it.
 *
 * Speed changes the *pace* only (dispatch spacing, keystroke delay); it never
 * changes what a task finally writes.
 */

export type PlaybackSpeed = 1 | 2 | 4;

/** Cycle order for the speed button: 1× → 2× → 4× → 1×. */
export const PLAYBACK_SPEEDS: readonly PlaybackSpeed[] = [1, 2, 4];

/** Document event the sound switch broadcasts (audio module is not wired yet). */
export const SOUND_TOGGLE_EVENT = 'cursor-swarm:sound-toggle';

type Listener = () => void;

class Playback {
  private currentSpeed: PlaybackSpeed = 1;
  private pausedFlag = false;
  /** Default muted: the audio module is opt-in and does not exist yet. */
  private soundFlag = false;
  private readonly listeners = new Set<Listener>();
  private readonly waiters: Array<() => void> = [];

  get speed(): PlaybackSpeed {
    return this.currentSpeed;
  }

  get paused(): boolean {
    return this.pausedFlag;
  }

  get sound(): boolean {
    return this.soundFlag;
  }

  /** Multiplier applied to intervals (1× = 1, 4× = 4). */
  speedFactor(): number {
    return this.currentSpeed;
  }

  setSpeed(speed: PlaybackSpeed): boolean {
    if (!PLAYBACK_SPEEDS.includes(speed) || speed === this.currentSpeed) return false;
    this.currentSpeed = speed;
    this.emit();
    return true;
  }

  /** 1× → 2× → 4× → 1×, returns the speed that is now active. */
  cycleSpeed(): PlaybackSpeed {
    const index = PLAYBACK_SPEEDS.indexOf(this.currentSpeed);
    this.currentSpeed = PLAYBACK_SPEEDS[(index + 1) % PLAYBACK_SPEEDS.length];
    this.emit();
    return this.currentSpeed;
  }

  setPaused(paused: boolean): boolean {
    if (paused === this.pausedFlag) return false;
    this.pausedFlag = paused;
    if (!paused) this.release();
    this.emit();
    return true;
  }

  togglePaused(): boolean {
    this.setPaused(!this.pausedFlag);
    return this.pausedFlag;
  }

  /**
   * Sound is state-only for now: flipping it dispatches a document event so
   * the (future) audio module can attach without the HUD owning any sound.
   */
  setSound(on: boolean): boolean {
    if (on === this.soundFlag) return false;
    this.soundFlag = on;
    document.dispatchEvent(new CustomEvent(SOUND_TOGGLE_EVENT, { detail: { sound: on } }));
    this.emit();
    return true;
  }

  toggleSound(): boolean {
    this.setSound(!this.soundFlag);
    return this.soundFlag;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Freeze point for an animation loop: resolves immediately while running,
   * otherwise parks the caller until resume. Callers put this at a boundary
   * (between two characters, between two frames) so the current step always
   * finishes before the freeze.
   */
  gate(): Promise<void> {
    if (!this.pausedFlag) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.waiters.push(resolve);
    });
  }

  /** Stretch / compress one interval by the current speed. */
  scaled(ms: number): number {
    return ms / this.currentSpeed;
  }

  private release(): void {
    const pending = this.waiters.splice(0, this.waiters.length);
    for (const resolve of pending) resolve();
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}

export const playback = new Playback();
