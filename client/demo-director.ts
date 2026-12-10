/**
 * Demo director (module 02) — Intro / Replay / Go live / Tour.
 *
 * A presentation layer that runs *next to* the editing pipeline, never inside
 * it: the director reads the scheduler's own snapshot and the page's rects,
 * paints glyphs in its own fixed layer, and never pauses, resets or rewrites
 * the queue, the page text or the real DOM. Every mode is a visual state; the
 * cursor engine keeps scheduling behind it.
 *
 * Layers (all `pointer-events:none` except the tour card and the HUD dock):
 *   .cs-demo-intro   intro cover; a click anywhere (or D) skips it
 *   .cs-demo-replay  replayed batch trace: flying cursor, outline, ghosts
 *   .cs-demo-spot    tour highlight: 1px frame + a cutout shadow
 *   .cs-demo-card    tour caption, the only clickable piece of this layer
 *
 * The styles are injected here (like hud.ts / work-surface.ts) instead of
 * `src/style.css`, because the plugin bundles this overlay into every app that
 * uses cursor-swarm, not just the demo page.
 */

import { cursorSVG } from './cursor-shapes.ts';
import type { Scheduler } from './scheduler.ts';
import { SWARM_COLORS } from './swarm-manager.ts';
import { swarmLang, t, type SwarmStringKey } from './i18n.ts';

export type DemoMode = 'intro' | 'golive' | 'replay' | 'tour';

const MODES: DemoMode[] = ['intro', 'golive', 'replay', 'tour'];

const MODE_LABELS: Record<DemoMode, SwarmStringKey> = {
  intro: 'demo.intro',
  golive: 'demo.golive',
  replay: 'demo.replay',
  tour: 'demo.tour',
};

/** Intro cover lifetime; the reference rebuild spends a couple of seconds. */
const INTRO_MS = 2400;
/** Every mode change fades for this long (CSS transition mirrors it). */
const TRANSITION_MS = 300;
/** One replayed op owns one slot: flight, outline, then the ghost. */
const REPLAY_SLOT_MS = 620;
/** Even a single-op batch stays long enough to read. */
const REPLAY_MIN_MS = 1300;
const REPLAY_MAX_OPS = 6;
const FORMATION_COUNT = 12;

export interface DemoRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface DemoDirectorDeps {
  /** Read-only source of the last batch; never called to change state. */
  scheduler: Scheduler;
}

export interface DemoSnapshot {
  mode: DemoMode;
  label: string;
  /** Every mode this page entered, oldest first (tests read the order). */
  history: DemoMode[];
  transitionMs: number;
  intro: { visible: boolean; autoMs: number; skipped: boolean };
  live: { visible: boolean; label: string };
  replay: { running: boolean; batchId: string | null; ops: number };
  tour: { active: boolean; step: number; steps: number; total: number; title: string; body: string };
  dock: { buttons: Array<{ mode: DemoMode; label: string; pressed: boolean }> };
}

export interface DemoDirectorHandle {
  snapshot(): DemoSnapshot;
  destroy(): void;
}

interface TaskView {
  id: string;
  kind: string;
  selector: string;
  status: string;
  batchId?: string;
}

type ModeReason = 'auto' | 'cycle' | 'skip' | 'escape' | 'tour-end' | 'replay-end';

