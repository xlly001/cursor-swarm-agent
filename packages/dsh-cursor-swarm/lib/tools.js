/**
 * Nine tools, one contract.
 *
 * Every definition follows the DSH tool contract: `parameters` is a per-property
 * schema map (root object is implicit and open), `output.schema` declares the
 * canonical value, `output.render` turns it into model-facing content blocks,
 * and `execute` returns only that canonical value. Nothing here talks to the
 * page directly — ops go through the local service, which owns the WebSocket.
 */
import { defineTool } from '@deepseek-ai/dsh-tools';

import { loadOps } from './ops-bridge.js';
import { baseUrl, ensureService, playgroundUrl, probeHealth } from './service.js';

const STRING_OUT = {
  schema: {
    type: 'string',
    description: 'JSON object: ok, batchId, ops, clients, broadcast, and page (the URL to watch).',
  },
  render(_args, value) {
    return [{ type: 'text', text: value }];
  },
};

/**
 * Sends one payload and normalises the reply so the model never has to guess
 * whether the browser actually saw it.
 */
async function deliver(payload, args = {}) {
  await ensureService();
  const { postApply, postViteOps } = await loadOps();
  const page = typeof args.page === 'string' && args.page.trim() ? args.page.trim() : '';
  const file = typeof args.file === 'string' && args.file.trim() ? args.file.trim() : undefined;

  const result = page
    ? await postViteOps(baseUrl(), { ...payload, page, file })
    : await postApply(baseUrl(), payload);

  return JSON.stringify(
    {
      ...result,
      page: playgroundUrl(),
      ...(result.broadcast === false
        ? {
            hint:
              'No page is attached, so nothing was animated. Ask the user to open ' +
              playgroundUrl() +
              ' (or their own page with the overlay), then call the tool again.',
          }
        : {}),
    },
    null,
    2,
  );
}

