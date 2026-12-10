/**
 * Kernel test: boots a real Cordis context with the real `ToolRegistry`, mounts
 * this plugin exactly the way DSH would, and drives the tools against a real
 * local service.
 *
 *   npm i cursor-swarm-agent @deepseek-ai/cordis   # once, from the repo root
 *   node test/kernel.test.mjs
 *
 * What it proves, and what it deliberately does not:
 *   ✔ the module exports the contract DSH needs (name / inject / apply)
 *   ✔ all nine tools register on ctx.tools with valid defineTool schemas
 *   ✔ required-argument validation rejects a bad call
 *   ✔ execute() reaches the spawned service and returns the declared value
 *   ✔ disposing the plugin unregisters the tools and stops the child process
 *   ✘ the real DSH prompt/session pipeline (that needs a full harness boot)
 */
import { spawn } from 'node:child_process';
import net from 'node:net';

const failures = [];
function check(name, condition, detail = '') {
  const ok = Boolean(condition);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` · ${detail}` : ''}`);
  if (!ok) failures.push(name);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function healthy(url, timeoutMs = 1200) {
  try {
    const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

const port = await freePort();
// Read by lib/service.js at import time, so it must be set before the import.
process.env.CURSOR_SWARM_PORT = String(port);
const BASE = `http://127.0.0.1:${port}`;

const { Context, Service } = await import('@deepseek-ai/cordis');
const { ToolRegistry } = await import('@deepseek-ai/dsh-tools');
const plugin = await import('../index.js');

check('plugin exports name', plugin.name === 'cursor-swarm', String(plugin.name));
check('plugin injects the tools service', Array.isArray(plugin.inject) && plugin.inject.includes('tools'));

/**
 * DSH ships a real system-prompt service; this stub satisfies the two calls
 * ToolRegistry makes while it wires schemas into the prompt.
 */
class SystemPrompt extends Service {
  static provide = 'systemPrompt';
  tools() {}
  section() {}
}

const ctx = new Context();
await ctx.plugin(SystemPrompt);
await ctx.plugin(ToolRegistry);
const fiber = ctx.plugin(plugin);
await fiber;

const names = ctx.tools.schemas().map((schema) => schema.name).sort();
const expected = [
  'swarm_create',
  'swarm_delete',
  'swarm_file',
  'swarm_health',
  'swarm_move',
  'swarm_page',
  'swarm_reorder',
  'swarm_style',
  'swarm_text',
];
check('nine tools registered on ctx.tools', names.length === 9 && expected.every((n) => names.includes(n)), names.join(', '));

const textDef = ctx.tools.get('swarm_text');
check('swarm_text resolves through the registry', Boolean(textDef));

// The registry stores the compiled projection, which is exactly what the model
// gets in its tool schema.
const projected = textDef.parameters;
check(
  'parameters compile to an object schema with required keys',
  projected.type === 'object' &&
    Array.isArray(projected.required) &&
    projected.required.includes('selector') &&
    projected.required.includes('text'),
  JSON.stringify(projected.required),
);

const signal = new AbortController().signal;
const exec = { callId: 'call-1', signal };

let argError = null;
try {
  await textDef.execute({ selector: '#hero-title' }, exec);
} catch (error) {
  argError = error;
}
check(
  'missing required argument is rejected before execute',
  Boolean(argError) && /missing required/.test(String(argError?.message)),
  argError?.message,
);

const pageValue = await ctx.tools.get('swarm_page').execute({}, exec);
const pageJson = JSON.parse(String(pageValue));
check('swarm_page autostarted the service', pageJson.started === true, `started ${pageJson.started}`);
check('swarm_page returns the playground URL', pageJson.url === `${BASE}/`, pageJson.url);

const afterStart = await healthy(BASE);
check('service answers /health after the first tool call', Boolean(afterStart), `port ${afterStart?.port}`);

const textValue = await ctx.tools.get('swarm_text').execute(
  { selector: '#hero-title', text: '插件真的接通了' },
  exec,
);
const textJson = JSON.parse(String(textValue));
check('swarm_text returns ok + batchId', textJson.ok === true && typeof textJson.batchId === 'string', textJson.batchId);
check('swarm_text reports no attached page honestly', textJson.broadcast === false && textJson.hint, 'broadcast false + hint');

const overlay = await fetch(`${BASE}/overlay.js`);
check('service serves the overlay bundle the plugin needs', overlay.ok, String(overlay.status));

const health = await healthy(BASE);
check('recent batches include our call', (health?.recentBatches ?? []).some((b) => b.batchId === textJson.batchId));

// The page the plugin points at is reachable and self-contained.
const html = await (await fetch(`${BASE}/`)).text();
check('playground page is served for the user to open', html.includes('/overlay.js'));

await fiber.dispose();
check('dispose unregisters the tools', ctx.tools.schemas().length === 0, String(ctx.tools.schemas().length));

// Give the child a moment to die, then confirm the port is free again.
await new Promise((resolve) => setTimeout(resolve, 800));
const afterDispose = await healthy(BASE, 800);
check('dispose stops the child service it started', afterDispose === null);

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed:\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
console.log('\nkernel test: all checks passed');
