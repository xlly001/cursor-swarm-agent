/**
 * HUD — the bottom status bar and run controls (module 09).
 *
 * Reference swarm.js: HUD CSS 1525-1548, DOM 1649-1661, status/progress 3740-
 * 3776. This project rebuilds a page continuously instead of "rebuilding it
 * once", so the reference's completion state ("Rebuilt by N agents in Xs")
 * becomes the idle state ("N agents ready") and the tour / live / replay
 * buttons are not needed; the run controls (paused / speed / sound / hide)
 * are new for that persistent-editing use case.
 *
 * The HUD owns no engine state: `playback` holds paused / speed / sound, and
 * the overlay pushes counts in every frame through `update()`. Reads are
 * diffed, so a 60fps pump does not rewrite the DOM unless something changed.
 */

import { playback, SOUND_TOGGLE_EVENT, type PlaybackSpeed } from './playback.ts';
import { swarmLang, t } from './i18n.ts';
import { DEFAULT_VOLUME, sfx, VOLUME_STORAGE_KEY } from './sfx.ts';

/** One busy cursor, as the overlay hands it over (newest last is our job). */
export interface HudBusyCursor {
  id: string;
  name: string;
  color: string;
}

/** Everything the HUD renders, computed by the overlay once per frame. */
export interface HudInput {
  /** WebSocket connected; offline shows the retry note instead of "ready". */
  connected: boolean;
  /** Active (busy + idle, not leaving) agents — the `N` in every label. */
  agents: number;
  /** Tasks settled in the current batch. */
  done: number;
  /** Tasks in the current batch. */
  total: number;
  /** Cursors whose `busy` flag is set right now. */
  busy: HudBusyCursor[];
  /** Tasks currently running / queued, used to decide "working" vs "ready". */
  running: number;
  queued: number;
}

export interface HudSnapshot {
  visible: boolean;
  hidden: boolean;
  paused: boolean;
  speed: PlaybackSpeed;
  sound: boolean;
  agents: number;
  done: number;
  total: number;
  /** Newest 5 busy cursors, in recency order (oldest first). */
  dots: Array<{ name: string; initial: string; color: string }>;
  /** Master volume 0..100 (module 13 slider). */
  volume: number;
  /** True while sound is off: the slider is disabled then. */
  volumeDisabled: boolean;
  /** Every user-visible button label, so a test can verify i18n coverage. */
  buttons: {
    pause: string;
    speed: string;
    sound: string;
    hide: string;
    show: string;
  };
  /** Slider aria label, also mirrored from i18n. */
  volumeLabel: string;
  shortcuts: { pause: string; hide: string };
}

export interface Hud {
  update(input: HudInput): void;
  snapshot(): HudSnapshot;
  destroy(): void;
}

const HUD_DOTS_MAX = 5;

/** Speed button label is a number plus `×`, never a word. */
function speedLabel(speed: PlaybackSpeed): string {
  return `${speed}×`;
}

let stylesInjected = false;
/** The single mounted view, so module helpers can repaint labels. */
let activeHud: HudView | null = null;

export function mountHud(): Hud {
  injectStyles();
  return new HudView();
}

class HudView implements Hud {
  private readonly root: HTMLDivElement;
  private readonly unhide: HTMLButtonElement;
  private readonly dotsBox: HTMLDivElement;
  private readonly status: HTMLDivElement;
  private readonly barFill: HTMLElement;
  private readonly buttons: Record<'pause' | 'speed' | 'sound' | 'hide', HTMLButtonElement>;
  /** 56px master-volume slider next to the sound button (module 13). */
  private readonly volume: HTMLInputElement;

  private readonly busyOrder: string[] = [];
  private input: HudInput = {
    connected: false,
    agents: 0,
    done: 0,
    total: 0,
    busy: [],
    running: 0,
    queued: 0,
  };
  private hidden = false;
  private statusKey = '';
  private dotsKey = '';
  private barPct = -1;
  private labelKey = '';
  private readonly onKeyDown: (event: KeyboardEvent) => void;
  /** Document listener for the sound switch; the HUD owns no audio itself. */
  private readonly onSoundToggle: (event: Event) => void;
  private readonly unsubscribe: () => void;

