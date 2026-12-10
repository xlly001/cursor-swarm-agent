/**
 * SFX — the optional sound track for the swarm (module 11).
 *
 * Reference swarm.js:3079-3470 (`Sound`): the audio graph is built lazily,
 * never on load, with `master (0.9) → compressor → out → destination` plus a
 * convolver send for a short room tail; every event is a plain-number call so
 * the same data can be logged and checked from a test. Unlike the reference,
 * sound is opt-in: the engine starts disabled, and the HUD's sound switch is
 * the user gesture that creates the `AudioContext`.
 *
 * Boundaries kept on purpose:
 * - no audio node, timer or `AudioContext` exists before the first enable;
 * - every call is fire-and-forget, so a missing context or a slow frame can
 *   never change the animation's timing or its final result;
 * - `key` is rate-limited to one voice per 16ms, and the log is capped at 200
 *   entries, so a long text cannot stack into a distorted wall of noise.
 */

export type SfxEvent = 'press' | 'key' | 'place' | 'snap' | 'grow' | 'finale' | 'hud';

/** One line of `window.__swarmSfxLog`, replayed / asserted by the e2e suite. */
export interface SfxLogEntry {
  /** `performance.now()` in seconds, like the reference log. */
  t: number;
  fn: SfxEvent;
  /** Stereo position in [-0.8, 0.8]; `null` for non-spatial events. */
  pan: number | null;
  args: unknown[];
}

declare global {
  interface Window {
    __swarmSfxLog?: SfxLogEntry[];
    /** Set exactly once, when the first gesture creates the AudioContext. */
    __swarmAudioCreated?: boolean;
    __swarmSfx?: unknown;
  }
}

/** Keep the replayable log bounded on a long-lived page. */
const LOG_LIMIT = 200;
/** At most one key voice per this many seconds (module 11 contract: 16ms). */
const KEY_MIN_GAP = 0.016;
/**
 * Default master trim (module 13). This *is* the slider value: 0.7 → 70%,
 * applied straight to the master gain so a drag is audible immediately.
 */
export const DEFAULT_VOLUME = 0.7;
/** localStorage key the HUD restores the slider from on the next load. */
export const VOLUME_STORAGE_KEY = 'cursor-swarm:volume';
/** Smooth on / off fade time constant (setTargetAtTime). */
const FADE_TC = 0.05;
/** Pan mapping from an x ratio: -0.7 .. +0.7 at the edges, like the reference. */
const PAN_WIDTH = 0.8;
const PAN_SCALE = 1.6;

/** One voice's panner strip: the input node plus a full unplug on voice end. */
interface VoiceBus {
  input: GainNode;
  dispose: () => void;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function rand(min: number, max: number): number {
  return min + Math.random() * (max - min);
}

/** The shared log array; created once, pushed only while sound is on. */
function ensureLog(): SfxLogEntry[] {
  const current = window.__swarmSfxLog;
  if (Array.isArray(current)) return current;
  const fresh: SfxLogEntry[] = [];
  window.__swarmSfxLog = fresh;
  return fresh;
}

class SoundEngine {
  private ctx: AudioContext | null = null;
  private out: GainNode | null = null;
  private master: GainNode | null = null;
  private wet: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private enabledFlag = false;
  /** Master trim 0..1 set by the HUD slider; persists across reloads. */
  private volumeValue = DEFAULT_VOLUME;
  /** Audio clock of the last sounding key, for the 16ms gate. */
  private lastKeyAt = -Infinity;
  private readonly log: SfxLogEntry[];

  constructor() {
    this.log = ensureLog();
    // Debug handle for the console / the e2e suite; carries no audio state.
    window.__swarmSfx = this;
  }

  get enabled(): boolean {
    return this.enabledFlag;
  }

  /** `null` until the first enable; also exposed through the window flag. */
  get context(): AudioContext | null {
    return this.ctx;
  }

  /** Master volume in 0..1 (the slider's source of truth). */
  get volume(): number {
    return this.volumeValue;
  }

  /**
   * Set the master trim. Applied immediately when the graph exists (that is
   * what makes dragging the slider audible), remembered otherwise so the first
   * enable already starts at the chosen level.
   */
  setVolume(value: number): number {
    const next = Number.isFinite(value) ? clamp(value, 0, 1) : DEFAULT_VOLUME;
    if (next === this.volumeValue) return this.volumeValue;
    this.volumeValue = next;
    if (this.master) this.master.gain.value = next;
    this.logEvent('hud', null, [{ volume: Math.round(next * 100) }]);
    return this.volumeValue;
  }

