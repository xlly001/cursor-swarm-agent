/**
 * The one place that knows how an operation is spelled on the wire.
 *
 * Three entry points talk to the local service and they must not drift apart:
 *
 *   cli/swarm.ts    the human CLI            (`npm run swarm -- text ...`)
 *   mcp/server.mjs  the MCP gateway          (`node mcp/server.mjs`, stdio)
 *   scripts/serve.mjs the one-command runner (starts service + demo page)
 *
 * Both producers build the exact same payloads here and POST them to the
 * existing `POST /apply` / `POST /vite-ops` endpoints, so an agent that comes
 * in through MCP produces byte-identical batches to the CLI. Plain ESM, no
 * dependencies: `mcp/server.mjs` runs under bare `node`, without `tsx`.
 */
import { readFile } from 'node:fs/promises';

/** The one port the product listens on. `cursor-swarm serve` reads it too, so
 * the CLI, the MCP server and the daemon cannot drift apart again. */
export const DEFAULT_PORT = 4587;

/**
 * Base URL of the local service.
 *
 * It is built from `DEFAULT_PORT` — the port `cursor-swarm serve`
 * (bin/cursor-swarm.mjs) binds and every document names — so the documented
 * flow works with no configuration: `cursor-swarm serve`, then
 * `cursor-swarm text …` or the MCP server. `npm run dev` is the one exception:
 * it owns 4571/5173 on purpose and prints the
 * `SWARM_SERVER=http://127.0.0.1:4571` form to use.
 *
 * `SWARM_SERVER` (or an explicit `--server`) overrides it.
 */
export const DEFAULT_SERVER = `http://127.0.0.1:${DEFAULT_PORT}`;
const DEFAULT_TIMEOUT_MS = 15_000;

/** Base URL of the local service; `SWARM_SERVER` overrides the default. */
export function resolveServer(explicit, env = process.env) {
  const raw = (explicit || (env && env.SWARM_SERVER) || DEFAULT_SERVER).trim();
  return raw.replace(/\/+$/, '');
}

async function postJson(server, pathname, body, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const response = await fetch(`${resolveServer(server)}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${response.status}: ${text}`);
  return JSON.parse(text);
}

/** `POST /apply` — ops, or a before/after pair the service diffs itself. */
export function postApply(server, body, options) {
  return postJson(server, '/apply', body, options);
}

/** `POST /vite-ops` — pre-computed ops, scoped to one page token. */
export function postViteOps(server, body, options) {
  return postJson(server, '/vite-ops', body, options);
}

