#!/usr/bin/env node
/**
 * cursor-swarm MCP server — stdio transport, hand-written JSON-RPC 2.0.
 *
 *   node mcp/server.mjs                 # SWARM_SERVER=http://127.0.0.1:4587
 *   node mcp/server.mjs --server http://127.0.0.1:4587
 *
 * Zero dependencies on purpose: `node:readline` + `fetch`, no SDK. Every tool
 * is a thin wrapper over the payload builders in `cli/ops.mjs`, so MCP, the CLI
 * and the Vite plugin all produce the same batches on the wire. Nothing is
 * re-implemented here; the service (`POST /apply`, `POST /vite-ops`) and the
 * page overlay still do the actual work.
 *
 * stdout carries protocol frames only. Diagnostics go to stderr.
 */
import { createInterface } from 'node:readline';
import {
  bridgePayload,
  cardPayload,
  deletePayload,
  filePayload,
  getHealth,
  movePayload,
  postApply,
  postViteOps,
  reorderPayload,
  resolveServer,
  stylePayload,
  textPayload,
} from '../cli/ops.mjs';

const NAME = 'cursor-swarm';
const VERSION = '0.1.0';
const DEFAULT_PROTOCOL = '2024-11-05';

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  process.stderr.write(`cursor-swarm MCP server (stdio)\n\n  node mcp/server.mjs [--server <url>]\n\n  SWARM_SERVER  default http://127.0.0.1:4587\n`);
  process.exit(0);
}
const serverFlagIndex = argv.indexOf('--server');
const SERVER = resolveServer(
  serverFlagIndex >= 0 ? argv[serverFlagIndex + 1] : undefined,
);

const INSTRUCTIONS = [
  'The local cursor-swarm service must be running before any tool is called',
  '(start it with "node scripts/serve.mjs", which prints the service and demo URLs).',
  'Tools replay edits through animated cursors on the attached browser page;',
  'the returned batchId can be matched against GET /health · recentBatches.',
].join(' ');

/* ------------------------------------------------------------------ */
/* Tools                                                              */
/* ------------------------------------------------------------------ */

/**
 * `/apply` reaches every attached page; `page` switches the same ops to
 * `/vite-ops`, which only fans them out to the page that reported that token
 * (several apps can share one service).
 */
async function deliver(payload, args = {}) {
  const page = typeof args.page === 'string' && args.page.trim() ? args.page.trim() : '';
  const file = typeof args.file === 'string' && args.file.trim() ? args.file.trim() : undefined;
  if (page) return postViteOps(SERVER, { ...payload, page, file });
  return postApply(SERVER, payload);
}

/**
 * Tool annotations — the MCP `tool.annotations` block.
 *
 * Hosts read these *before* calling: they decide whether to ask the user first,
 * whether a call is safe to retry, and whether the tool reaches outside the
 * session. All four hints are mandatory and must be explicit booleans, so
 * `defineTool` refuses a tool that fills in only some of them.
 *
 * The rule the table follows:
 *   readOnlyHint     true only for `swarm_health`, which issues `GET /health`
 *                    and never posts a batch.
 *   destructiveHint  true when a call replaces or removes page content the page
 *                    cannot bring back on its own — rewritten text, overwritten
 *                    CSS values, deleted / moved / reordered nodes, a replayed
 *                    file diff, and bridge writes (`action: "call"` can run any
 *                    page method, reset included). false only for
 *                    `swarm_create`, which is purely additive.
 *   idempotentHint   false when repeating the call changes the outcome:
 *                    `swarm_create` inserts another card every time, and
 *                    `swarm_bridge` may invoke a non-idempotent page method.
 *                    The rest converge on the same final state.
 *   openWorldHint    false everywhere: every tool talks to the local service on
 *                    127.0.0.1 and the page attached to it, nothing else.
 */
const HINTS = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'];

function defineTool(tool) {
  for (const hint of HINTS) {
    if (typeof tool.annotations?.[hint] !== 'boolean') {
      throw new Error(`tool "${tool.name}" must declare a boolean annotations.${hint}`);
    }
  }
  return tool;
}

