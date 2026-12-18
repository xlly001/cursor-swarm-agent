import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { startTestServer, waitFor } from '/tmp/skydive-mcp-followup/m1/tests/helpers/m1.mjs';

const withToken = process.argv.includes('--token');
const server = await startTestServer({ confirmTimeoutMs: 6000, ...(withToken ? { token: 'probe-token' } : {}) });
const child = spawn(process.execPath, ['/tmp/skydive-mcp-followup/m1/bin/wordspirit-mcp.mjs', '--url', server.base, ...(withToken ? ['--token', 'probe-token'] : [])], { stdio: ['pipe', 'pipe', 'pipe'] });
const messages = [];
const stderr = [];
createInterface({ input: child.stdout }).on('line', (line) => {
  const msg = JSON.parse(line);
  messages.push(msg);
  console.log('STDOUT', JSON.stringify(msg).slice(0, 1600));
});
createInterface({ input: child.stderr }).on('line', (line) => { stderr.push(line); console.log('STDERR', line); });
const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
const waitMessage = async (predicate, label, timeoutMs = 3000) => {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const found = messages.find(predicate);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timeout ${label}; messages=${JSON.stringify(messages.map((m) => ({ id: m.id, method: m.method, error: m.error })))}; stderr=${JSON.stringify(stderr)}`);
};
try {
  send({ jsonrpc: '2.0', id: 'init', method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'm1-real-probe', version: '1' } } });
  await waitMessage((m) => m.id === 'init', 'init');
  await new Promise((resolve) => setTimeout(resolve, 100));
  send({ jsonrpc: '2.0', id: 'enqueue', method: 'tools/call', params: { name: 'action_enqueue', arguments: { type: 'file.delete', params: { path: '/tmp/m1-real-confirm.txt' } } } });
  const enqueue = await waitMessage((m) => m.id === 'enqueue', 'enqueue');
  console.log('ENQUEUE_TEXT', enqueue.result?.content?.[0]?.text);
  console.log('ENQUEUE_STRUCTURED', JSON.stringify(enqueue.result?.structuredContent));
  const request = await waitMessage((m) => m.method === 'confirm/request' && m.id !== undefined, 'confirm/request', 2500);
  console.log('REQUEST_CONFIRM_ID', request.params.confirmId);
  send({ jsonrpc: '2.0', id: request.id, result: { approved: true } });
  await waitFor(() => server.server.service.queue.list().some((a) => a.status === 'succeeded'), { label: 'action succeeded', timeoutMs: 2500 });
  console.log('RESULT', JSON.stringify({ ok: true, actions: server.server.service.queue.list().map((a) => ({ status: a.status, confirmId: a.confirmId })) }));
} catch (err) {
  console.log('PROBE_ERROR', err.message);
  console.log('PENDING', JSON.stringify(server.server.service.confirm.list()));
  process.exitCode = 1;
} finally {
  child.kill('SIGKILL');
  await server.close();
}
