import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  secureFetch, assertSafeEndpointUrl, resolveAndVerifyEndpoint, classifyIp
} from './endpoint-security.mjs';
import { endpointSecurityFromEnv } from './llm-config.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const QA = resolve(HERE, '..', '..');
const TLS = join(QA, 'evidence', 'loopback-tls');
const out = {
  schema: 'qa-026-endpoint-independent-v1',
  defaultBlocked: [],
  switches: [],
  dns: [],
  privateAndMetadata: [],
  redirect: null,
  large: null,
  localCa: null
};
const BLOCK = 'LLM_ENDPOINT_ADDRESS_BLOCKED';

async function codeFor(fn) {
  try { await fn(); return null; } catch (error) { return error.code || error.name; }
}

for (const raw of [
  'https://127.0.0.1:9/v1',
  'http://127.0.0.1:9/v1',
  'https://127.42.0.1:9/v1',
  'https://[::1]:9/v1',
  'https://[0:0:0:0:0:0:0:1]:9/v1',
  'https://localhost:9/v1',
  'https://localhost.:9/v1',
  'http://localhost:9/v1'
]) {
  const code = await codeFor(async () => secureFetch(raw, { method: 'GET' }, { timeoutMs: 2000 }));
  out.defaultBlocked.push({ url: raw, code, pass: code === BLOCK });
}

for (const [name, env, expected] of [
  ['old-http-switch-alone', { WORDSPIRIT_LLM_ALLOW_LOOPBACK_HTTP: '1' }, BLOCK],
  ['old-test-http-switch-alone', { WORDSPIRIT_TEST_ALLOW_LOOPBACK_HTTP: '1' }, BLOCK],
  ['new-switch', { WORDSPIRIT_LLM_ALLOW_LOOPBACK: '1' }, null]
]) {
  const security = endpointSecurityFromEnv(env);
  const code = await codeFor(async () => assertSafeEndpointUrl('http://127.0.0.1:9/v1', security));
  out.switches.push({ name, code, security, pass: expected ? code === expected : code === null && security.allowLoopback === true });
}

const lookupImpl = async (host) => {
  if (host === 'localhost') return [{ address: '127.0.0.1', family: 4 }];
  if (host === 'mixed.example') return [{ address: '8.8.8.8', family: 4 }, { address: '127.0.0.1', family: 4 }];
  if (host === 'private.example') return [{ address: '10.1.2.3', family: 4 }];
  throw new Error('unexpected host ' + host);
};
for (const [name, host, options, expected] of [
  ['dns-loopback-default', 'localhost', { lookupImpl }, BLOCK],
  ['dns-mixed-public-loopback', 'mixed.example', { lookupImpl }, BLOCK],
  ['dns-loopback-allowed-switch', 'localhost', { lookupImpl, allowLoopback: true }, null],
  ['dns-rfc1918-still-blocked-switch', 'private.example', { lookupImpl, allowLoopback: true }, 'LLM_ENDPOINT_DNS_BLOCKED']
]) {
  const url = `https://${host}:9/v1`;
  const code = await codeFor(async () => resolveAndVerifyEndpoint(url, options));
  out.dns.push({ name, code, pass: expected ? code === expected : code === null });
}

for (const [ip, expected] of [
  ['10.1.2.3', 'LLM_ENDPOINT_ADDRESS_BLOCKED'],
  ['172.16.0.1', 'LLM_ENDPOINT_ADDRESS_BLOCKED'],
  ['192.168.1.2', 'LLM_ENDPOINT_ADDRESS_BLOCKED'],
  ['100.64.0.1', 'LLM_ENDPOINT_ADDRESS_BLOCKED'],
  ['169.254.169.254', 'LLM_ENDPOINT_METADATA_BLOCKED'],
  ['fd00::1', 'LLM_ENDPOINT_ADDRESS_BLOCKED'],
  ['fe80::1', 'LLM_ENDPOINT_ADDRESS_BLOCKED'],
  ['::ffff:10.1.2.3', 'LLM_ENDPOINT_ADDRESS_BLOCKED'],
  ['::ffff:169.254.169.254', 'LLM_ENDPOINT_ADDRESS_BLOCKED'],
  ['metadata.google.internal', 'LLM_ENDPOINT_METADATA_BLOCKED']
]) {
  const host = ip.includes(':') ? `[${ip}]` : ip;
  const code = await codeFor(async () => secureFetch(`https://${host}/latest/meta-data`, { method: 'GET' }, { allowLoopback: true, timeoutMs: 2000 }));
  out.privateAndMetadata.push({ target: ip, classified: classifyIp(ip), code, pass: code === expected });
}