  /**
   * Flip the switch. Turning on is the user gesture that may create the
   * context; turning off only fades the output, it never tears the graph down
   * (re-enabling stays instant and keeps the same voices).
   */
  setEnabled(on: boolean): boolean {
    if (on === this.enabledFlag) {
      if (on) this.resume();
      return false;
    }
    this.enabledFlag = on;
    if (on) {
      if (!this.ensureContext()) {
        this.enabledFlag = false;
        return false;
      }
      this.resume();
      this.fade(1);
    } else {
      this.fade(0);
    }
    this.logEvent('hud', null, [{ sound: on }]);
    return true;
  }

  /** Test helper: drop the replayable log without touching the audio state. */
  clearLog(): void {
    this.log.length = 0;
  }

  snapshot(): { enabled: boolean; audioCreated: boolean; log: number; volume: number; masterGain: number } {
    return {
      enabled: this.enabledFlag,
      audioCreated: Boolean(this.ctx),
      log: this.log.length,
      volume: this.volumeValue,
      // Before the first enable there is no node: the pending value is reported.
      masterGain: this.master ? this.master.gain.value : this.volumeValue,
    };
  }

  /* --------------------------------------------------------------- voices */

  /** A mouse press / landing: low sine click, 180-260Hz, 8-18ms. */
  press(xRatio: number): void {
    const pan = this.panOf(xRatio);
    this.logEvent('press', pan, [xRatio]);
    if (!this.ready()) return;

    const ctx = this.ctx as AudioContext;
    const t = ctx.currentTime + 0.001;
    const bus = this.bus(pan, 0.05);
    if (!bus) return;

    const freq = rand(180, 260);
    const len = rand(0.008, 0.018);
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freq, t);
    // The quick downward glide is what reads as "click" instead of "beep".
    osc.frequency.exponentialRampToValueAtTime(freq * 0.7, t + len);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.linearRampToValueAtTime(0.3, t + 0.0015);
    gain.gain.exponentialRampToValueAtTime(0.0004, t + len);
    osc.connect(gain);
    gain.connect(bus.input);
    osc.start(t);
    osc.stop(t + len + 0.02);
    osc.onended = () => {
      gain.disconnect();
      bus.dispose();
    };
  }

