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

export const DEFAULT_SERVER = 'http://127.0.0.1:4571';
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

export function buildCardHtml({ id, title, body, accent = '#7dd3fc' }) {
  return `<article class="card card--new" data-sw-id="${escapeHtml(id)}" style="--accent: ${accent}">
  <div class="card__mark" aria-hidden="true"></div>
  <h3 class="card__title">${escapeHtml(title)}</h3>
  <p class="card__body">${escapeHtml(body)}</p>
</article>`;
}

/** The four-op script behind `npm run swarm -- demo`. */
export function demoPayload(lang) {
  const copy =
    lang === 'en'
      ? {
          title: 'Three cursors are editing this page right now',
          lede: 'Not a replay. Each character is typed by a virtual cursor in the browser.',
          cardTitle: 'A new card joins the grid',
          cardBody: 'It was requested by the CLI. The outline draws, the card fades in, FLIP keeps neighbours steady.',
        }
      : {
          title: '三个光标，正在同一块画布上协作',
          lede: '不是录屏，也不是回放。每个字都由浏览器里的虚拟光标敲进去。',
          cardTitle: '新卡片加入网格',
          cardBody: '这条任务由 CLI 投递。光标先描边再淡入，邻居用 FLIP 补位。',
        };

  return {
    ops: [
      { kind: 'text', selector: '#hero-title', text: copy.title, afterText: copy.title },
      { kind: 'text', selector: '#hero-lede', text: copy.lede, afterText: copy.lede },
      {
        kind: 'create',
        parentSelector: '#grid',
        index: 0,
        selector: '[data-sw-id="card-agent-demo"]',
        html: buildCardHtml({
          id: 'card-agent-demo',
          title: copy.cardTitle,
          body: copy.cardBody,
          accent: '#f0abfc',
        }),
      },
      { kind: 'style', selector: '#swatch', changes: [{ prop: 'background', after: '#f472b6' }] },
    ],
  };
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