  constructor() {
    this.root = document.createElement('div');
    this.root.className = 'cs-hud is-on';
    this.root.setAttribute('role', 'toolbar');
    this.root.setAttribute('aria-label', t('hud.aria'));

    this.dotsBox = document.createElement('div');
    this.dotsBox.className = 'cs-hud-dots';
    this.dotsBox.setAttribute('aria-hidden', 'true');

    this.status = document.createElement('div');
    this.status.className = 'cs-hud-status';
    this.status.setAttribute('role', 'status');
    this.status.setAttribute('aria-live', 'polite');

    const bar = document.createElement('div');
    bar.className = 'cs-hud-bar';
    this.barFill = document.createElement('i');
    this.barFill.className = 'cs-hud-bar-fill';
    bar.appendChild(this.barFill);

    this.buttons = {
      pause: createButton('pause'),
      speed: createButton('speed'),
      sound: createButton('sound'),
      hide: createButton('hide'),
    };

    this.volume = document.createElement('input');
    this.volume.type = 'range';
    this.volume.className = 'cs-hud-volume';
    this.volume.min = '0';
    this.volume.max = '100';
    this.volume.step = '1';
    this.volume.dataset.action = 'volume';
    // Restore the level saved by the previous session; 70% is the default.
    const stored = readVolume();
    sfx.setVolume(stored / 100);
    this.volume.value = String(stored);

    this.root.append(
      this.dotsBox,
      this.status,
      bar,
      this.buttons.pause,
      this.buttons.speed,
      this.buttons.sound,
      this.volume,
      this.buttons.hide,
    );

    this.unhide = document.createElement('button');
    this.unhide.type = 'button';
    this.unhide.className = 'cs-hud-unhide';
    this.unhide.dataset.action = 'show';

    document.body.append(this.root, this.unhide);
    activeHud = this;

    this.buttons.pause.addEventListener('click', () => {
      playback.togglePaused();
    });
    this.buttons.speed.addEventListener('click', () => {
      playback.cycleSpeed();
    });
    this.buttons.sound.addEventListener('click', () => {
      playback.toggleSound();
    });
    this.buttons.hide.addEventListener('click', () => this.setHidden(true));
    this.unhide.addEventListener('click', () => this.setHidden(false));

    // Dragging the slider is the master gain (module 13): the value is written
    // straight into `sfx`, and persisted so the next load starts at it.
    this.volume.addEventListener('input', () => {
      const percent = Number(this.volume.value);
      sfx.setVolume(percent / 100);
      writeVolume(percent);
    });

    // Space pauses/resumes, H hides; neither may steal keys from a text field.
    this.onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (isEditable(event.target)) return;
      if (event.code === 'Space') {
        event.preventDefault();
        playback.togglePaused();
        return;
      }
      if (event.code === 'KeyH' || (event.key || '').toLowerCase() === 'h') {
        event.preventDefault();
        this.setHidden(!this.hidden);
      }
    };
    window.addEventListener('keydown', this.onKeyDown, true);

    // Sound is a document-level contract (module 09 broadcast, module 11
    // consumes): the button flips `playback`, the event turns the engine on.
    // The click is the user gesture that may create the AudioContext.
    this.onSoundToggle = (event: Event) => {
      const sound = Boolean((event as CustomEvent<{ sound?: boolean }>).detail?.sound);
      sfx.setEnabled(sound);
    };
    document.addEventListener(SOUND_TOGGLE_EVENT, this.onSoundToggle);