const TOOLS = [
  defineTool({
    name: 'swarm_text',
    title: 'Type text into an element',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    description:
      '逐字改写一个元素的文字（typewriter text edit）。返回 batchId；文字由浏览器里的虚拟光标敲入。',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: '目标元素选择器，例如 "#hero-title"。' },
        text: { type: 'string', description: '改写后的完整文字。' },
        beforeText: { type: 'string', description: '可选：当前文字，留空由页面临场推导。' },
        mode: {
          type: 'string',
          enum: ['direct', 'deep'],
          description:
            'direct（默认）只动元素自身的直接文本节点；deep 会穿过 <strong>/<em> 等行内子节点。',
        },
        page: { type: 'string', description: '可选：只发给该 page token 的页面（走 /vite-ops）。' },
      },
      required: ['selector', 'text'],
    },
    async run(args) {
      return deliver(
        textPayload({ selector: args.selector, text: args.text, before: args.beforeText, mode: args.mode }),
        args,
      );
    },
  }),
  defineTool({
    name: 'swarm_style',
    title: 'Animate a CSS property',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    description: '用光标改一处样式（style tween），例如把色块背景从蓝改成粉。',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: '目标元素选择器，例如 "#swatch"。' },
        prop: { type: 'string', description: 'CSS 属性名，例如 "background" 或 "color"。' },
        value: { type: 'string', description: '目标值，例如 "#f472b6"。' },
        page: { type: 'string', description: '可选：只发给该 page token 的页面（走 /vite-ops）。' },
      },
      required: ['selector', 'prop', 'value'],
    },
    async run(args) {
      return deliver(stylePayload({ selector: args.selector, prop: args.prop, value: args.value }), args);
    },
  }),
  defineTool({
    name: 'swarm_create',
    title: 'Insert a card',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    description: '在某个父容器里插入一张新卡片（描边 → 淡入，邻居 FLIP 补位）。',
    inputSchema: {
      type: 'object',
      properties: {
        parent: { type: 'string', description: '父容器选择器，例如 "#grid"。' },
        title: { type: 'string', description: '可选：卡片标题，默认走内置文案。' },
        body: { type: 'string', description: '可选：卡片正文，默认走内置文案。' },
        id: { type: 'string', description: '可选：data-sw-id，便于后续 delete/move 定位。' },
        accent: { type: 'string', description: '可选：强调色，默认 "#7dd3fc"。' },
        index: { type: 'number', description: '可选：插入位置下标，默认排到末位（9999）。' },
        lang: { type: 'string', enum: ['zh', 'en'], description: '可选：默认文案语言，默认 zh。' },
        page: { type: 'string', description: '可选：只发给该 page token 的页面（走 /vite-ops）。' },
      },
      required: ['parent'],
    },
    async run(args) {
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
    title: 'Remove a node',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    description: '删除一个节点（先红色选中再退场，兄弟节点 FLIP 补位）。父容器必须给出。',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: '要删除的节点选择器。' },
        parent: { type: 'string', description: '它的父容器选择器（FLIP 与结构锁依赖它）。' },
        page: { type: 'string', description: '可选：只发给该 page token 的页面（走 /vite-ops）。' },
      },
      required: ['selector', 'parent'],
    },
    async run(args) {
      return deliver(deletePayload({ selector: args.selector, parent: args.parent }), args);
    },
  }),
  defineTool({
    name: 'swarm_move',
    title: 'Move a node across parents',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    description: '把节点移动到另一个父容器（同一个 DOM 元素保留，两个父节点一起 FLIP 补位）。',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: '要移动的节点选择器。' },
        fromParent: { type: 'string', description: '来源父容器选择器。' },
        toParent: { type: 'string', description: '目标父容器选择器。' },
        toIndex: { type: 'number', description: '可选：目标位置下标，默认 9999（末位）。' },
        page: { type: 'string', description: '可选：只发给该 page token 的页面（走 /vite-ops）。' },
      },
      required: ['selector', 'fromParent', 'toParent'],
    },
    async run(args) {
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
    title: 'Reorder children',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    description: '按给定顺序重排某个父容器的子节点；必须列出该父容器的全部子节点选择器。',
    inputSchema: {
      type: 'object',
      properties: {
        parent: { type: 'string', description: '父容器选择器，例如 "#grid"。' },
        order: {
          anyOf: [
            { type: 'array', items: { type: 'string' }, description: '子节点选择器数组，按目标顺序排列。' },
            { type: 'string', description: '或用逗号分隔的选择器字符串。' },
          ],
          description: '目标顺序：要么是数组，要么是 "a,b,c"。',
        },
        page: { type: 'string', description: '可选：只发给该 page token 的页面（走 /vite-ops）。' },
      },
      required: ['parent', 'order'],
    },
    async run(args) {
      return deliver(reorderPayload({ parent: args.parent, order: args.order }), args);
    },
  }),
  defineTool({
    name: 'swarm_file',
    title: 'Replay a source-file diff',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    description:
      '把一次源码改动（before/after 文本）交给服务，由服务自己 diff 成文本/结构 op 再回放。',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: '仓库内相对路径，例如 "index.html"。' },
        before: { type: 'string', description: '改动前的文件内容。' },
        after: { type: 'string', description: '改动后的文件内容。' },
        source: { type: 'string', description: '可选：来源标签，默认 "mcp-file"。' },
      },
      required: ['file', 'before', 'after'],
    },
    async run(args) {
      const payload = await filePayload({
        file: args.file,
        before: args.before,
        after: args.after,
        source: typeof args.source === 'string' && args.source ? args.source : 'mcp-file',
      });
      return postApply(SERVER, payload);
    },
  }),
  defineTool({
    name: 'swarm_bridge',
    title: 'Drive a non-DOM runtime (Three.js / canvas)',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    description:
      '驱动页面自己注册的非 DOM 属性（Three.js 相机 / 网格旋转 / 材质颜色 / canvas 图表等）：光标飞到画布上按住拖动，数值在页面里实时补间。页面需先调用 window.cursorSwarmBridge.register({ 目标名: { element, set, get?, call? } })。',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: '页面注册的目标名，例如 "orbit" 或 "mesh-spin"。' },
        prop: { type: 'string', description: '属性名；action=call 时是方法名。' },
        selector: { type: 'string', description: '可选：光标站位的 DOM 锚点，通常是画布，例如 "#scene"。' },
        from: { description: '可选：起始值（数字或 #rrggbb）；省略时用目标的 get() 读取。' },
        to: { description: '结束值（数字或 #rrggbb）；action=call 时不需要。' },
        duration: { type: 'number', description: '补间毫秒数，默认 900；0 表示瞬时写入。' },
        action: {
          type: 'string',
          enum: ['tween', 'set', 'call'],
          description: 'tween（默认）补间；set 直接写一次；call 调用页面方法。',
        },
        args: { type: 'array', description: 'action=call 时传给页面方法的参数。', items: {} },
        page: { type: 'string', description: '可选：只发给该 page token 的页面（走 /vite-ops）。' },
      },
      required: ['target', 'prop'],
    },
    async run(args) {
      return deliver(
        bridgePayload({
          selector: args.selector,
          target: args.target,
          prop: args.prop,
          from: args.from,
          to: args.to,
          duration: args.duration,
          action: args.action,
          args: args.args,
        }),
        args,
      );
    },
  }),
  defineTool({
    name: 'swarm_health',
    title: 'Service health',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    description: '读取本地服务状态（ok / 端口 / 已连接页面数 / 最近的 batch 记录），用它确认服务是否就绪。',
    inputSchema: { type: 'object', properties: {} },
    async run() {
      return getHealth(SERVER);
    },
  }),
];

