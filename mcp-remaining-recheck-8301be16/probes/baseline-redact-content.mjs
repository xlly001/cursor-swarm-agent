import { startTestServer } from '/tmp/skydive-mcp-baseline-8301be16/node/tests/helpers/harness.mjs';

const server = await startTestServer();
try {
  const sid = (await server.rpc('session.create', {})).result.sessionId;
  const tool = server.service.tools.find((item) => item.name === 'action_confirm');
  const secret = 'sk-live_ABCDEFGH12345678';
  const realConfirmId = 'cfm_REAL_BASELINE';
  server.service.platformService.confirm = async () => ({
    ok: true,
    approved: true,
    previewId: 'pv_baseline',
    ticketId: 'tkt_TOPLEVEL_KEEP',
    confirmId: realConfirmId,
    metadata: JSON.stringify({ authorization: `Bearer ${secret}`, escaped: JSON.stringify({ password: 'hunter2' }) }),
    content: [{ type: 'text', text: JSON.stringify({ token: secret, nested: JSON.stringify({ confirmId: 'cfm_NESTED_BASELINE' }) }) }]
  });
  const result = await tool.handler({ previewId: 'pv_baseline', sessionId: sid }, { service: server.service, transport: null });
  const text = result.content[0].text;
  console.log(JSON.stringify({
    text,
    leaks: {
      secret: text.includes(secret),
      nestedConfirmId: text.includes('cfm_NESTED_BASELINE'),
      nestedPassword: text.includes('hunter2')
    }
  }, null, 2));
} finally {
  await server.close();
}