let defaultHits = 0;
let allowedHits = 0;
const https = createHttpsServer({
  key: readFileSync(join(TLS, 'server.key')),
  cert: readFileSync(join(TLS, 'server.crt'))
}, (req, res) => {
  if (req.socket.localAddress === '127.0.0.1') allowedHits += 1;
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end('{"ok":true}');
});
// Separate counter is assigned by phase; default must remain zero before switch.
await new Promise((resolveListen) => https.listen(0, '127.0.0.1', resolveListen));
const port = https.address().port;
let defaultCode = null;
try {
  const response = await secureFetch(`https://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', body: '{}' }, { timeoutMs: 5000 });
  defaultCode = `UNEXPECTED_HTTP_${response.status}`;
} catch (error) { defaultCode = error.code; }
defaultHits = allowedHits;
allowedHits = 0;
let allowedStatus = null;
let allowedCode = null;
try {
  const response = await secureFetch(`https://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', body: '{}' }, { allowLoopback: true, timeoutMs: 5000 });
  allowedStatus = response.status;
  await response.text();
} catch (error) { allowedCode = error.code; }
await new Promise((resolveClose) => https.close(resolveClose));
out.localCa = {
  defaultCode, defaultServerHits: defaultHits,
  allowedStatus, allowedCode, allowedServerHits: allowedHits,
  pass: defaultCode === BLOCK && defaultHits === 0 && allowedStatus === 200 && allowedCode === null && allowedHits === 1
};

let secondHits = 0;
const second = createHttpServer((req, res) => { secondHits += 1; res.end('{}'); });
await new Promise((resolveListen) => second.listen(0, '127.0.0.1', resolveListen));
const secondPort = second.address().port;
const first = createHttpServer((req, res) => {
  res.writeHead(307, { location: `http://127.0.0.1:${secondPort}/v1/chat/completions` });
  res.end();
});
await new Promise((resolveListen) => first.listen(0, '127.0.0.1', resolveListen));
try {
  const code = await codeFor(async () => secureFetch(`http://127.0.0.1:${first.address().port}/v1`, { method: 'POST' }, { allowLoopback: true, timeoutMs: 5000 }));
  out.redirect = { code, secondHits, pass: code === 'LLM_REDIRECT_BLOCKED' && secondHits === 0 };
} finally {
  await new Promise((r) => first.close(r));
  await new Promise((r) => second.close(r));
}

const large = createHttpServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.write(Buffer.alloc(4 * 1024 * 1024, 0x61));
  res.end(Buffer.alloc(4 * 1024 * 1024 + 100, 0x62));
});
await new Promise((resolveListen) => large.listen(0, '127.0.0.1', resolveListen));
try {
  const code = await codeFor(async () => secureFetch(`http://127.0.0.1:${large.address().port}/v1`, { method: 'POST' }, { allowLoopback: true, timeoutMs: 5000 }));
  out.large = { code, bytes: 8 * 1024 * 1024 + 100, pass: code === 'LLM_RESPONSE_TOO_LARGE' };
} finally {
  await new Promise((r) => large.close(r));
}

out.pass = out.defaultBlocked.every((x) => x.pass)
  && out.switches.every((x) => x.pass)
  && out.dns.every((x) => x.pass)
  && out.privateAndMetadata.every((x) => x.pass)
  && out.localCa.pass && out.redirect.pass && out.large.pass;
mkdirSync(join(QA, 'evidence'), { recursive: true });
writeFileSync(join(QA, 'evidence/endpoint-independent.json'), JSON.stringify(out, null, 2) + '\n');
console.log(JSON.stringify(out, null, 2));
process.exitCode = out.pass ? 0 : 1;
