import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { startTestServer, waitFor } from '/tmp/skydive-mcp-baseline-8301be16/m1/tests/helpers/m1.mjs';

const server = await startTestServer({ confirmTimeoutMs: 3000, actionLatencyMs: 0 });
const child = spawn(process.execPath, ['/tmp/skydive-mcp-baseline-8301be16/m1/bin/wordspirit-mcp.mjs', '--url', server.base], { stdio: ['pipe', 'pipe', 'pipe'] });
const messages = [];
createInterface({ input: child.stdout }).on('line', (line) => messages.push(JSON.parse(line)));
const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
const waitForMessage = async (predicate, timeoutMs = 1500) => {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const found = messages.find(predicate);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return null;
};
try {
  send({ jsonrpc: '2.0', id: 'init', method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } });
  await waitForMessage((m) => m.id === 'init');
  send({ jsonrpc: '2.0', id: 'enqueue', method: 'tools/call', params: { name: 'action_enqueue', arguments: { type: 'file.delete', params: { path: '/tmp/m1-baseline.txt' } } } });
  const enqueue = await waitForMessage((m) => m.id === 'enqueue');
  const request = await waitForMessage((m) => m.method === 'confirm/request' && m.id !== undefined);
  const text = enqueue?.result?.content?.[0]?.text ?? '';
  console.log(JSON.stringify({
    receivedStandardRequest: Boolean(request),
    textHasRealConfirmId: /cfm_(?!redacted)[A-Za-z0-9_-]{8,}/.test(text),
    structuredConfirmId: enqueue?.result?.structuredContent?.confirmId ?? null,
    pending: server.server.service.confirm.list().length
  }, null, 2));
} finally {
  child.kill('SIGKILL');
  await server.close();
}