    // Any control flip (button, Space, H, speed) repaints labels; the overlay's
    // per-frame update repaints the counts.
    this.unsubscribe = playback.subscribe(() => this.paintLabels());
    this.paintLabels();
  }

  update(input: HudInput): void {
    this.input = input;

    // Busy-dot recency: a cursor that starts being busy is appended, a cursor
    // that goes idle drops out. Surviving cursors keep their slot.
    const busyIds = new Set(input.busy.map((cursor) => cursor.id));
    for (let i = this.busyOrder.length - 1; i >= 0; i--) {
      if (!busyIds.has(this.busyOrder[i])) this.busyOrder.splice(i, 1);
    }
    for (const cursor of input.busy) {
      if (!this.busyOrder.includes(cursor.id)) this.busyOrder.push(cursor.id);
    }

    this.paintLabels();
    this.paintStatus();
    this.paintBar();
    this.paintDots();
  }

  snapshot(): HudSnapshot {
    return {
      visible: !this.hidden,
      hidden: this.hidden,
      paused: playback.paused,
      speed: playback.speed,
      sound: playback.sound,
      agents: this.input.agents,
      done: this.input.done,
      total: this.input.total,
      dots: this.visibleDots().map((cursor) => ({
        name: cursor.name,
        initial: initialOf(cursor.name),
        color: cursor.color,
      })),
      volume: Math.round(sfx.volume * 100),
      volumeDisabled: this.volume.disabled,
      buttons: {
        pause: this.buttons.pause.textContent || '',
        speed: this.buttons.speed.textContent || '',
        sound: this.buttons.sound.textContent || '',
        hide: this.buttons.hide.textContent || '',
        show: this.unhide.textContent || '',
      },
      volumeLabel: this.volume.getAttribute('aria-label') || '',
      shortcuts: { pause: 'Space', hide: 'H' },
    };
  }

  destroy(): void {
    window.removeEventListener('keydown', this.onKeyDown, true);
    document.removeEventListener(SOUND_TOGGLE_EVENT, this.onSoundToggle);
    this.unsubscribe();
    this.root.remove();
    this.unhide.remove();
    if (activeHud === this) activeHud = null;
  }

  /* ---------------------------------------------------------------- */

  private setHidden(hidden: boolean): void {
    this.hidden = hidden;
    this.root.classList.toggle('is-hidden', hidden);
    this.root.setAttribute('aria-hidden', hidden ? 'true' : 'false');
    this.unhide.classList.toggle('is-visible', hidden);
    this.unhide.setAttribute('aria-hidden', hidden ? 'false' : 'true');
    if (hidden) this.unhide.focus({ preventScroll: true });
    else this.buttons.pause.focus({ preventScroll: true });
  }

  /** All button text / aria / titles come from `client/i18n.ts`. */
  private paintLabels(): void {
    const locale = swarmLang();
    const volume = Math.round(sfx.volume * 100);
    const key = `${locale}|${playback.paused}|${playback.speed}|${playback.sound}|${volume}`;
    if (key === this.labelKey) return;
    this.labelKey = key;
    this.repaintLabels();
  }

  private repaintLabels(): void {
    const paused = playback.paused;
    const speed = playback.speed;
    const sound = playback.sound;

    const pauseLabel = paused ? t('hud.resume') : t('hud.pause');
    this.buttons.pause.textContent = pauseLabel;
    this.buttons.pause.title = `${pauseLabel} (Space)`;
    this.buttons.pause.setAttribute('aria-label', pauseLabel);
    this.buttons.pause.setAttribute('aria-pressed', paused ? 'true' : 'false');
    this.buttons.pause.classList.toggle('is-paused', paused);
    this.root.dataset.state = paused ? 'paused' : 'running';

    const speedText = speedLabel(speed);
    this.buttons.speed.textContent = speedText;
    this.buttons.speed.title = `${t('hud.speed')} ${speedText} (1× → 2× → 4×)`;
    this.buttons.speed.setAttribute('aria-label', `${t('hud.speed')} ${speedText}`);

    const soundLabel = sound ? t('hud.soundOn') : t('hud.soundOff');
    this.buttons.sound.textContent = soundLabel;
    this.buttons.sound.title = sound ? t('hud.mute') : t('hud.sound');
    this.buttons.sound.setAttribute('aria-label', soundLabel);
    this.buttons.sound.setAttribute('aria-pressed', sound ? 'true' : 'false');
    this.buttons.sound.classList.toggle('is-on', sound);

    const hideLabel = t('hud.hide');
    this.buttons.hide.textContent = hideLabel;
    this.buttons.hide.title = `${hideLabel} (H)`;
    this.buttons.hide.setAttribute('aria-label', hideLabel);

    const showLabel = t('hud.show');
    this.unhide.textContent = showLabel;
    this.unhide.title = `${showLabel} (H)`;
    this.unhide.setAttribute('aria-label', showLabel);

    // Volume slider: localized aria label, disabled while muted (module 13).
    const percent = Math.round(sfx.volume * 100);
    const volumeLabel = t('hud.volume');
    this.volume.setAttribute('aria-label', volumeLabel);
    this.volume.title = `${volumeLabel} ${percent}%`;
    this.volume.disabled = !sound;
    this.volume.classList.toggle('is-disabled', !sound);
    if (this.volume.value !== String(percent)) this.volume.value = String(percent);

    this.root.setAttribute('aria-label', t('hud.aria'));
    // Force the status line to rebuild: its paused suffix follows this state.
    this.statusKey = '';
    this.paintStatus();
  }

  private paintStatus(): void {
    const { connected, agents, done, total } = this.input;
    const working = total > 0 && done < total;
    const locale = swarmLang();
    const key = `${locale}|${connected}|${playback.paused}|${agents}|${done}|${total}|${working}`;
    if (key === this.statusKey) return;
    this.statusKey = key;

    const nodes: Node[] = [];
    nodes.push(bold(String(agents), 'cs-hud-count'));

    if (!connected) {
      nodes.push(text(` ${t('hud.agents')} · ${t('hud.offline')}`));
    } else if (working) {
      nodes.push(text(` ${t('hud.agents')} · `));
      nodes.push(bold(String(done), 'cs-hud-done'));
      nodes.push(text(` / ${total} ${t('hud.layers')}`));
    } else {
      nodes.push(text(` ${t('hud.ready')}`));
    }
    if (playback.paused) nodes.push(text(` · ${t('hud.pausedNote')}`));

    this.status.replaceChildren(...nodes);
  }

  private paintBar(): void {
    const { done, total } = this.input;
    const pct = total > 0 ? Math.round((done / total) * 1000) / 10 : 0;
    if (pct === this.barPct) return;
    this.barPct = pct;
    this.barFill.style.width = `${pct}%`;
  }

  private paintDots(): void {
    const visible = this.visibleDots();
    const key = visible.map((cursor) => `${cursor.id}:${cursor.color}`).join(',');
    if (key === this.dotsKey) return;
    this.dotsKey = key;

    this.dotsBox.replaceChildren(
      ...visible.map((cursor) => {
        const dot = document.createElement('i');
        dot.className = 'cs-hud-dot';
        dot.dataset.cursorId = cursor.id;
        dot.style.background = cursor.color;
        dot.title = cursor.name;
        dot.textContent = initialOf(cursor.name);
        return dot;
      }),
    );
  }

  private visibleDots(): HudBusyCursor[] {
    const byId = new Map(this.input.busy.map((cursor) => [cursor.id, cursor]));
    return this.busyOrder
      .slice(-HUD_DOTS_MAX)
      .map((id) => byId.get(id))
      .filter((cursor): cursor is HudBusyCursor => Boolean(cursor));
  }
}