/** `GET /health` — the readiness probe every caller starts with. */
export async function getHealth(server, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const response = await fetch(`${resolveServer(server)}/health`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${response.status}: ${text}`);
  return JSON.parse(text);
}

/* ------------------------------------------------------------------ */
/* Payload builders — identical to what `cli/swarm.ts` always sent.     */
/* ------------------------------------------------------------------ */

export function textPayload({ selector, text, before, mode }) {
  if (!selector || text === undefined) throw new Error('text needs --selector and --text');
  const op = { kind: 'text', selector, text, afterText: text, beforeText: before };
  if (mode === 'deep' || mode === 'direct') op.mode = mode;
  return { ops: [op] };
}

export function stylePayload({ selector, prop, value }) {
  if (!selector || !prop || value === undefined) {
    throw new Error('style needs --selector, --prop and --value');
  }
  return { ops: [{ kind: 'style', selector, changes: [{ prop, after: value }] }] };
}

export function deletePayload({ selector, parent }) {
  if (!selector || !parent) throw new Error('delete needs --selector and --parent');
  return { ops: [{ kind: 'delete', selector, parentSelector: parent }] };
}

export function movePayload({ selector, fromParent, toParent, toIndex }) {
  if (!selector || !fromParent || !toParent) {
    throw new Error('move needs --selector, --from-parent and --to-parent');
  }
  const index = toIndex !== undefined && toIndex !== null ? Number(toIndex) : 9999;
  if (!Number.isFinite(index)) throw new Error('move --to-index must be a number');
  return {
    ops: [
      {
        kind: 'move',
        selector,
        parentSelector: toParent,
        fromParentSelector: fromParent,
        index,
      },
    ],
  };
}

export function reorderPayload({ parent, order }) {
  const items = (Array.isArray(order) ? order : String(order ?? '').split(','))
    .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
    .filter(Boolean);
  if (!parent || !items.length) {
    throw new Error('reorder needs --parent plus --child (repeatable) or --order "a,b,c"');
  }
  return { ops: [{ kind: 'reorder', parentSelector: parent, items }] };
}

/** Card copy used when the caller supplies no title/body. */
export function defaultCardCopy(lang) {
  return lang === 'en'
    ? {
        title: 'A card written by an agent',
        body: 'The outline draws first, then the card scales in while FLIP keeps neighbours steady.',
      }
    : {
        title: 'AI 光标插入的新卡片',
        body: '先描边，再淡入；周围卡片由 FLIP 补位，不会突然跳开。',
      };
}

export function cardPayload({ parent, title, body, id, accent, index, lang = 'zh' }) {
  if (!parent) throw new Error('card needs --parent');
  const copy = defaultCardCopy(lang);
  const cardId = id || `card-agent-${Date.now().toString(36)}`;
  const cardTitle = title || copy.title;
  const cardBody = body || copy.body;
  const html = buildCardHtml({
    id: cardId,
    title: cardTitle,
    body: cardBody,
    accent: sanitizeColor(accent || '#7dd3fc'),
  });
  return {
    ops: [
      {
        kind: 'create',
        parentSelector: parent,
        index: index !== undefined && index !== null && index !== '' ? Number(index) : 9999,
        selector: `[data-sw-id="${cardId}"]`,
        html,
      },
    ],
  };
}

/**
 * Style edits are tweened in the overlay, and the default 360ms is faster than
 * a demo can read: on an 8fps recording it is two frames, which looks like the
 * value simply appeared. The demo asks for a longer tween on every style op so
 * the property visibly slides from one value to the next.
 */
const DEMO_STYLE_MS = 900;
const slowStyle = (op) => (op.kind === 'style' ? { ...op, duration: DEMO_STYLE_MS } : op);

export function buildCardHtml({ id, title, body, accent = '#7dd3fc' }) {
  return `<article class="card card--new" data-sw-id="${escapeHtml(id)}" style="--accent: ${accent}">
  <div class="card__mark" aria-hidden="true"></div>
  <h3 class="card__title">${escapeHtml(title)}</h3>
  <p class="card__body">${escapeHtml(body)}</p>
</article>`;
}

/**
 * The script behind `npm run swarm -- demo`.
 *
 * It touches **every layer of the playground** — eyebrow dot, hero heading and
 * lede, the swatch and the code chip in the bar, all three cards' own nodes,
 * the grid itself, and the footer. That is deliberate: with only three or four
 * targets the scheduler runs out of work while most of the pool is still on
 * screen, and the demo reads as "some cursors are just parked". One task per
 * layer keeps every cursor busy and makes the whole page move at once.
 */
export function demoPayload(lang) {
  const copy =
    lang === 'en'
      ? {
          title: 'Every layer on this page is being rewritten at once',
          lede: 'Not a replay. Each character is typed by a virtual cursor in the browser — eight of them, one per block.',
          cardTitle: 'A new card joins the grid',
          cardBody: 'It was requested by the CLI. The outline draws, the card fades in, FLIP keeps neighbours steady.',
          cardTextBody: 'Rewrite of this line runs in parallel with the other two cards.',
        }
      : {
          title: '这一页的每一层，都在被同时改写',
          lede: '不是录屏，也不是回放。每个字都由浏览器里的虚拟光标敲进去——八层，八只光标，一起动。',
          cardTitle: '新卡片加入网格',
          cardBody: '这条任务由 CLI 投递。光标先描边再淡入，邻居用 FLIP 补位。',
          cardTextBody: '这一行的改写与另外两张卡片同时进行，互不排队。',
        };

  return {
    ops: [
      // 顶层：eyebrow 上的圆点 + 标题 + 副标题
      { kind: 'style', selector: '.eyebrow .dot', changes: [{ prop: 'background', after: '#f472b6' }] },
      { kind: 'text', selector: '#hero-title', text: copy.title, afterText: copy.title },
      { kind: 'text', selector: '#hero-lede', text: copy.lede, afterText: copy.lede },
      // 工具条：色块 + 那行接口小字
      { kind: 'style', selector: '#swatch', changes: [{ prop: 'background', after: '#f472b6' }] },
      { kind: 'style', selector: '.bar code', changes: [{ prop: 'color', after: '#7dd3fc' }] },
      // 三张卡片：各自内部节点，互不共享选择器 → 三只光标并行
      {
        kind: 'text',
        selector: '[data-sw-id="card-text"] .card__body',
        text: copy.cardTextBody,
        afterText: copy.cardTextBody,
      },
      {
        kind: 'style',
        selector: '[data-sw-id="card-style"] .card__mark',
        changes: [{ prop: 'background', after: '#f0abfc' }],
      },
      {
        kind: 'move',
        selector: '[data-sw-id="card-structure"]',
        fromParentSelector: '#grid',
        parentSelector: '#grid',
        index: 0,
      },
      // 网格本身：插一张新卡片（与上面的 move 共享父节点，会排队，这是对的）。
      // 卡片先建空壳，文字随后由 `demoCardCopyPayload` 用两只光标逐字敲进去——
      // 建卡这一步绝不能把标题和正文一起塞进 HTML，否则那两行字就是凭空出现的。
      {
        kind: 'create',
        parentSelector: '#grid',
        index: 3,
        selector: '[data-sw-id="card-agent-demo"]',
        html: buildCardHtml({
          id: 'card-agent-demo',
          title: '',
          body: '',
          accent: '#f0abfc',
        }),
      },
      // 页脚
      { kind: 'style', selector: 'footer', changes: [{ prop: 'color', after: '#94a3b8' }] },
      // 三张现有卡片的边框：各算一个单位，各有一只光标。
      ...[
        ['card-text', '#f472b6'],
        ['card-style', '#7dd3fc'],
        ['card-structure', '#86efac'],
      ].map(([id, color]) => ({
        kind: 'style',
        selector: `[data-sw-id="${id}"]`,
        changes: [{ prop: 'border-color', after: color }],
      })),
    ].map(slowStyle),
  };
}

/**
 * The copy that belongs to the card wave 0 just created, as its own test ops.
 *
 * Wave 0 posts this as a second batch right after the `create` lands, so the
 * new card's title and body are typed character by character by two cursors
 * instead of arriving inside the `create` HTML.
 */
export function demoCardCopyPayload(lang) {
  const copy =
    lang === 'en'
      ? {
          title: 'A new card joins the grid',
          body: 'It was requested by the CLI. The outline draws, the card fades in, FLIP keeps neighbours steady.',
        }
      : {
          title: '新卡片加入网格',
          body: '这条任务由 CLI 投递。光标先描边再淡入，邻居用 FLIP 补位。',
        };
  const text = (selector, value) => ({ kind: 'text', selector, text: value, afterText: value });
  return {
    ops: [
      text('[data-sw-id="card-agent-demo"] .card__title', copy.title),
      text('[data-sw-id="card-agent-demo"] .card__body', copy.body),
    ],
  };
}

/**
 * Waves 1..n of a looping demo. Every op that can carry a cursor is a *text*
 * op, because typing is what keeps a cursor busy for a second or two; a batch
 * of style tweens finishes in 300ms and then the pool has nothing left to do.
 * The payload therefore touches eleven different text nodes (hero, code line,
 * four cards × title + body) plus four `--accent` tweens, the eyebrow dot, the
 * swatch and one structural ping-pong — 18 tasks on 18 distinct selectors, so a
 * pool of 8–18 has work for everyone instead of the extra agents drifting.
 * No `create`: wave 0 already added the fourth card and re-creating it throws.
 */
export function demoWavePayload(lang, index = 1, options = {}) {
  const zh = lang !== 'en';
  const pick = (list, n) => list[n % list.length];
  const n = Math.abs(Math.trunc(index));

  const heroTitles = zh
    ? ['八只光标，九层，同屏动手', '这一页没有一只光标是闲着的', '队列一空，下一波就接着上']
    : ['Eight cursors, nine layers, one pass', 'Nothing on this page sits still', 'The next wave starts as the queue drains'];
  const heroLedes = zh
    ? [
        '改写、补间、描边、移动，在同一条时间线上发生。',
        '每层各有一只光标在动，谁也不等谁。',
        '上一波刚落地，下一波已经起飞。',
      ]
    : [
        'Rewrite, tween, outline and move share one timeline.',
        'One cursor per layer, none of them waiting.',
        'The next wave takes off before the last one lands.',
      ];
  const codeLines = zh
    ? ['cursor-swarm demo --loop', 'wave 3 · 9 text nodes', 'batch-4 · broadcast:true']
    : ['cursor-swarm demo --loop', 'wave 3 · 9 text nodes', 'batch-4 · broadcast:true'];
  const cardTitles = zh ? ['text · 逐字', 'style · 补间', 'structure · 结构'] : ['text · typed', 'style · tweened', 'structure · moved'];
  // 每一波里十二个文本节点全部用四十几字的长句：一条要打两三秒，十二只光标同时
  // 开工、错开收工，池子里就不会出现"短句几百毫秒打完、大半光标空转"的空档。
  const bodyLong = zh
    ? [
        '这条任务由 CLI 投递，光标先描边、再淡入，邻居用 FLIP 补位，不会跳格。',
        '同一批里三张卡片各有一只光标在打，谁也不用等谁，队列一直是满的。',
        '一整页的每一层都在被同时改写：标题、副标题、色块、代码行、卡片内外。',
      ]
    : [
        'The CLI posted this one: outline, fade in, FLIP holds the neighbours still.',
        'Three cards, three cursors, one batch — nobody waits for anybody.',
        'Every layer of the page is edited at once: heading, lede, swatch, code, cards.',
      ];

  const accent = pick(['#f472b6', '#7dd3fc', '#86efac', '#f0abfc', '#fbbf24'], n);
  const accentAlt = pick(['#7dd3fc', '#86efac', '#f0abfc', '#f472b6', '#a78bfa'], n);
  const moveTo = n % 2 === 1 ? 0 : 4;

  const text = (selector, value) => ({ kind: 'text', selector, text: value, afterText: value });

  const ops = [
    text('#hero-title', pick(heroTitles, n)),
    text('#hero-lede', pick(heroLedes, n)),
    text('.bar code', pick(codeLines, n)),
    text('[data-sw-id="card-text"] .card__title', pick(cardTitles, 0 + n)),
    text('[data-sw-id="card-text"] .card__body', pick(bodyLong, 0 + n)),
    text('[data-sw-id="card-style"] .card__title', pick(cardTitles, 1 + n)),
    text('[data-sw-id="card-style"] .card__body', pick(bodyLong, 1 + n)),
    text('[data-sw-id="card-structure"] .card__title', pick(cardTitles, 2 + n)),
    text('[data-sw-id="card-structure"] .card__body', pick(bodyLong, 2 + n)),
    text('[data-sw-id="card-agent-demo"] .card__title', pick(cardTitles, 3 + n)),
    text('[data-sw-id="card-agent-demo"] .card__body', pick(bodyLong, 0 + n)),
  ];

  // One wave carries exactly as many units as the pool has cursors: the eleven
  // text nodes plus a single rotating non-text unit. Every cursor owns one unit,
  // so none of them is parked and the queue does not grow into a backlog.
  const extras = [
    { kind: 'style', selector: '.eyebrow .dot', changes: [{ prop: 'background', after: accent }] },
    { kind: 'style', selector: '#swatch', changes: [{ prop: 'background', after: accentAlt }] },
    { kind: 'style', selector: '[data-sw-id="card-text"] .card__mark', changes: [{ prop: 'background', after: accent }] },
    { kind: 'style', selector: '[data-sw-id="card-style"] .card__mark', changes: [{ prop: 'background', after: accentAlt }] },
    {
      kind: 'style',
      selector: '[data-sw-id="card-structure"] .card__mark',
      changes: [{ prop: 'background', after: accent }],
    },
    {
      kind: 'style',
      selector: '[data-sw-id="card-agent-demo"] .card__mark',
      changes: [{ prop: 'background', after: accentAlt }],
    },
    { kind: 'style', selector: '[data-sw-id="card-text"]', changes: [{ prop: 'border-color', after: accent }] },
    { kind: 'style', selector: '[data-sw-id="card-style"]', changes: [{ prop: 'border-color', after: accentAlt }] },
    { kind: 'style', selector: '[data-sw-id="card-structure"]', changes: [{ prop: 'border-color', after: accent }] },
    { kind: 'style', selector: '[data-sw-id="card-agent-demo"]', changes: [{ prop: 'border-color', after: accentAlt }] },
    {
      kind: 'move',
      selector: '[data-sw-id="card-agent-demo"]',
      fromParentSelector: '#grid',
      parentSelector: '#grid',
      index: moveTo,
    },
  ];

  // The runtime block is a layer too. With `--bridge` the demo also drives the
  // CSS 3D cube through the registered bridge targets, so the 3D section is not
  // a static screenshot while the rest of the page is being rewritten.
  if (options.bridge) {
    extras.push(
      {
        kind: 'bridge',
        selector: '#scene',
        target: 'cube-spin',
        prop: 'rotateY',
        from: n % 2 === 1 ? -24 : 180,
        to: n % 2 === 1 ? 180 : 360,
        duration: 2200,
      },
      {
        kind: 'bridge',
        selector: '#scene',
        target: 'cube-color',
        prop: 'color',
        to: accent,
        duration: 1200,
      },
    );
  }

  ops.push(extras[n % extras.length]);

  return { ops: ops.map(slowStyle) };
}

/**
 * A write into a non-DOM runtime the page registered with
 * `window.cursorSwarmBridge.register(...)` — a Three.js camera, a mesh
 * rotation, a canvas chart axis, anything.
 *
 *   bridgePayload({ selector:'#scene', target:'orbit', prop:'azimuth', to: 1.2 })
 *   bridgePayload({ target:'mesh', prop:'spin', from: 0, to: Math.PI })
 *   bridgePayload({ target:'lights', prop:'toggle', action:'call', args:['key'] })
 */
export function bridgePayload({
  selector,
  target,
  prop,
  from,
  to,
  duration,
  action,
  args,
} = {}) {
  if (!target) throw new Error('bridge needs --target <registered key>');
  if (!prop) throw new Error('bridge needs --prop <name>');
  const kind = action === 'set' || action === 'call' ? action : 'tween';
  const op = {
    kind: 'bridge',
    selector: selector || 'body',
    target,
    prop,
    action: kind,
  };
  const number = (value) => {
    if (value === undefined || value === null || value === '') return undefined;
    const n = Number(value);
    return Number.isFinite(n) ? n : String(value);
  };
  const start = number(from);
  const end = number(to);
  if (start !== undefined) op.from = start;
  if (end !== undefined) op.to = end;
  if (duration !== undefined && duration !== '') {
    const ms = Number(duration);
    if (!Number.isFinite(ms) || ms < 0) throw new Error('bridge --duration must be a number of ms');
    op.duration = Math.trunc(ms);
  }
  if (kind === 'call') {
    op.args = Array.isArray(args) ? args : args === undefined ? [] : [args];
  } else if (end === undefined) {
    throw new Error('bridge needs --to <value> unless --action call');
  }
  return { ops: [op] };
}

/**
 * How long to wait before sending the next wave: the tasks in a batch run in
 * parallel in the page, so the wave is over when its *longest* typing op lands,
 * not when the sum does. Both CLIs use this so `demo --loop` keeps the same
 * cadence whatever the copy length.
 */
export function demoDelay(payload, gap = 1200) {
  const texts = (payload?.ops ?? []).filter((op) => op.kind === 'text').map((op) => String(op.text ?? '').length);
  const longest = texts.length ? Math.max(...texts) : 0;
  // One op per cursor per wave, so the wave length is the *average* replace time
  // (erase the old copy, then type the new one). Posting on that cadence keeps a
  // short op's cursor from parking: the next unit is already queued for it.
  return Math.max(600, Number(gap) + longest * 40);
}

/**
 * A source-file edit: `before`/`after` are text contents, so the service can
 * diff them into ops itself (`buildOpsFromSource`). Either pass the strings
 * (MCP) or the two file paths (CLI).
 */
export async function filePayload({ file, before, after, beforeFile, afterFile, source = 'cli-file' }) {
  if (!file) throw new Error('file needs --file <relative source path>');
  const prev = beforeFile ? await readFile(beforeFile, 'utf8') : before;
  const next = afterFile ? await readFile(afterFile, 'utf8') : after;
  if (prev === undefined || next === undefined) {
    throw new Error('file needs --before-file/--after-file or --before/--after');
  }
  return { file, before: prev, after: next, source };
}

export function escapeHtml(value) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function sanitizeColor(value) {
  return /^(#[0-9a-f]{3,8}|rgba?\([\d\s.,%]+\)|hsla?\([\d\s.,%deg]+\))$/i.test(value.trim())
    ? value.trim()
    : '#7dd3fc';
}