export function mountDemoDirector(deps: DemoDirectorDeps): DemoDirectorHandle {
  injectStyles();

  const root = element('div', 'cs-demo');

  /* ------------------------------------------------------------- intro */

  const intro = element('div', 'cs-demo-intro');
  const formationLayer = element('div', 'cs-demo-fly');
  const panel = element('div', 'cs-demo-panel');
  const kicker = element('span', 'cs-demo-kicker');
  const title = element('h2', 'cs-demo-title');
  const subtitle = element('p', 'cs-demo-sub');
  const hint = element('p', 'cs-demo-hint');
  const hintDot = element('i', 'cs-demo-hint-dot');
  hint.append(hintDot);
  const hintText = element('span', 'cs-demo-hint-text');
  hint.append(hintText);
  panel.append(kicker, title, subtitle, hint);
  intro.append(formationLayer, panel);

  /* ------------------------------------------------------------ replay */

  const scrim = element('div', 'cs-demo-scrim');
  const replayLayer = element('div', 'cs-demo-replay');
  const replayTitle = element('div', 'cs-demo-replay-title');
  replayLayer.append(replayTitle);

  /* -------------------------------------------------------------- tour */

  const spot = element('div', 'cs-demo-spot');
  spot.setAttribute('aria-hidden', 'true');
  const card = element('div', 'cs-demo-card');
  card.setAttribute('role', 'group');
  const cardKicker = element('span', 'cs-demo-card-kicker');
  const cardCount = element('span', 'cs-demo-card-count');
  const cardTitle = element('strong', 'cs-demo-card-title');
  const cardBody = element('p', 'cs-demo-card-body');
  const cardFoot = element('div', 'cs-demo-card-foot');
  const nextButton = element('button', 'cs-demo-next');
  nextButton.type = 'button';
  const exitHint = element('span', 'cs-demo-card-exit');
  cardFoot.append(nextButton, exitHint);
  card.append(cardKicker, cardCount, cardTitle, cardBody, cardFoot);

  root.append(intro, scrim, replayLayer, spot, card);

  /* --------------------------------------------------------------- dock */

  const dock = element('div', 'cs-demo-dock');
  dock.setAttribute('role', 'group');
  const live = element('span', 'cs-demo-live');
  live.setAttribute('role', 'status');
  const liveDot = element('i', 'cs-demo-live-dot');
  const liveText = element('b', 'cs-demo-live-text');
  live.append(liveDot, liveText);
  const buttons = new Map<DemoMode, HTMLButtonElement>();
  for (const entry of MODES) {
    const button = element('button', 'cs-demo-btn');
    button.type = 'button';
    button.dataset.demo = entry;
    button.addEventListener('click', () => choose(entry));
    buttons.set(entry, button);
  }
  const status = element('span', 'cs-demo-sr');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  dock.append(live, ...buttons.values(), status);

  document.body.append(root);
  const hud = document.querySelector<HTMLElement>('.cs-hud');
  if (hud) hud.insertBefore(dock, hud.firstChild);
  else {
    dock.classList.add('is-standalone');
    document.body.append(dock);
  }

  /* -------------------------------------------------------------- state */

  let mode: DemoMode = 'intro';
  const history: DemoMode[] = ['intro'];
  let introStartedAt = performance.now();
  let introSkipped = false;
  let introTimer = 0;
  let replayStartedAt = 0;
  let replayTimer = 0;
  let replayBatchId: string | null = null;
  let tourIndex = 0;
  let rafId = 0;
  let lastLocale = swarmLang();
  let flights: Flight[] = [];
  let replayItems: ReplayItem[] = [];
  let tourPaintKey = '';

  interface Flight {
    el: HTMLElement;
    from: { x: number; y: number };
    to: { x: number; y: number };
    delay: number;
    rotation: number;
  }

  interface ReplayItem {
    cursor: HTMLElement;
    box: HTMLElement;
    flip: HTMLElement;
    text: HTMLElement | null;
    chars: HTMLElement[];
    from: { x: number; y: number };
    to: { x: number; y: number };
  }

  interface TourStep {
    title: SwarmStringKey;
    body: SwarmStringKey;
    resolve: () => DemoRect | null;
    fallback: () => DemoRect;
  }

  /* ----------------------------------------------------------- tour steps */

  const tourSteps: TourStep[] = [
    {
      title: 'demo.tour.hud',
      body: 'demo.tour.hudBody',
      resolve: () => rectOf(document.querySelector('.cs-hud')),
      fallback: () => ({ x: Math.max(16, innerWidth / 2 - 210), y: innerHeight - 120, w: 420, h: 52 }),
    },
    {
      title: 'demo.tour.ruler',
      body: 'demo.tour.rulerBody',
      resolve: () => rectOf(document.querySelector('.cs-ruler-top')) ?? rectOf(document.querySelector('.cs-rulers')),
      fallback: () => ({ x: 0, y: 0, w: innerWidth, h: 20 }),
    },
    {
      title: 'demo.tour.info',
      body: 'demo.tour.infoBody',
      resolve: () => rectOf(document.querySelector('.cs-info-card')),
      fallback: () => {
        const width = Math.max(220, Math.min(300, innerWidth * 0.22));
        return { x: Math.max(16, innerWidth - width - 56), y: 92, w: width, h: 104 };
      },
    },
    {
      title: 'demo.tour.guides',
      body: 'demo.tour.guidesBody',
      resolve: () => guideCross(),
      fallback: () => ({
        x: clamp(innerWidth / 2 - 130, 8, Math.max(8, innerWidth - 268)),
        y: clamp(innerHeight / 2 - 74, 28, Math.max(28, innerHeight - 156)),
        w: 260,
        h: 148,
      }),
    },
  ];

  /* ------------------------------------------------------------- mount */

  syncLabels();
  startIntro();
  paintMode();
  ensureTick();
  patchDebugSurface();

  document.addEventListener('click', onDocumentClick, true);
  document.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('resize', onResize);
  nextButton.addEventListener('click', onNext);
  const observer = new MutationObserver(() => {
    if (swarmLang() === lastLocale) return;
    lastLocale = swarmLang();
    syncLabels();
    if (mode === 'tour') paintTour();
  });
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });

  /* -------------------------------------------------------- transitions */

  function setMode(next: DemoMode, reason: ModeReason): void {
    const changed = next !== mode;
    window.clearTimeout(introTimer);
    window.clearTimeout(replayTimer);
    introTimer = 0;
    replayTimer = 0;
    mode = next;
    if (changed) {
      history.push(next);
      if (history.length > 64) history.shift();
    }
    if (reason === 'skip') introSkipped = true;

    if (next === 'intro') {
      startIntro();
    } else if (next === 'replay') {
      startReplay();
    } else if (next === 'tour') {
      tourIndex = 0;
      paintTour();
    } else {
      stopReplay();
    }
    paintMode();
    ensureTick();
  }

  function choose(next: DemoMode): void {
    if (next === 'intro' && mode === 'intro') return;
    setMode(next, 'cycle');
  }

  /* --------------------------------------------------------------- intro */

  function startIntro(): void {
    introStartedAt = performance.now();
    introSkipped = false;
    layoutFormation();
    armIntroAuto();
  }

  function armIntroAuto(): void {
    window.clearTimeout(introTimer);
    const schedule = (): void => {
      introTimer = window.setTimeout(() => {
        if (mode === 'intro') setMode('golive', 'auto');
      }, INTRO_MS);
    };
    // Start the clock when the document is ready: a slow first paint then
    // never eats the intro, it only delays when it may advance.
    if (document.readyState === 'complete') schedule();
    else window.addEventListener('load', schedule, { once: true });
  }

  function skipIntro(): void {
    if (mode !== 'intro') return;
    setMode('golive', 'skip');
  }

  function layoutFormation(): void {
    formationLayer.replaceChildren();
    flights = [];
    const W = window.innerWidth;
    const H = window.innerHeight;
    const cx = W / 2;
    const cy = H / 2;
    const rx = Math.min(W * 0.36, 380);
    const ry = Math.min(H * 0.32, 250);
    for (let i = 0; i < FORMATION_COUNT; i++) {
      const angle = (i / FORMATION_COUNT) * Math.PI * 2 - Math.PI / 2;
      const glyph = element('div', 'cs-demo-glyph');
      glyph.innerHTML = cursorSVG('arrow', SWARM_COLORS[i % SWARM_COLORS.length]);
      const rotation = Math.round(Math.cos(angle) * 14);
      glyph.style.transform = `translate3d(${cx}px,${cy}px,0) rotate(${rotation}deg)`;
      glyph.style.opacity = '0';
      formationLayer.append(glyph);
      flights.push({
        el: glyph,
        from: { x: cx + Math.cos(angle) * W * 1.15, y: cy + Math.sin(angle) * H * 1.15 },
        to: { x: cx + Math.cos(angle) * rx, y: cy + Math.sin(angle) * ry },
        delay: i * 55,
        rotation,
      });
    }
  }

  function paintIntro(now: number): void {
    const elapsed = now - introStartedAt;
    for (const flight of flights) {
      const progress = clamp((elapsed - flight.delay) / 950, 0, 1);
      const eased = 1 - Math.pow(1 - progress, 3);
      const x = flight.from.x + (flight.to.x - flight.from.x) * eased;
      const y = flight.from.y + (flight.to.y - flight.from.y) * eased;
      flight.el.style.transform = `translate3d(${round1(x)}px,${round1(y)}px,0) rotate(${flight.rotation}deg)`;
      flight.el.style.opacity = String(round1(0.15 + 0.8 * eased));
    }
  }

  /* -------------------------------------------------------------- replay */

  function latestBatch(): { batchId: string | null; tasks: TaskView[] } {
    const snapshot: TaskView[] = deps.scheduler.snapshot();
    for (let i = snapshot.length - 1; i >= 0; i--) {
      const batchId = snapshot[i].batchId;
      if (!batchId) continue;
      return { batchId, tasks: snapshot.filter((task) => task.batchId === batchId) };
    }
    return { batchId: null, tasks: [] };
  }

  function startReplay(): void {
    replayStartedAt = performance.now();
    buildReplay();
    const total = replayItems.length
      ? Math.max(REPLAY_MIN_MS, replayItems.length * REPLAY_SLOT_MS + 300)
      : REPLAY_MIN_MS;
    replayTimer = window.setTimeout(() => {
      if (mode === 'replay') setMode('golive', 'replay-end');
    }, total);
  }

  function stopReplay(): void {
    // The layer fades out over TRANSITION_MS; children are cleared when the
    // next replay builds, so the fade still shows the finished trace.
    window.clearTimeout(replayTimer);
    replayTimer = 0;
  }

  function buildReplay(): void {
    const previous = Array.from(replayLayer.querySelectorAll('.cs-demo-rp-item, .cs-demo-rp-note'));
    for (const node of previous) node.remove();
    replayItems = [];

    const plan = latestBatch();
    replayBatchId = plan.batchId;
    const ops = plan.tasks.slice(0, REPLAY_MAX_OPS);

    if (!ops.length) {
      const note = element('div', 'cs-demo-rp-note');
      note.textContent = t('demo.replay.empty');
      replayLayer.append(note);
      return;
    }

    ops.forEach((task, index) => {
      const target = resolveNode(task.selector);
      const rect = rectOf(target);
      const item = element('div', 'cs-demo-rp-item');
      const color = SWARM_COLORS[index % SWARM_COLORS.length];

      const cursor = element('div', 'cs-demo-rp-cursor');
      cursor.innerHTML = cursorSVG('arrow', color);
      cursor.style.opacity = '0';

      const box = element('div', 'cs-demo-rp-box');
      box.style.opacity = '0';

      const flip = element('div', 'cs-demo-rp-flip');
      flip.style.opacity = '0';

      item.append(flip, box);

      let ghostText: HTMLElement | null = null;
      const chars: HTMLElement[] = [];
      if (target && rect && task.kind === 'text') {
        ghostText = element('div', 'cs-demo-rp-text');
        const style = getComputedStyle(target);
        ghostText.style.font =
          `${style.fontWeight} ${style.fontSize}/${style.lineHeight} ${style.fontFamily}`;
        ghostText.style.color = style.color;
        const content = (target.textContent || '').trim().slice(0, 18);
        for (const char of Array.from(content)) {
          const span = document.createElement('i');
          span.textContent = char;
          ghostText.append(span);
          chars.push(span);
        }
        if (!chars.length) ghostText = null;
        else item.append(ghostText);
      }
      item.append(cursor);

      const anchorRect: DemoRect = rect ?? { x: innerWidth / 2, y: innerHeight / 2, w: 0, h: 0 };
      box.style.left = `${round1(anchorRect.x)}px`;
      box.style.top = `${round1(anchorRect.y)}px`;
      box.style.width = `${round1(Math.max(24, anchorRect.w))}px`;
      box.style.height = `${round1(Math.max(16, anchorRect.h))}px`;
      box.style.borderColor = task.kind === 'delete' ? 'rgba(242,72,34,.9)' : 'rgba(13,153,255,.9)';

      flip.style.left = `${round1(anchorRect.x + 12)}px`;
      flip.style.top = `${round1(anchorRect.y + 10)}px`;
      flip.style.width = `${round1(Math.max(24, anchorRect.w))}px`;
      flip.style.height = `${round1(Math.max(16, anchorRect.h))}px`;

      if (ghostText) {
        ghostText.style.left = `${round1(anchorRect.x)}px`;
        ghostText.style.top = `${round1(anchorRect.y)}px`;
      }

      const to = { x: anchorRect.x + Math.min(10, anchorRect.w / 2), y: anchorRect.y + Math.min(12, anchorRect.h / 2) };
      const from = index % 2 === 0
        ? { x: 26, y: 70 + ((index * 131) % Math.max(160, innerHeight - 220)) }
        : { x: innerWidth - 26, y: 70 + ((index * 131) % Math.max(160, innerHeight - 220)) };
      cursor.style.transform = `translate3d(${round1(from.x)}px,${round1(from.y)}px,0)`;

      replayLayer.append(item);
      replayItems.push({ cursor, box, flip, text: ghostText, chars, from, to });
    });
  }

  function paintReplay(now: number): void {
    const elapsed = now - replayStartedAt;
    replayItems.forEach((item, index) => {
      const progress = (elapsed - index * REPLAY_SLOT_MS) / REPLAY_SLOT_MS;
      if (progress < 0) {
        item.cursor.style.opacity = '0';
        item.box.style.opacity = '0';
        item.flip.style.opacity = '0';
        return;
      }
      if (progress > 1.45) {
        item.cursor.style.opacity = '0';
        item.box.style.opacity = '0';
        item.flip.style.opacity = '0';
        return;
      }
      const fly = clamp(progress * 1.8, 0, 1);
      const eased = 1 - Math.pow(1 - fly, 3);
      const x = item.from.x + (item.to.x - item.from.x) * eased;
      const y = item.from.y + (item.to.y - item.from.y) * eased;
      item.cursor.style.transform = `translate3d(${round1(x)}px,${round1(y)}px,0)`;
      item.cursor.style.opacity = progress > 0 ? '1' : '0';

      item.box.style.opacity = String(round1(clamp((progress - 0.14) * 6, 0, 1) * 0.95));
      const flipProgress = clamp((progress - 0.2) / 0.9, 0, 1);
      item.flip.style.opacity = String(round1((1 - flipProgress) * 0.45));
      item.flip.style.transform = `translate3d(${round1(flipProgress * 14)}px,${round1(flipProgress * 10)}px,0)`;

      if (item.chars.length) {
        const typed = Math.floor(clamp((progress - 0.12) / 0.62, 0, 1) * item.chars.length + 0.0001);
        item.chars.forEach((span, charIndex) => {
          span.classList.toggle('is-on', charIndex < typed);
        });
      }
    });
  }

  /* ---------------------------------------------------------------- tour */

  function startTour(): void {
    tourIndex = 0;
    paintTour();
  }

  function paintTour(): void {
    const step = tourSteps[tourIndex];
    const rect = step.resolve() ?? step.fallback();
    const key = `${tourIndex}|${swarmLang()}|${round1(rect.x)}|${round1(rect.y)}|${round1(rect.w)}|${round1(rect.h)}`;
    if (key === tourPaintKey) return;
    tourPaintKey = key;

    spot.style.left = `${round1(rect.x)}px`;
    spot.style.top = `${round1(rect.y)}px`;
    spot.style.width = `${round1(rect.w)}px`;
    spot.style.height = `${round1(rect.h)}px`;

    cardKicker.textContent = t('demo.tour.title');
    cardCount.textContent = `${tourIndex + 1} / ${tourSteps.length}`;
    cardTitle.textContent = t(step.title);
    cardBody.textContent = t(step.body);
    const nextLabel = tourIndex === tourSteps.length - 1 ? t('demo.tour.finish') : t('demo.tour.next');
    nextButton.textContent = nextLabel;
    nextButton.setAttribute('aria-label', nextLabel);
    exitHint.textContent = t('demo.tour.exit');

    placeCard(rect);
  }

  function placeCard(rect: DemoRect): void {
    const cardWidth = card.offsetWidth || 300;
    const cardHeight = card.offsetHeight || 112;
    const left = clamp(rect.x, 16, Math.max(16, innerWidth - cardWidth - 16));
    let top = rect.y + rect.h + 14;
    if (top + cardHeight > innerHeight - 16) top = Math.max(16, rect.y - cardHeight - 14);
    card.style.left = `${round1(left)}px`;
    card.style.top = `${round1(top)}px`;
  }

  function onNext(): void {
    if (mode !== 'tour') return;
    if (tourIndex < tourSteps.length - 1) {
      tourIndex += 1;
      paintTour();
      return;
    }
    setMode('golive', 'tour-end');
  }

  /* ----------------------------------------------------------- mode paint */

  function paintMode(): void {
    intro.classList.toggle('is-on', mode === 'intro');
    scrim.classList.toggle('is-on', mode === 'replay');
    replayLayer.classList.toggle('is-on', mode === 'replay');
    spot.classList.toggle('is-on', mode === 'tour');
    card.classList.toggle('is-on', mode === 'tour');
    live.classList.toggle('is-on', mode === 'golive');
    root.dataset.mode = mode;
    for (const entry of MODES) {
      const button = buttons.get(entry);
      if (!button) continue;
      const pressed = entry === mode;
      button.classList.toggle('is-on', pressed);
      button.setAttribute('aria-pressed', pressed ? 'true' : 'false');
    }
    status.textContent = t(MODE_LABELS[mode]);
    replayTitle.textContent = t('demo.replay.title');
  }

  function syncLabels(): void {
    dock.setAttribute('aria-label', t('demo.aria'));
    for (const entry of MODES) {
      const button = buttons.get(entry);
      if (!button) continue;
      const label = t(MODE_LABELS[entry]);
      button.textContent = label;
      button.setAttribute('aria-label', label);
      button.title = label;
      button.dataset.label = label;
    }
    liveText.textContent = t('demo.live');
    live.setAttribute('aria-label', t('demo.live.aria'));
    kicker.textContent = t('demo.intro.kicker');
    title.textContent = t('demo.intro.title');
    subtitle.textContent = t('demo.intro.subtitle');
    hintText.textContent = t('demo.intro.hint');
    replayTitle.textContent = t('demo.replay.title');
    status.textContent = t(MODE_LABELS[mode]);
    if (mode === 'tour') paintTour();
  }

  /* --------------------------------------------------------------- frame */

  function ensureTick(): void {
    if (rafId) return;
    rafId = requestAnimationFrame(tick);
  }

  function tick(now: number): void {
    rafId = 0;
    let keep = false;
    if (mode === 'intro') {
      paintIntro(now);
      keep = now - introStartedAt < 950 + FORMATION_COUNT * 55;
    }
    if (mode === 'replay') {
      paintReplay(now);
      keep = true;
    }
    if (mode === 'tour') {
      paintTour();
      keep = true;
    }
    if (keep) rafId = requestAnimationFrame(tick);
  }

  /* ------------------------------------------------------------- events */

  function onDocumentClick(event: MouseEvent): void {
    if (mode !== 'intro') return;
    const target = event.target;
    if (target instanceof Element && target.closest('.cs-demo-card, .cs-demo-dock')) return;
    skipIntro();
  }

  function onKeyDown(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.isComposing) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (isEditable(event.target)) return;
    if (event.code === 'KeyD' || (event.key || '').toLowerCase() === 'd') {
      event.preventDefault();
      if (mode === 'intro') {
        skipIntro();
        return;
      }
      const index = MODES.indexOf(mode);
      setMode(MODES[(index + 1) % MODES.length], 'cycle');
      return;
    }
    if (event.code === 'Escape' && mode === 'tour') {
      event.preventDefault();
      setMode('golive', 'escape');
    }
  }

  function onResize(): void {
    if (mode === 'intro') layoutFormation();
    if (mode === 'tour') paintTour();
  }

  /* ------------------------------------------------------------ snapshot */

  function snapshot(): DemoSnapshot {
    const step = tourSteps[tourIndex];
    return {
      mode,
      label: t(MODE_LABELS[mode]),
      history: [...history],
      transitionMs: TRANSITION_MS,
      intro: { visible: mode === 'intro', autoMs: INTRO_MS, skipped: introSkipped },
      live: { visible: mode === 'golive', label: t('demo.live') },
      replay: {
        running: mode === 'replay',
        batchId: replayBatchId,
        ops: mode === 'replay' ? replayItems.length : 0,
      },
      tour: {
        active: mode === 'tour',
        step: tourIndex,
        steps: tourSteps.length,
        total: tourSteps.length,
        title: t(step.title),
        body: t(step.body),
      },
      dock: {
        buttons: MODES.map((entry) => ({
          mode: entry,
          label: t(MODE_LABELS[entry]),
          pressed: entry === mode,
        })),
      },
    };
  }

  function destroy(): void {
    window.clearTimeout(introTimer);
    window.clearTimeout(replayTimer);
    if (rafId) cancelAnimationFrame(rafId);
    document.removeEventListener('click', onDocumentClick, true);
    document.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('resize', onResize);
    observer.disconnect();
    root.remove();
    dock.remove();
  }

  /* ----------------------------------------------------- debug surface */

  function patchDebugSurface(): void {
    const host = window as unknown as {
      __cursorSwarm?: { getState?: () => Record<string, unknown>; __demoPatched?: boolean };
    };
    const surface = host.__cursorSwarm;
    if (!surface || typeof surface.getState !== 'function' || surface.__demoPatched) return;
    const original = surface.getState.bind(surface);
    surface.getState = () => ({ ...original(), demo: snapshot() });
    surface.__demoPatched = true;
  }

  return { snapshot, destroy };

  /* -------------------------------------------------------------- helpers */

  function resolveNode(selector: string): Element | null {
    try {
      return document.querySelector(selector);
    } catch {
      return null;
    }
  }
}