/* -------------------------------------------------------------------------- */

function createButton(action: 'pause' | 'speed' | 'sound' | 'hide'): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'cs-hud-btn';
  button.dataset.action = action;
  return button;
}

function bold(value: string, className: string): HTMLElement {
  const node = document.createElement('b');
  node.className = className;
  node.textContent = value;
  return node;
}

function text(value: string): Text {
  return document.createTextNode(value);
}

function initialOf(name: string): string {
  return Array.from(name)[0] || '';
}

/** Persisted master volume: `0..100`, default 70 (module 13). */
function readVolume(): number {
  const fallback = Math.round(DEFAULT_VOLUME * 100);
  try {
    const raw = window.localStorage.getItem(VOLUME_STORAGE_KEY);
    if (raw === null) return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value)) return fallback;
    return Math.min(100, Math.max(0, Math.round(value)));
  } catch {
    return fallback;
  }
}

function writeVolume(percent: number): void {
  try {
    window.localStorage.setItem(VOLUME_STORAGE_KEY, String(Math.round(percent)));
  } catch {
    // Storage blocked (private mode / quota): the slider still works this session.
  }
}

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'OPTION';
}

function injectStyles(): void {
  if (stylesInjected) return;
  stylesInjected = true;
  const style = document.createElement('style');
  style.dataset.cursorSwarmHud = '';
  style.textContent = `
.cs-hud{position:fixed;left:50%;bottom:20px;z-index:2147482700;display:flex;align-items:center;gap:10px;
  padding:6px 6px 6px 10px;background:rgba(30,30,30,.94);-webkit-backdrop-filter:blur(12px);backdrop-filter:blur(12px);
  color:#fff;border-radius:12px;box-shadow:0 10px 30px rgba(0,0,0,.28),inset 0 0 0 1px rgba(255,255,255,.07);
  font:500 12px/1 Inter,system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;white-space:nowrap;
  user-select:none;pointer-events:auto;transform:translate(-50%,18px);opacity:0;
  transition:opacity .45s ease,transform .45s cubic-bezier(.2,.8,.2,1)}
.cs-hud.is-on{opacity:1;transform:translate(-50%,0)}
.cs-hud.is-hidden{opacity:0 !important;transform:translate(-50%,24px) !important;pointer-events:none !important}
.cs-hud-dots{display:flex;padding-left:5px;flex:0 0 auto}
.cs-hud-dot{display:block;width:18px;height:18px;margin-left:-5px;border-radius:50%;border:2px solid #1e1e1e;
  box-sizing:border-box;font:700 9px/14px Inter,system-ui,-apple-system,"Segoe UI",sans-serif;font-style:normal;
  text-align:center;color:#fff;overflow:hidden;transition:background .3s}
.cs-hud-dot:first-child{margin-left:0}
.cs-hud-status{display:inline-block;white-space:pre;color:#fff;font-variant-numeric:tabular-nums}
.cs-hud-status b{color:#fff;font-weight:600}
.cs-hud-bar{width:64px;height:3px;border-radius:2px;background:#3a3a3a;overflow:hidden;flex:0 0 auto}
.cs-hud-bar-fill{display:block;height:100%;width:0;background:#0D99FF;transition:width .35s ease}
.cs-hud-btn{all:unset;cursor:pointer;padding:7px 10px;border-radius:8px;background:#2c2c2c;color:#fff;
  font:500 12px/1 Inter,system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;
  transition:background .15s;box-sizing:border-box;text-align:center}
.cs-hud-btn:hover{background:#3a3a3a}
.cs-hud-btn[data-action="pause"].is-paused{background:rgba(13,153,255,.22);color:#8fd0ff}
.cs-hud-btn[data-action="sound"].is-on{background:rgba(13,153,255,.22);color:#8fd0ff}
.cs-hud-btn:focus-visible{outline:2px solid #0D99FF;outline-offset:2px}
.cs-hud-volume{all:unset;-webkit-appearance:none;appearance:none;width:56px;height:16px;margin:0 2px;
  padding:0;box-sizing:border-box;cursor:pointer;display:block;flex:0 0 auto;background:transparent;
  accent-color:#0D99FF}
.cs-hud-volume::-webkit-slider-runnable-track{height:4px;border-radius:2px;background:#3a3a3a}
.cs-hud-volume::-webkit-slider-thumb{-webkit-appearance:none;appearance:none;width:12px;height:12px;
  margin-top:-4px;border-radius:50%;background:#0D99FF;border:0;box-shadow:0 1px 3px rgba(0,0,0,.45)}
.cs-hud-volume::-moz-range-track{height:4px;border-radius:2px;background:#3a3a3a}
.cs-hud-volume::-moz-range-thumb{width:12px;height:12px;border-radius:50%;background:#0D99FF;border:0}
.cs-hud-volume.is-disabled{opacity:.4;cursor:default;pointer-events:none}
.cs-hud-volume:focus-visible{outline:2px solid #0D99FF;outline-offset:2px}
.cs-hud-unhide{all:unset;position:fixed;left:50%;bottom:16px;z-index:2147482650;padding:6px 12px;
  background:rgba(30,30,30,.92);-webkit-backdrop-filter:blur(10px);backdrop-filter:blur(10px);color:#cfcfcf;
  border-radius:8px;box-shadow:0 6px 20px rgba(0,0,0,.25),inset 0 0 0 1px rgba(255,255,255,.07);
  font:500 11px/1 Inter,system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;cursor:pointer;
  transform:translate(-50%,14px);opacity:0;pointer-events:none;user-select:none;box-sizing:border-box;
  transition:opacity .3s ease,transform .3s ease,background .15s,color .15s}
.cs-hud-unhide.is-visible{opacity:1;transform:translate(-50%,0);pointer-events:auto}
.cs-hud-unhide:hover{background:#3a3a3a;color:#fff}
@media (prefers-reduced-motion:reduce){.cs-hud{transition:none}.cs-hud-bar-fill{transition:width .12s linear}}
`;
  document.head.appendChild(style);
}