  /** One typed character: band-passed noise 2-5kHz, 6-14ms, quiet. */
  key(xRatio: number, space = false): void {
    const pan = this.panOf(xRatio);
    this.logEvent('key', pan, [xRatio, space]);
    if (!this.ready()) return;

    const ctx = this.ctx as AudioContext;
    const t = ctx.currentTime;
    // One voice per 16ms: a 60-char burst can never pile up into distortion.
    if (t - this.lastKeyAt < KEY_MIN_GAP) return;
    this.lastKeyAt = t;

    const when = t + 0.001;
    const bus = this.bus(pan, 0.03);
    if (!bus || !this.noise) return;

    const len = space ? rand(0.01, 0.014) : rand(0.006, 0.014);
    const vel = space ? rand(0.012, 0.03) : rand(0.03, 0.08);
    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    const band = ctx.createBiquadFilter();
    band.type = 'bandpass';
    band.frequency.value = rand(2000, 5000);
    band.Q.value = 2.2;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, when);
    gain.gain.linearRampToValueAtTime(vel, when + 0.0012);
    gain.gain.exponentialRampToValueAtTime(0.0003, when + len);
    src.connect(band);
    band.connect(gain);
    gain.connect(bus.input);
    src.start(when, Math.random() * 0.4);
    src.stop(when + len + 0.02);
    src.onended = () => {
      gain.disconnect();
      bus.dispose();
    };
  }

  /** A finished element: two mid tones 400-700Hz, 30-60ms. */
  place(xRatio: number): void {
    const pan = this.panOf(xRatio);
    this.logEvent('place', pan, [xRatio]);
    if (!this.ready()) return;
    this.dual(pan, rand(400, 700), rand(0.03, 0.06), 0.16);
  }

  /** A guide / frame snapping into place: short 1.6-2.2kHz ping, 20ms. */
  snap(xRatio: number): void {
    const pan = this.panOf(xRatio);
    this.logEvent('snap', pan, [xRatio]);
    if (!this.ready()) return;

    const ctx = this.ctx as AudioContext;
    const t = ctx.currentTime + 0.001;
    const bus = this.bus(pan, 0.1);
    if (!bus) return;

    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(rand(1600, 2200), t);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.linearRampToValueAtTime(0.22, t + 0.001);
    gain.gain.exponentialRampToValueAtTime(0.0004, t + 0.02);
    osc.connect(gain);
    gain.connect(bus.input);
    osc.start(t);
    osc.stop(t + 0.03);
    osc.onended = () => {
      gain.disconnect();
      bus.dispose();
    };
  }

  /** A heading ladder step: pitch climbs 220Hz → 880Hz across eight steps. */
  grow(step: number, xRatio: number): void {
    const pan = this.panOf(xRatio);
    this.logEvent('grow', pan, [step, xRatio]);
    if (!this.ready()) return;

    const ctx = this.ctx as AudioContext;
    const index = Math.max(0, step);
    const freq = Math.min(880, 220 * Math.pow(2, (index / 8) * 2));
    const t = ctx.currentTime + 0.001;
    const bus = this.bus(pan, 0.08);
    if (!bus) return;

    const osc = ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(freq, t);
    // A hair of upward glide keeps the ladder legible at small steps.
    osc.frequency.linearRampToValueAtTime(freq * 1.06, t + 0.05);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.linearRampToValueAtTime(0.13, t + 0.004);
    gain.gain.exponentialRampToValueAtTime(0.0004, t + 0.06);
    osc.connect(gain);
    gain.connect(bus.input);
    osc.start(t);
    osc.stop(t + 0.08);
    osc.onended = () => {
      gain.disconnect();
      bus.dispose();
    };
  }

  /** Batch settled: three ascending notes ringing for ~600ms, then silence. */
  finale(): void {
    this.logEvent('finale', null, []);
    if (!this.ready()) return;

    const ctx = this.ctx as AudioContext;
    const t = ctx.currentTime + 0.01;
    const notes: Array<[number, number]> = [
      [440, -0.35],
      [554.37, 0],
      [659.25, 0.35],
    ];
    notes.forEach(([freq, pan], index) => {
      const bus = this.bus(pan, 0.25);
      if (!bus) return;
      const when = t + index * 0.08;
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = freq;
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.0001, when);
      gain.gain.linearRampToValueAtTime(0.1 - index * 0.015, when + 0.06);
      gain.gain.exponentialRampToValueAtTime(0.0003, when + 0.6);
      osc.connect(gain);
      gain.connect(bus.input);
      osc.start(when);
      osc.stop(when + 0.62);
      osc.onended = () => {
        gain.disconnect();
        bus.dispose();
      };
    });
  }

  /* ---------------------------------------------------------------- graph */

  private ensureContext(): boolean {
    if (this.ctx) return true;
    const ctor =
      window.AudioContext ??
      (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!ctor) return false;

    let ctx: AudioContext;
    try {
      ctx = new ctor({ latencyHint: 'interactive' });
    } catch {
      return false;
    }

    const out = ctx.createGain();
    // Starts silent: `enabled` is false until the HUD toggle asks for sound.
    out.gain.value = 0;

    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -18;
    comp.knee.value = 14;
    comp.ratio.value = 5;
    comp.attack.value = 0.003;
    comp.release.value = 0.3;

    const master = ctx.createGain();
    master.gain.value = this.volumeValue;
    master.connect(comp);
    comp.connect(out);
    out.connect(ctx.destination);

    // Short room: 0.45s decaying stereo noise, mixed low so ticks stay dry.
    const verb = ctx.createConvolver();
    verb.buffer = this.impulse(ctx, 0.45);
    const wet = ctx.createGain();
    wet.gain.value = 0.14;
    verb.connect(wet);
    wet.connect(master);

    this.noise = this.noiseBuffer(ctx, 0.6);
    this.ctx = ctx;
    this.out = out;
    this.master = master;
    this.wet = wet;
    window.__swarmAudioCreated = true;
    return true;
  }

  private impulse(ctx: AudioContext, seconds: number): AudioBuffer {
    const sr = ctx.sampleRate;
    const length = Math.max(1, Math.floor(sr * seconds));
    const buffer = ctx.createBuffer(2, length, sr);
    for (let channel = 0; channel < 2; channel++) {
      const data = buffer.getChannelData(channel);
      let lp = 0;
      for (let i = 0; i < length; i++) {
        const k = i / length;
        const a = 0.55 - 0.4 * k;
        lp += a * (Math.random() * 2 - 1 - lp);
        data[i] = lp * Math.pow(1 - k, 2.4);
      }
    }
    return buffer;
  }

  private noiseBuffer(ctx: AudioContext, seconds: number): AudioBuffer {
    const sr = ctx.sampleRate;
    const length = Math.max(1, Math.floor(sr * seconds));
    const buffer = ctx.createBuffer(1, length, sr);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i++) data[i] = Math.random() * 2 - 1;
    return buffer;
  }

  private fade(target: number): void {
    if (!this.ctx || !this.out) return;
    const t = this.ctx.currentTime;
    this.out.gain.cancelScheduledValues(t);
    this.out.gain.setTargetAtTime(target, t, FADE_TC);
  }

  private resume(): void {
    if (this.ctx && this.ctx.state === 'suspended') void this.ctx.resume().catch(() => undefined);
  }

  private ready(): boolean {
    return Boolean(this.ctx && this.enabledFlag && this.ctx.state === 'running');
  }

  /** `xRatio` (screen x / viewport width) → stereo pan in [-0.8, 0.8]. */
  private panOf(xRatio: number): number {
    const ratio = Number.isFinite(xRatio) ? clamp(xRatio, 0, 1) : 0.5;
    return clamp(ratio * PAN_SCALE - PAN_WIDTH, -PAN_WIDTH, PAN_WIDTH);
  }

  /** Panner bus: one per voice, feeding master plus a small reverb send. */
  private bus(pan: number, send: number): VoiceBus | null {
    if (!this.ctx || !this.master) return null;
    const gain = this.ctx.createGain();
    const panner = this.ctx.createStereoPanner();
    panner.pan.value = clamp(pan, -1, 1);
    gain.connect(panner);
    panner.connect(this.master);
    let sendGain: GainNode | null = null;
    if (send > 0 && this.wet) {
      sendGain = this.ctx.createGain();
      sendGain.gain.value = send;
      panner.connect(sendGain);
      sendGain.connect(this.wet);
    }
    let disposed = false;
    // Every voice owns its bus; once the voice ends the panner and send are
    // unplugged, otherwise a long session would keep thousands of nodes alive.
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      gain.disconnect();
      panner.disconnect();
      sendGain?.disconnect();
    };
    return { input: gain, dispose };
  }

  /** Two tones a fifth apart: the `place` cue (reference "rect / image" song). */
  private dual(pan: number, base: number, length: number, level: number): void {
    const ctx = this.ctx as AudioContext;
    const bus = this.bus(pan, 0.2);
    if (!bus) return;
    const t0 = ctx.currentTime + 0.002;
    let live = 2;
    const done = () => {
      live -= 1;
      if (live === 0) bus.dispose();
    };
    for (const [offset, ratio] of [
      [0, 1],
      [0.012, 1.5],
    ] as Array<[number, number]>) {
      const t = t0 + offset;
      const osc = ctx.createOscillator();
      osc.type = 'triangle';
      osc.frequency.value = base * ratio;
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.linearRampToValueAtTime(level * ratio, t + 0.004);
      gain.gain.exponentialRampToValueAtTime(0.0004, t + length);
      osc.connect(gain);
      gain.connect(bus.input);
      osc.start(t);
      osc.stop(t + length + 0.02);
      osc.onended = () => {
        gain.disconnect();
        done();
      };
    }
  }

  /** Append one line to the replay log; disabled sound records nothing. */
  private logEvent(fn: SfxEvent, pan: number | null, args: unknown[]): void {
    if (!this.enabledFlag) return;
    if (this.log.length >= LOG_LIMIT) this.log.splice(0, this.log.length - LOG_LIMIT + 1);
    this.log.push({ t: performance.now() / 1000, fn, pan, args });
  }
}

/** The single engine the overlay, HUD and animators share. */
export const sfx = new SoundEngine();

export type { SoundEngine };