/* -------------------------------------------------------------------------- */

function element<K extends keyof HTMLElementTagNameMap = 'div'>(
  tag: K,
  className: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  return node;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/** A live rect, or `null` when the node does not exist / is not painted. */
function rectOf(target: Element | null): DemoRect | null {
  if (!target) return null;
  const rect = target.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2) return null;
  const style = getComputedStyle(target);
  if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) < 0.05) return null;
  return { x: rect.left, y: rect.top, w: rect.width, h: rect.height };
}

/** The red-guide crossing, when a selection is painting one. */
function guideCross(): DemoRect | null {
  const vertical = document.querySelector('.cs-guide[data-axis="v"]:not([data-fading])');
  const horizontal = document.querySelector('.cs-guide[data-axis="h"]:not([data-fading])');
  if (!vertical || !horizontal) return null;
  const cx = Number(vertical.getAttribute('x1'));
  const cy = Number(horizontal.getAttribute('y1'));
  if (!Number.isFinite(cx) || !Number.isFinite(cy)) return null;
  const width = Math.min(280, Math.max(200, window.innerWidth * 0.2));
  const height = Math.min(160, Math.max(120, window.innerHeight * 0.18));
  return {
    x: clamp(cx - width / 2, 8, Math.max(8, window.innerWidth - width - 8)),
    y: clamp(cy - height / 2, 28, Math.max(28, window.innerHeight - height - 8)),
    w: width,
    h: height,
  };
}

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  return /^(INPUT|TEXTAREA|SELECT|OPTION)$/.test(target.tagName);
}

