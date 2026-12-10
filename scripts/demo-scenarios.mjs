#!/usr/bin/env node
/**
 * Three one-command demo scenarios for the cursor-swarm page (no screen
 * recording: the page animates itself while you watch it).
 *
 *   node scripts/demo-scenarios.mjs A --text "做一个 AI 记账工具的落地页"
 *   node scripts/demo-scenarios.mjs B
 *   node scripts/demo-scenarios.mjs C
 *
 * Common options:
 *   --base  http://127.0.0.1:4590   local service (default 4590; SWARM_SERVER wins)
 *   --lang  zh|en                   copy language (default zh)
 *   --dry                           print the JSON payload and send nothing
 *   --reset                         A only: delete an existing #landing first
 *
 * The script only speaks the existing `POST /apply` contract: it builds a
 * `{ source, ops }` body exactly like `cli/swarm.ts` does, so the service,
 * normaliser, scheduler and overlay are untouched. Every user-visible string
 * lives in the COPY table below (zh + en, `--lang`); the script adds no ARIA
 * labels to the page, so nothing here needs client/i18n.ts.
 */
import { parseArgs } from 'node:util';

const DEFAULT_BASE = (process.env.SWARM_SERVER || 'http://127.0.0.1:4590').replace(/\/+$/, '');
const SOURCE = 'demo-scenario';

