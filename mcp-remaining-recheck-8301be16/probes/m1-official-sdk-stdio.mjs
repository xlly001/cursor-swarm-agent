import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { z } from 'zod';
import { startTestServer, waitFor } from '/tmp/skydive-mcp-followup/m1/tests/helpers/m1.mjs';

const token = process.argv.includes('--token') ? 'sdk-token' : null;
const server = await startTestServer({ confirmTimeoutMs: 6000, actionLatencyMs: 0, ...(token ? { token } : {}) });
const client = new Client({ name: 'm1-official-sdk-probe', version: '1' }, { capabilities: {} });
let received = null;
try {
  client.setRequestHandler(
    z.object({ method: z.literal('confirm/request'), params: z.object({ confirmId: z.string() }).passthrough() }),
    async (request) => {
      received = request;
      return { approved: true, source: 'official_sdk_m1_probe' };
    }
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['/tmp/skydive-mcp-followup/m1/bin/wordspirit-mcp.mjs', '--url', server.base, ...(token ? ['--token', token] : [])],
    stderr: 'pipe'
  });
  await client.connect(transport);
  const result = await client.callTool({ name: 'action_enqueue', arguments: { type: 'file.delete', params: { path: '/tmp/m1-official-sdk.txt' } } });
  const text = result.content?.find((item) => item.type === 'text')?.text ?? '';
  for (let i = 0; i < 150 && !received; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  console.log('RECEIVED', received ? JSON.stringify({ method: received.method, hasId: received.id !== undefined, confirmId: received.params.confirmId }) : 'null');
  console.log('TEXT_HAS_REAL_CFM', /cfm_(?!redacted\[?)[A-Za-z0-9_-]{8,}/.test(text));
  if (received && token) {
    await waitFor(() => server.server.service.queue.list().some((action) => action.status === 'succeeded'), { label: 'SDK approved', timeoutMs: 3000 });
    console.log('ACTION', 'succeeded');
  } else {
    console.log('ACTION', JSON.stringify(server.server.service.queue.list().map((action) => action.status)));
  }
} catch (err) {
  console.log('ERROR', err.name, err.message);
  process.exitCode = 1;
} finally {
  await client.close().catch(() => {});
  await server.close();
}