export const tools = [
  defineTool({
    name: 'swarm_page',
    description:
      'Open the cursor-swarm playground: a real local page the animated cursors can edit. ' +
      'Call this first when the user wants to see the effect, or when clients === 0. ' +
      'Returns the URL to open plus how many pages are attached right now. ' +
      '（打开/检查本地 playground 页面，其他 swarm_* 工具的效果都发生在这个页面上。）',
    parameters: {},
    output: STRING_OUT,
    async execute() {
      const info = await ensureService();
      const health = await probeHealth();
      return JSON.stringify(
        {
          url: playgroundUrl(),
          service: baseUrl(),
          started: info.started,
          clients: Number(health?.clients || 0),
          hint:
            Number(health?.clients || 0) > 0
              ? 'A page is attached; ops will animate immediately.'
              : `Open ${playgroundUrl()} in a browser first — without an attached page every op only returns broadcast:false.`,
        },
        null,
        2,
      );
    },
  }),

  defineTool({
    name: 'swarm_text',
    description:
      'Retype the text of one element character by character with a virtual cursor. ' +
      'Use it when the user should watch a copy change happen, instead of editing a file. ' +
      '（逐字改写一个元素的文字；selector 基于当前 DOM，不是源码行号。）',
    parameters: {
      selector: { type: 'string', required: true, description: 'CSS selector of the target, e.g. "#hero-title".' },
      text: { type: 'string', required: true, description: 'The complete new text.' },
      beforeText: { type: 'string', description: 'Current text, if known. Omit to let the page derive it.' },
      mode: {
        type: 'string',
        enum: ['direct', 'deep'],
        description: 'direct (default) edits the element’s own text node; deep walks into <strong>/<em>.',
      },
      page: { type: 'string', description: 'Optional page token: deliver only to that page (/vite-ops).' },
    },
    output: STRING_OUT,
    async execute(args) {
      const { textPayload } = await loadOps();
      return deliver(
        textPayload({ selector: args.selector, text: args.text, before: args.beforeText, mode: args.mode }),
        args,
      );
    },
  }),

  defineTool({
    name: 'swarm_style',
    description:
      'Tween one CSS property with a cursor, e.g. turn a swatch from blue to pink. ' +
      '（用光标改一处样式，走真实 CSS 补间。）',
    parameters: {
      selector: { type: 'string', required: true, description: 'CSS selector, e.g. "#swatch".' },
      prop: { type: 'string', required: true, description: 'CSS property name, e.g. "background" or "color".' },
      value: { type: 'string', required: true, description: 'Target value, e.g. "#f472b6".' },
      page: { type: 'string', description: 'Optional page token.' },
    },
    output: STRING_OUT,
    async execute(args) {
      const { stylePayload } = await loadOps();
      return deliver(stylePayload({ selector: args.selector, prop: args.prop, value: args.value }), args);
    },
  }),

  defineTool({
    name: 'swarm_create',
    description:
      'Insert a new card into a container: outline first, then fade in, neighbours close the gap with FLIP. ' +
      '（在父容器里插一张卡片，周围元素有补位动画。）',
    parameters: {
      parent: { type: 'string', required: true, description: 'Container selector, e.g. "#grid".' },
      title: { type: 'string', description: 'Card title. Defaults to built-in copy.' },
      body: { type: 'string', description: 'Card body. Defaults to built-in copy.' },
      id: { type: 'string', description: 'data-sw-id for later delete/move, e.g. "card-plan".' },
      accent: { type: 'string', description: 'Accent colour, default "#7dd3fc".' },
      index: { type: 'number', description: 'Insert position, default 9999 (last).' },
      lang: { type: 'string', enum: ['zh', 'en'], description: 'Language of the default copy.' },
      page: { type: 'string', description: 'Optional page token.' },
    },
    output: STRING_OUT,
    async execute(args) {
      const { cardPayload } = await loadOps();
      return deliver(
        cardPayload({
          parent: args.parent,
          title: args.title,
          body: args.body,
          id: args.id,
          accent: args.accent,
          index: args.index,
          lang: args.lang === 'en' ? 'en' : 'zh',
        }),
        args,
      );
    },
  }),

  defineTool({
    name: 'swarm_delete',
    description:
      'Remove a node: red selection first, then it leaves and its siblings reflow with FLIP. ' +
      'Parent is required because the structure lock and the reflow depend on it. ' +
      '（删除节点，父容器必填。）',
    parameters: {
      selector: { type: 'string', required: true, description: 'Selector of the node to remove.' },
      parent: { type: 'string', required: true, description: 'Selector of its parent container.' },
      page: { type: 'string', description: 'Optional page token.' },
    },
    output: STRING_OUT,
    async execute(args) {
      const { deletePayload } = await loadOps();
      return deliver(deletePayload({ selector: args.selector, parent: args.parent }), args);
    },
  }),

  defineTool({
    name: 'swarm_move',
    description:
      'Move one node to another container; both parents reflow with FLIP. ' +
      '（把一个节点挪到另一个父容器，两个父容器一起补位。）',
    parameters: {
      selector: { type: 'string', required: true, description: 'Selector of the node to move.' },
      fromParent: { type: 'string', required: true, description: 'Selector of the source container.' },
      toParent: { type: 'string', required: true, description: 'Selector of the destination container.' },
      toIndex: { type: 'number', description: 'Destination index, default 9999 (last).' },
      page: { type: 'string', description: 'Optional page token.' },
    },
    output: STRING_OUT,
    async execute(args) {
      const { movePayload } = await loadOps();
      return deliver(
        movePayload({
          selector: args.selector,
          fromParent: args.fromParent,
          toParent: args.toParent,
          toIndex: args.toIndex,
        }),
        args,
      );
    },
  }),

  defineTool({
    name: 'swarm_reorder',
    description:
      'Reorder the children of one container. List every child, in the order you want them. ' +
      '（重排子节点，必须列出父容器的全部子节点。）',
    parameters: {
      parent: { type: 'string', required: true, description: 'Container selector, e.g. "#grid".' },
      order: {
        type: 'array',
        items: { type: 'string' },
        required: true,
        description: 'Child selectors in the target order.',
      },
      page: { type: 'string', description: 'Optional page token.' },
    },
    output: STRING_OUT,
    async execute(args) {
      const { reorderPayload } = await loadOps();
      return deliver(reorderPayload({ parent: args.parent, order: args.order }), args);
    },
  }),

  defineTool({
    name: 'swarm_file',
    description:
      'Replay a source-file edit: pass the file’s before/after text and the service diffs it into ' +
      'text/structure ops itself, so the animation matches a real save. ' +
      '（把一次源码改动的 before/after 交给服务，由它 diff 成 op 再回放。）',
    parameters: {
      file: { type: 'string', required: true, description: 'Repo-relative path, e.g. "index.html".' },
      before: { type: 'string', required: true, description: 'File content before the edit.' },
      after: { type: 'string', required: true, description: 'File content after the edit.' },
      source: { type: 'string', description: 'Source label, default "dsh-file".' },
    },
    output: STRING_OUT,
    async execute(args) {
      await ensureService();
      const { filePayload, postApply } = await loadOps();
      const payload = await filePayload({
        file: args.file,
        before: args.before,
        after: args.after,
        source: typeof args.source === 'string' && args.source ? args.source : 'dsh-file',
      });
      const result = await postApply(baseUrl(), payload);
      return JSON.stringify({ ...result, page: playgroundUrl() }, null, 2);
    },
  }),

  defineTool({
    name: 'swarm_health',
    description:
      'Read the local service state: port, attached pages, recent batches. ' +
      'Use it to confirm the service is up and that a page is actually listening. ' +
      '（探活：服务在不在、有没有页面连上、最近的 batch。）',
    parameters: {},
    output: STRING_OUT,
    async execute() {
      await ensureService();
      const health = await probeHealth();
      return JSON.stringify(
        { ...health, page: playgroundUrl(), endpoint: baseUrl() },
        null,
        2,
      );
    },
  }),
];

export const toolNames = tools.map((tool) => tool.name);