const COPY = {
  zh: {
    defaultPrompt: '做一个 AI 记账工具的落地页',
    heroTitle: (product) => (product ? `${product}：一句话，整页落地` : '一句话，整页落地'),
    heroLede: (prompt) => `需求原文：${prompt}`,
    heroEyebrow: '一句话需求 · 整页落地',
    features1Title: '需求解析',
    features1Body: '把一句话拆成 hero、功能、定价、FAQ、CTA 与页脚，顺序由模板决定。',
    features2Title: '逐段生成',
    features2Body: '12 段结构一次成型，每段标题都由光标逐字敲出。',
    features3Title: '实时落位',
    features3Body: '段落进场先画框再淡入，邻居用 FLIP 补位，不会突然跳开。',
    logosTitle: '已经被 12 个团队拿来当官网骨架',
    quote: '第一次看到需求变成页面，是光标在我眼前一个字一个字打字。',
    author: '—— 产品负责人 · 林',
    pricing1Title: '个人版',
    pricing1Price: '¥0 / 月',
    pricing1Body: '无限记账，随时导出 CSV。',
    pricing2Title: '团队版',
    pricing2Price: '¥29 / 人 / 月',
    pricing2Body: '共享账本、审批流与月度报表。',
    faq1Question: '数据存在哪里？',
    faq1Answer: '全部留在本机，不上传云端。',
    faq2Question: '能导出吗？',
    faq2Answer: 'CSV 与 PDF 一键导出。',
    ctaTitle: '把你的需求写下来，剩下的交给光标',
    ctaButton: '立即开始',
    footerNote: 'Cursor Swarm 演示 · 一条命令生成 12 段落地页',
    newItemTitle: (n) => `新增条目 ${n}`,
    newItemBody: '由 demo-scenarios.mjs C 在同一批次里插入的列表项。',
    titleRewrite: '一句话生成的落地页，正在被光标改写',
    buttonRewrite: '免费试用 30 天',
    twTitle: 'Tailwind 类名',
    twBodyBefore: 'bg-slate-800 · rounded-2xl · p-4',
    twBodyAfter: 'bg-emerald-500 · rounded-2xl · p-5 · shadow-lg',
    classBefore: 'lp-card rounded-2xl bg-slate-800 p-4 text-slate-200',
    classAfter: 'lp-card rounded-2xl bg-emerald-500 p-5 text-white shadow-lg',
    styleBefore: 'display:block;background:#1e293b;border:1px solid rgba(148,163,184,.24);border-radius:16px;padding:16px;color:#e2e8f0',
    styleAfter:
      'display:block;background:#10b981;border:1px solid rgba(134,239,172,.55);border-radius:16px;padding:20px;color:#fff;box-shadow:0 12px 28px rgba(16,185,129,.35)',
  },
  en: {
    defaultPrompt: 'Build a landing page for an AI bookkeeping app',
    heroTitle: (product) => (product ? `${product}: one sentence, a whole page` : 'One sentence, a whole page'),
    heroLede: (prompt) => `Request: ${prompt}`,
    heroEyebrow: 'One-sentence request · a full page',
    features1Title: 'Parse the request',
    features1Body: 'One sentence becomes hero, features, pricing, FAQ, CTA and footer — in template order.',
    features2Title: 'Generate section by section',
    features2Body: 'Twelve blocks land in one batch, and every headline is typed by a cursor.',
    features3Title: 'Land in place',
    features3Body: 'Each section draws its frame first, then fades in while FLIP keeps neighbours steady.',
    logosTitle: 'Already the skeleton for 12 team sites',
    quote: 'The first time I watched a request become a page, a cursor was typing it in front of me.',
    author: '— Head of product · Lin',
    pricing1Title: 'Personal',
    pricing1Price: '$0 / mo',
    pricing1Body: 'Unlimited entries, export to CSV any time.',
    pricing2Title: 'Team',
    pricing2Price: '$29 / seat / mo',
    pricing2Body: 'Shared ledger, approvals and monthly reports.',
    faq1Question: 'Where is the data stored?',
    faq1Answer: 'On this machine only. Nothing leaves for the cloud.',
    faq2Question: 'Can I export?',
    faq2Answer: 'CSV and PDF, one click each.',
    ctaTitle: 'Write the request down; the cursors do the rest',
    ctaButton: 'Start now',
    footerNote: 'Cursor Swarm demo · 12 landing sections from one command',
    newItemTitle: (n) => `Added item ${n}`,
    newItemBody: 'A list row inserted by demo-scenarios.mjs C in the same batch.',
    titleRewrite: 'A landing page from one sentence, being rewritten by cursors',
    buttonRewrite: 'Free 30-day trial',
    twTitle: 'Tailwind classes',
    twBodyBefore: 'bg-slate-800 · rounded-2xl · p-4',
    twBodyAfter: 'bg-emerald-500 · rounded-2xl · p-5 · shadow-lg',
    classBefore: 'lp-card rounded-2xl bg-slate-800 p-4 text-slate-200',
    classAfter: 'lp-card rounded-2xl bg-emerald-500 p-5 text-white shadow-lg',
    styleBefore: 'display:block;background:#1e293b;border:1px solid rgba(148,163,184,.24);border-radius:16px;padding:16px;color:#e2e8f0',
    styleAfter:
      'display:block;background:#10b981;border:1px solid rgba(134,239,172,.55);border-radius:16px;padding:20px;color:#fff;box-shadow:0 12px 28px rgba(16,185,129,.35)',
  },
};

/** Palette for the injected sections: the page ships no CSS for these nodes. */
const INK = {
  text: '#e9effc',
  muted: '#93a4c3',
  faint: '#64748b',
  line: 'rgba(148,163,184,.18)',
  card: '#0b1424',
  accent: '#7dd3fc',
};