let stylesInjected = false;

function injectStyles(): void {
  if (stylesInjected) return;
  stylesInjected = true;
  const style = document.createElement('style');
  style.dataset.cursorSwarmDemo = '';
  style.textContent = `
.cs-demo{position:fixed;inset:0;z-index:2147483200;pointer-events:none;overflow:hidden;
  font:500 12px/1.4 Inter,system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
/* intro */
.cs-demo-intro{position:absolute;inset:0;opacity:0;pointer-events:none;
  background:radial-gradient(56% 58% at 50% 44%,rgba(6,10,19,.62),rgba(6,10,19,.9) 70%);
  transition:opacity .3s ease}
.cs-demo-intro.is-on{opacity:1}
.cs-demo-fly{position:absolute;inset:0;overflow:hidden}
.cs-demo-glyph{position:absolute;left:0;top:0;width:26px;height:26px;will-change:transform,opacity}
.cs-demo-panel{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);text-align:center;max-width:min(520px,80vw)}
.cs-demo-kicker{display:block;font-size:10.5px;letter-spacing:.18em;text-transform:uppercase;color:#7dd3fc;opacity:.9}
.cs-demo-title{margin:14px 0 10px;font-size:clamp(28px,4.2vw,44px);line-height:1.05;letter-spacing:-.02em;font-weight:700;
  background:linear-gradient(116deg,#f6faff 10%,#b9d7f8 55%,#e9b8ff 96%);-webkit-background-clip:text;background-clip:text;color:transparent}
.cs-demo-sub{margin:0;color:#93a4c3;font-size:13.5px;line-height:1.7}
.cs-demo-hint{display:inline-flex;align-items:center;gap:8px;margin-top:22px;padding:7px 12px;border-radius:999px;
  border:1px solid rgba(125,211,252,.28);background:rgba(10,17,32,.6);color:#c7d2e7;font-size:11.5px}
.cs-demo-hint-dot{width:6px;height:6px;border-radius:50%;background:#7dd3fc;box-shadow:0 0 10px #7dd3fc;
  animation:cs-demo-pulse 1.6s ease-in-out infinite}
@keyframes cs-demo-pulse{0%,100%{opacity:.5;transform:scale(.9)}50%{opacity:1;transform:scale(1.1)}}
/* replay */
.cs-demo-scrim{position:absolute;inset:0;background:rgba(4,8,16,.55);opacity:0;transition:opacity .3s ease}
.cs-demo-scrim.is-on{opacity:1}
.cs-demo-replay{position:absolute;inset:0;opacity:0;transition:opacity .3s ease}
.cs-demo-replay.is-on{opacity:1}
.cs-demo-replay-title{position:absolute;left:50%;top:22px;transform:translateX(-50%);padding:5px 12px 6px;border-radius:8px;
  background:rgba(12,21,38,.86);border:1px solid rgba(125,211,252,.26);color:#dce9fb;font-size:11px;letter-spacing:.04em}
.cs-demo-rp-item{position:absolute;inset:0}
.cs-demo-rp-cursor{position:absolute;left:0;top:0;width:26px;height:26px;will-change:transform,opacity;transition:opacity .12s linear}
.cs-demo-rp-box{position:absolute;box-sizing:border-box;border:1.5px solid rgba(13,153,255,.9);border-radius:3px;
  background:rgba(13,153,255,.05);transition:opacity .12s linear}
.cs-demo-rp-flip{position:absolute;box-sizing:border-box;border:1px dashed rgba(125,211,252,.55);border-radius:3px;
  background:rgba(125,211,252,.07);transition:opacity .12s linear}
.cs-demo-rp-text{position:absolute;white-space:nowrap;pointer-events:none;text-shadow:0 1px 6px rgba(4,8,16,.9)}
.cs-demo-rp-text i{font-style:normal;opacity:0;transition:opacity .16s ease}
.cs-demo-rp-text i.is-on{opacity:1}
.cs-demo-rp-note{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);padding:8px 14px;border-radius:10px;
  background:rgba(12,21,38,.9);border:1px solid rgba(148,163,184,.24);color:#93a4c3;font-size:11.5px}
/* tour */
.cs-demo-spot{position:absolute;left:0;top:0;box-sizing:border-box;border-radius:10px;opacity:0;
  border:1.5px solid rgba(125,211,252,.9);
  box-shadow:0 0 0 1px rgba(125,211,252,.35),0 0 0 100vmax rgba(4,8,16,.62);
  transition:left .3s cubic-bezier(.2,.8,.2,1),top .3s cubic-bezier(.2,.8,.2,1),
    width .3s cubic-bezier(.2,.8,.2,1),height .3s cubic-bezier(.2,.8,.2,1),opacity .3s ease}
.cs-demo-spot.is-on{opacity:1}
.cs-demo-card{position:absolute;left:0;top:0;width:300px;box-sizing:border-box;padding:12px 14px 10px;border-radius:12px;
  background:rgba(12,21,38,.95);border:1px solid rgba(125,211,252,.26);color:#e9effc;pointer-events:auto;opacity:0;
  box-shadow:0 14px 38px rgba(0,0,0,.36);transition:left .3s cubic-bezier(.2,.8,.2,1),top .3s cubic-bezier(.2,.8,.2,1),opacity .3s ease}
.cs-demo-card.is-on{opacity:1}
.cs-demo-card-kicker{font-size:10px;letter-spacing:.14em;text-transform:uppercase;color:#7dd3fc}
.cs-demo-card-count{float:right;font-size:10px;color:#64748b;font-variant-numeric:tabular-nums}
.cs-demo-card-title{display:block;margin-top:6px;font-size:13px;font-weight:650;color:#f1f6ff}
.cs-demo-card-body{margin:6px 0 0;color:#93a4c3;font-size:11.5px;line-height:1.6}
.cs-demo-card-foot{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:10px}
.cs-demo-next{all:unset;cursor:pointer;padding:6px 10px;border-radius:7px;background:#0D99FF;color:#fff;font-size:11px;
  font-weight:600;transition:background .15s}
.cs-demo-next:hover{background:#2aa6ff}
.cs-demo-next:focus-visible{outline:2px solid #7dd3fc;outline-offset:2px}
.cs-demo-card-exit{font-size:10px;color:#64748b}
/* HUD dock */
.cs-demo-dock{display:flex;align-items:center;gap:6px;flex:0 0 auto}
.cs-demo-dock.is-standalone{position:fixed;left:50%;bottom:74px;transform:translateX(-50%);z-index:2147483200;pointer-events:auto}
.cs-demo-btn{all:unset;cursor:pointer;padding:5px 8px;border-radius:7px;background:#2c2c2c;color:#cfd6e4;
  font:500 10.5px/1 Inter,system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;
  letter-spacing:.02em;text-align:center;transition:background .3s ease,color .3s ease}
.cs-demo-btn:hover{background:#3a3a3a;color:#fff}
.cs-demo-btn.is-on{background:rgba(13,153,255,.24);color:#8fd0ff}
.cs-demo-btn:focus-visible{outline:2px solid #0D99FF;outline-offset:2px}
.cs-demo-live{display:inline-flex;align-items:center;gap:5px;padding:3px 7px 4px;border-radius:6px;
  background:rgba(10,17,32,.7);border:1px solid rgba(134,239,172,.3);opacity:0;transition:opacity .3s ease}
.cs-demo-live.is-on{opacity:1}
.cs-demo-live-dot{width:5px;height:5px;border-radius:50%;background:#86efac;box-shadow:0 0 8px #86efac;
  animation:cs-demo-live-pulse 1.4s ease-in-out infinite}
@keyframes cs-demo-live-pulse{0%,100%{opacity:.6}50%{opacity:1}}
.cs-demo-live-text{font:700 9.5px/1 Inter,system-ui,-apple-system,"Segoe UI",sans-serif;letter-spacing:.12em;color:#86efac}
.cs-demo-sr{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;
  clip:rect(0 0 0 0);white-space:nowrap;border:0}
@media (prefers-reduced-motion:reduce){
  .cs-demo-intro,.cs-demo-scrim,.cs-demo-replay,.cs-demo-spot,.cs-demo-card,.cs-demo-live,.cs-demo-btn{transition:none}
  .cs-demo-hint-dot,.cs-demo-live-dot{animation:none}
}
`;
  document.head.appendChild(style);
}