const TOOL_INDEX = new Map(TOOLS.map((tool) => [tool.name, tool]));

/* ------------------------------------------------------------------ */
/* JSON-RPC plumbing                                                   */
/* ------------------------------------------------------------------ */

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

function write(frame) {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}

function ok(id, result) {
  write({ jsonrpc: '2.0', id, result });
}

function fail(id, code, message, data) {
  write({ jsonrpc: '2.0', id, error: data === undefined ? { code, message } : { code, message, data } });
}

function toolText(value) {
  return {
    content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    isError: false,
  };
}

function toolError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return { content: [{ type: 'text', text: `error: ${message}` }], isError: true };
}

async function callTool(params) {
  const name = params && typeof params.name === 'string' ? params.name : '';
  const tool = TOOL_INDEX.get(name);
  if (!tool) throw { code: -32602, message: `unknown tool: ${name || '(empty)'}` };
  const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
  try {
    const data = await tool.run(args);
    return toolText(Object.assign({ ok: true, tool: name, server: SERVER }, data));
  } catch (error) {
    // A tool failure is a *result*, not a protocol error: the client keeps the
    // session and shows the message to the model.
    return toolError(error);
  }
}

rl.on('line', (line) => {
  const raw = line.trim();
  if (!raw) return;
  let message;
  try {
    message = JSON.parse(raw);
  } catch {
    fail(null, -32700, 'Parse error');
    return;
  }
  void dispatch(message);
});

async function dispatch(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    fail(null, -32600, 'Invalid request');
    return;
  }
  const id = message.id === undefined ? null : message.id;
  const isNotification = message.id === undefined;
  const method = typeof message.method === 'string' ? message.method : '';

  if (!method) {
    fail(id, -32600, 'Invalid request');
    return;
  }

  // Notifications never get a response, whatever happens inside.
  if (isNotification) {
    if (method === 'notifications/initialized' || method === 'initialized' || method === 'notifications/cancelled') {
      return;
    }
    return;
  }

  try {
    if (method === 'initialize') {
      const params = message.params || {};
      ok(id, {
        protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : DEFAULT_PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: NAME, version: VERSION },
        instructions: INSTRUCTIONS,
      });
      return;
    }
    if (method === 'ping') {
      ok(id, {});
      return;
    }
    if (method === 'tools/list') {
      ok(id, {
        tools: TOOLS.map(({ name, title, description, inputSchema, annotations }) => ({
          name,
          title,
          description,
          inputSchema,
          annotations,
        })),
      });
      return;
    }
    if (method === 'tools/call') {
      ok(id, await callTool(message.params));
      return;
    }
    fail(id, -32601, `Method not found: ${method}`);
  } catch (error) {
    if (error && typeof error.code === 'number') {
      fail(id, error.code, error.message);
      return;
    }
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[cursor-swarm mcp] ${method} failed: ${detail}\n`);
    fail(id, -32603, `Internal error: ${detail}`);
  }
}

function shutdown(code = 0) {
  try {
    rl.close();
  } catch {
    // already closed
  }
  process.exit(code);
}

rl.on('close', () => shutdown(0));
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

process.stderr.write(`[cursor-swarm mcp] stdio ready · service ${SERVER}\n`);
