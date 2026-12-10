#!/usr/bin/env node
/**
 * Smallest possible producer: three ops, one HTTP batch each.
 *
 *   node examples/basic/run.mjs
 *
 * Requires the local service to be running (see examples/basic/README.md).
 * Prints one batchId per op; with no page attached the service still accepts
 * the batch and answers `broadcast: false`.
 */
const base = (process.env.SWARM_SERVER || 'http://127.0.0.1:4588').replace(/\/+$/, '');
const pageUrl = process.env.EXAMPLE_PAGE || 'http://127.0.0.1:5188';

const ops = [
  {
    label: 'text',
    body: {
      source: 'examples-basic',
      ops: [
        {
          kind: 'text',
          selector: '#ex-title',
          beforeText: '最小接入示例 / Minimal integration',
          afterText: '这些字是光标一个个敲出来的',
        },
      ],
    },
  },
  {
    label: 'style',
    body: {
      source: 'examples-basic',
      ops: [
        {
          kind: 'style',
          selector: '#ex-badge',
          changes: [
            { prop: 'background', before: '#1a2340', after: '#7dd3fc' },
            { prop: 'color', before: '#7dd3fc', after: '#0b1020' },
            { prop: 'border-color', before: '#27314d', after: '#7dd3fc' },
          ],
        },
      ],
    },
  },
  {
    label: 'create',
    body: {
      source: 'examples-basic',
      ops: [
        {
          kind: 'create',
          parentSelector: '#ex-list',
          index: 0,
          selector: '#ex-card-3',
          html:
            '<article class="ex-card" id="ex-card-3">' +
            '<h2>create</h2>' +
            '<p>新节点由光标在父容器里插入 / a new node inserted by a cursor.</p>' +
            '</article>',
        },
      ],
    },
  },
];

async function main() {
  let health;
  try {
    const response = await fetch(`${base}/health`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    health = await response.json();
  } catch (error) {
    console.error(`[examples/basic] 服务不可达 / service unreachable: ${base}`);
    console.error(`[examples/basic] 先启动：$env:SWARM_PORT="4588"; npm run server`);
    console.error(`[examples/basic] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }

  console.log(
    `[examples/basic] service ${base} · clients ${health.clients ?? 0} · uptime ${Math.round((health.uptimeMs ?? 0) / 1000)}s`,
  );
  if (!health.clients) console.log(`[examples/basic] 没有页面在线，批次仍会被受理；打开 ${pageUrl} 可看到回放。`);

  const batchIds = [];
  for (const [index, op] of ops.entries()) {
    const response = await fetch(`${base}/apply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(op.body),
    });
    const text = await response.text();
    if (!response.ok) {
      console.error(`[${index + 1}/3] ${op.label} failed · ${response.status}: ${text}`);
      process.exit(1);
    }
    const result = JSON.parse(text);
    batchIds.push(result.batchId);
    console.log(
      `[${index + 1}/3] ${op.label.padEnd(6)} → ${result.batchId} · ${result.ops} op(s) · ` +
        (result.broadcast ? `${result.clients} browser(s)` : 'no browser attached'),
    );
  }

  console.log(`\n[examples/basic] 3 batchIds: ${batchIds.join(' ')}`);
  console.log(`[examples/basic] 页面 / page: ${pageUrl}`);
}

main().catch((error) => {
  console.error(`[examples/basic] ${error instanceof Error ? error.stack : String(error)}`);
  process.exit(1);
});