const { values, positionals } = parseArgs({  allowPositionals: true,
  options: {
    text: { type: 'string', short: 't' },
    base: { type: 'string', short: 'b' },
    lang: { type: 'string' },
    dry: { type: 'boolean' },
    reset: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
});

const command = (positionals[0] || '').toUpperCase();
const lang = values.lang === 'en' ? 'en' : 'zh';
const base = (values.base || DEFAULT_BASE).replace(/\/+$/, '');
const copy = COPY[lang];

if (!command || command === 'HELP' || values.help) {
  printUsage();
  process.exit(command && command !== 'HELP' ? 2 : 0);
}

let payload;
try {
  if (command === 'A') payload = payloadA();
  else if (command === 'B') payload = payloadB();
  else if (command === 'C') payload = payloadC();
  else {
    console.error(`[demo] unknown scenario "${command}" (expected A, B or C)`);
    printUsage();
    process.exit(2);
  }
} catch (error) {
  console.error(`[demo] could not build scenario ${command}: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

if (values.dry) {
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  process.exit(0);
}

await send(payload);

/* ------------------------------------------------------------------ */
/* Scenario payloads                                                   */
/* ------------------------------------------------------------------ */

/** A: one sentence in, twelve landing sections out, typed section by section. */
function payloadA() {
  const prompt = (values.text || '').trim() || copy.defaultPrompt;
  const product = extractProduct(prompt);
  const ops = [];

  if (values.reset) {
    // First run has no container: the delete settles as `failed` and the rest
    // still runs. The doc calls that out; reloading the page is the clean reset.
    ops.push({
      id: 'a-reset-landing',
      kind: 'delete',
      order: 0,
      selector: '[data-sw-id="landing"]',
      parentSelector: 'main',
    });
  }

  const firstOrder = values.reset ? 10 : 0;
  ops.push({
    id: 'a-landing',
    kind: 'create',
    order: firstOrder,
    parentSelector: 'main',
    index: 3,
    selector: '[data-sw-id="landing"]',
    html: landingHtml(),
  });

  let previous = 'a-landing';
  let order = firstOrder + 10;
  const sections = sectionPlan(copy, prompt, product);

  sections.forEach((section, index) => {
    const createId = `a-create-${section.slug}`;
    ops.push({
      id: createId,
      kind: 'create',
      order,
      parentSelector: '[data-sw-id="landing"]',
      index,
      selector: `[data-sw-id="lp-${section.slug}"]`,
      html: section.html,
      deps: [previous],
    });
    previous = createId;

    section.texts.forEach((text, slot) => {
      ops.push({
        id: `a-text-${section.slug}-${text.key}`,
        kind: 'text',
        order: 200 + index * 10 + slot,
        selector: `[data-sw-id="${text.swid}"]`,
        afterText: text.text,
        deps: [createId],
      });
    });
    order += 10;
  });

  return { source: SOURCE, ops };
}

/** B: title copy, button copy, inline card color, one Tailwind-style class. */
function payloadB() {
  const panel = '.panel__copy';
  return {
    source: SOURCE,
    ops: [
      {
        id: 'b-stage',
        kind: 'create',
        order: 0,
        parentSelector: panel,
        index: 3,
        selector: '[data-sw-id="lp-stage"]',
        html: stageHtml(),
      },
      {
        id: 'b-cta-text',
        kind: 'text',
        order: 10,
        selector: '[data-sw-id="lp-page-cta"]',
        afterText: copy.buttonRewrite,
        deps: ['b-stage'],
      },
      {
        id: 'b-title-text',
        kind: 'text',
        order: 20,
        selector: '#hero-title',
        afterText: copy.titleRewrite,
      },
      {
        id: 'b-card-color',
        kind: 'style',
        order: 30,
        selector: '[data-sw-id="card-text"]',
        changes: [{ prop: 'background', before: '', after: '#14352b' }],
      },
      // No attribute-level op exists in the engine (parallel module 06 owns
      // that), so the class step is "delete the old card, insert the new one".
      // The two nodes use different data-sw-ids on purpose: `normalizeOps`
      // adds "wait for the create of any selector you touch" deps, so a
      // delete + create on the *same* selector would reference each other and
      // both stay queued forever.
      {
        id: 'b-class-old',
        kind: 'delete',
        order: 40,
        selector: '[data-sw-id="lp-tw-old"]',
        parentSelector: '[data-sw-id="lp-stage"]',
        deps: ['b-stage'],
      },
      {
        id: 'b-class-new',
        kind: 'create',
        order: 50,
        parentSelector: '[data-sw-id="lp-stage"]',
        index: 1,
        selector: '[data-sw-id="lp-tw-card"]',
        html: twCardHtml('lp-tw-card', copy.classAfter, copy.styleAfter, copy.twBodyAfter),
        deps: ['b-class-old'],
      },
    ],
  };
}

/** C: add three rows, delete one, move one, reorder once (the card grid). */
function payloadC() {
  const grid = '[data-sw-id="grid"]';
  const ops = [];

  [1, 2, 3].forEach((n) => {
    ops.push({
      id: `c-create-${n}`,
      kind: 'create',
      order: (n - 1) * 10,
      parentSelector: grid,
      index: 3 + n,
      selector: `[data-sw-id="lp-item-${n}"]`,
      html: itemHtml(n, copy),
      // Chain the inserts so the visible story stays "add 3 → delete → move →
      // reorder": the parent lock alone serialises them but does not pick the
      // order, and a demo that shows delete before item 3 lands reads wrong.
      deps: n === 1 ? [] : [`c-create-${n - 1}`],
    });
  });

  ops.push({
    id: 'c-delete-2',
    kind: 'delete',
    order: 40,
    selector: '[data-sw-id="lp-item-2"]',
    parentSelector: grid,
    deps: ['c-create-3'],
  });

  ops.push({
    id: 'c-move-1',
    kind: 'move',
    order: 50,
    selector: '[data-sw-id="lp-item-1"]',
    fromParentSelector: grid,
    parentSelector: '.panel',
    index: 1,
    deps: ['c-delete-2'],
  });

  ops.push({
    id: 'c-reorder',
    kind: 'reorder',
    order: 60,
    parentSelector: grid,
    items: ['card-schedule', 'card-text', 'card-ops', 'card-structure', 'lp-item-3'].map(
      (id) => `[data-sw-id="${id}"]`,
    ),
    deps: ['c-delete-2', 'c-move-1'],
  });

  return { source: SOURCE, ops };
}

/* ------------------------------------------------------------------ */
/* HTML builders (inline styles only: the page ships no CSS for these)  */
/* ------------------------------------------------------------------ */

function landingHtml() {
  return `<div id="landing" data-sw-id="landing" data-lp-landing="true" style="margin-top:24px;border:1px solid ${INK.line};border-radius:18px;overflow:hidden;background:#08101f"></div>`;
}

function section(slug, inner, extra = '') {
  return `<section data-lp-section="${slug}" data-sw-id="lp-${slug}" style="padding:26px 30px;border-bottom:1px solid ${INK.line};background:${INK.card};${extra}">${inner}</section>`;
}

function sectionPlan(copy, prompt, product) {
  const h1 = `margin:0 0 12px;font-size:30px;line-height:1.25;letter-spacing:-.01em;color:${INK.text}`;
  const h2 = `margin:0 0 14px;font-size:22px;line-height:1.3;color:${INK.text}`;
  const h3 = `margin:0 0 8px;font-size:17px;line-height:1.4;color:${INK.text}`;
  const h4 = `margin:0 0 6px;font-size:15px;line-height:1.4;color:${INK.text}`;
  const body = `margin:0;font-size:14px;line-height:1.7;color:${INK.muted}`;

  return [
    {
      slug: 'hero',
      html: section(
        'hero',
        `<p style="margin:0 0 10px;font-size:11px;letter-spacing:.16em;text-transform:uppercase;color:${INK.accent}">${esc(
          copy.heroEyebrow,
        )}</p>
  <h1 data-sw-id="lp-hero-title" style="${h1}"></h1>
  <p data-sw-id="lp-hero-lede" style="${body}"></p>`,
        'padding:36px 32px;background:linear-gradient(135deg,#0b1a33,#0a1120)',
      ),
      texts: [
        { key: 'title', swid: 'lp-hero-title', text: copy.heroTitle(product) },
        { key: 'lede', swid: 'lp-hero-lede', text: copy.heroLede(prompt) },
      ],
    },
    featureSection('features-1', copy.features1Title, copy.features1Body, h3, body),
    featureSection('features-2', copy.features2Title, copy.features2Body, h3, body),
    featureSection('features-3', copy.features3Title, copy.features3Body, h3, body),
    {
      slug: 'logos',
      html: section(
        'logos',
        `<h3 data-sw-id="lp-logos-title" style="${h3}"></h3>
  <div aria-hidden="true" style="display:flex;gap:14px;margin-top:14px">${'<span style="display:block;width:96px;height:24px;border-radius:8px;background:#132038"></span>'.repeat(
          4,
        )}</div>`,
      ),
      texts: [{ key: 'title', swid: 'lp-logos-title', text: copy.logosTitle }],
    },
    {
      slug: 'testimonial',
      html: section(
        'testimonial',
        `<blockquote data-sw-id="lp-quote" style="margin:0;font-size:18px;line-height:1.6;color:${INK.text}"></blockquote>
  <cite data-sw-id="lp-author" style="display:block;margin-top:10px;font-style:normal;font-size:12px;color:${INK.muted}"></cite>`,
      ),
      texts: [
        { key: 'quote', swid: 'lp-quote', text: copy.quote },
        { key: 'author', swid: 'lp-author', text: copy.author },
      ],
    },
    pricingSection('pricing-1', copy.pricing1Title, copy.pricing1Price, copy.pricing1Body, h3, body),
    pricingSection('pricing-2', copy.pricing2Title, copy.pricing2Price, copy.pricing2Body, h3, body),
    faqSection('faq-1', copy.faq1Question, copy.faq1Answer, h4, body),
    faqSection('faq-2', copy.faq2Question, copy.faq2Answer, h4, body),
    {
      slug: 'cta',
      html: section(
        'cta',
        `<h2 data-sw-id="lp-cta-title" style="${h2}"></h2>
  <a data-sw-id="lp-cta-button" role="button" style="display:inline-block;margin-top:6px;padding:10px 20px;border-radius:999px;background:${INK.accent};color:#052030;font:700 14px/1.2 'Segoe UI',sans-serif;text-decoration:none"></a>`,
        'text-align:center;background:linear-gradient(135deg,#0a1a2c,#0d1424)',
      ),
      texts: [
        { key: 'title', swid: 'lp-cta-title', text: copy.ctaTitle },
        { key: 'button', swid: 'lp-cta-button', text: copy.ctaButton },
      ],
    },
    {
      slug: 'footer',
      html: section(
        'footer',
        `<span data-sw-id="lp-footer-note" style="font-size:12px;color:${INK.faint}"></span>`,
        'padding:18px 30px;background:#070d18',
      ),
      texts: [{ key: 'note', swid: 'lp-footer-note', text: copy.footerNote }],
    },
  ];
}

function featureSection(slug, title, text, h3, body) {
  return {
    slug,
    html: section(
      slug,
      `<h3 data-sw-id="lp-${slug}-title" style="${h3}"></h3>
  <p data-sw-id="lp-${slug}-body" style="${body}"></p>`,
    ),
    texts: [
      { key: 'title', swid: `lp-${slug}-title`, text: title },
      { key: 'body', swid: `lp-${slug}-body`, text },
    ],
  };
}

function pricingSection(slug, title, price, text, h3, body) {
  return {
    slug,
    html: section(
      slug,
      `<div style="display:flex;align-items:baseline;gap:10px">
  <h3 data-sw-id="lp-${slug}-title" style="${h3}"></h3>
  <strong style="font-size:24px;color:${INK.accent}">${esc(price)}</strong>
</div>
  <p data-sw-id="lp-${slug}-body" style="${body}"></p>`,
      'background:#0a1526',
    ),
    texts: [
      { key: 'title', swid: `lp-${slug}-title`, text: title },
      { key: 'body', swid: `lp-${slug}-body`, text },
    ],
  };
}

function faqSection(slug, question, answer, h4, body) {
  return {
    slug,
    html: section(
      slug,
      `<h4 data-sw-id="lp-${slug}-q" style="${h4}"></h4>
  <p data-sw-id="lp-${slug}-a" style="${body}"></p>`,
    ),
    texts: [
      { key: 'question', swid: `lp-${slug}-q`, text: question },
      { key: 'answer', swid: `lp-${slug}-a`, text: answer },
    ],
  };
}

function stageHtml() {
  return `<div data-sw-id="lp-stage" style="display:flex;flex-direction:column;gap:12px;margin-top:14px">
  <a data-sw-id="lp-page-cta" role="button" style="display:inline-block;align-self:flex-start;padding:10px 18px;border-radius:999px;background:#0ea5e9;color:#fff;font:700 13px/1.2 'Segoe UI',sans-serif;text-decoration:none"></a>
  ${twCardHtml('lp-tw-old', copy.classBefore, copy.styleBefore, copy.twBodyBefore)}
</div>`;
}

function twCardHtml(id, className, style, body) {
  return `<div data-sw-id="${id}" class="${esc(className)}" style="${style}">
  <strong style="display:block;font-size:13px;margin-bottom:4px">${esc(copy.twTitle)}</strong>
  <span style="font-size:12px;line-height:1.5">${esc(body)}</span>
</div>`;
}

function itemHtml(n, copy) {
  return `<article class="card card--new" data-sw-id="lp-item-${n}" style="--accent:#34d399">
  <span class="card__index">${String(n + 4).padStart(2, '0')}</span>
  <div class="card__mark" aria-hidden="true"></div>
  <h3 class="card__title">${esc(copy.newItemTitle(n))}</h3>
  <p class="card__body">${esc(copy.newItemBody)}</p>
</article>`;
}

/* ------------------------------------------------------------------ */
/* Transport + helpers                                                 */
/* ------------------------------------------------------------------ */

async function send(body) {
  let response;
  try {
    response = await fetch(`${base}/apply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (error) {
    console.error(`[demo] cannot reach ${base} (${error instanceof Error ? error.message : String(error)})`);
    console.error('[demo] start the service first: SWARM_PORT=4590 npx tsx server/index.ts');
    process.exit(1);
  }

  const text = await response.text();
  if (!response.ok) {
    console.error(`[demo] ${response.status}: ${text}`);
    process.exit(1);
  }

  let result = {};
  try {
    result = JSON.parse(text) || {};
  } catch {
    result = {};
  }
  console.log(`[demo] ${command} · ${body.ops.length} op(s) · base ${base}`);
  console.log(
    `OK ${result.batchId || ''} · ${result.ops ?? 0} op(s) · ${
      result.broadcast ? `${result.clients} browser(s)` : 'no browser attached'
    }`,
  );
  if (!result.broadcast) {
    console.log(`Open http://127.0.0.1:5190 (with ?swarmWs=ws://127.0.0.1:${new URL(base).port}/ws) first, then run this again.`);
  }
}

/** "做一个 AI 记账工具的落地页" → "AI 记账工具" (used only for the hero title). */
function extractProduct(text) {
  const cleaned = text
    .replace(/^(帮我|请|麻烦)?\s*(做|生成|写|搭|画)\s*(一个|一张|个|套)?\s*/u, '')
    .replace(/(的)?\s*(落地页|官网|主页|首页|页面|网站)\s*(吧)?$/u, '')
    .trim();
  return cleaned.length >= 2 && cleaned.length <= 24 ? cleaned : null;
}

function esc(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function printUsage() {
  console.log(`
cursor-swarm demo scenarios

  node scripts/demo-scenarios.mjs A --text "做一个 AI 记账工具的落地页"
  node scripts/demo-scenarios.mjs B
  node scripts/demo-scenarios.mjs C

Options:
  --text, -t <sentence>   A only: the one sentence the landing page is built from
  --base, -b <url>        local service (default ${DEFAULT_BASE})
  --lang <zh|en>          copy language (default zh)
  --dry                   print the JSON payload, send nothing
  --reset                 A only: delete an existing #landing before rebuilding

Page: http://127.0.0.1:5190/?swarmWs=ws://127.0.0.1:4590/ws
`);
}
