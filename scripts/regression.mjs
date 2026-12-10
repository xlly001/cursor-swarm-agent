#!/usr/bin/env node
/**
 * 总回归：一条命令串行跑全部测试 + 全量构建，出 Markdown 总表。
 *
 *   node scripts/with-lock.mjs test -- node scripts/regression.mjs          # 全量
 *   node scripts/with-lock.mjs test -- node scripts/regression.mjs --quick  # 核心基线
 *
 * 设计约束（与并行开发约定一致）：
 * - 只串行执行，绝不并发；本脚本本身不启动/占用 4571、5173 服务。
 *   需要服务的用例先探测 http://127.0.0.1:4571/health 与 http://127.0.0.1:5173，
 *   未启动则该条标 SKIP (service down)，不强行拉起服务。
 * - vue / react 用例自托管：Vue 起 4583 + 5183，React 起 4584 + 5184；
 *   本脚本只探测，不替它们启动（用例内部 ensureService / ensureFixture 负责）。
 * - 每条记录 名称 / PASS|FAIL|SKIP / 耗时 / 退出码 / 首错摘要（前 3 行）；
 *   报告写入 docs/regression-report.md。
 * - --quick：tsc + 核心 8 套（source-smoke、e2e、scroll、workspace、swarm-scale、
 *   mixed、feel、hud），跳过 build、vue/react/cli/stream 等重测试与动态套件。
 *
 * 退出码：0 = 全部 PASS 或 SKIP；1 = 存在 FAIL；2 = 参数错误。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const QUICK = process.argv.includes('--quick');
const UNKNOWN = process.argv.slice(2).filter((arg) => arg !== '--quick');
if (UNKNOWN.length) {
  console.error(`unknown argument(s): ${UNKNOWN.join(' ')}`);
  console.error('usage: node scripts/regression.mjs [--quick]');
  process.exit(2);
}
if (!existsSync(path.join(ROOT, 'package.json'))) {
  console.error('regression.mjs must run from the project root (package.json not found)');
  process.exit(2);
}

const REPORT = path.join(ROOT, 'docs', 'regression-report.md');
const API_HEALTH = 'http://127.0.0.1:4571/health';
const PAGE_URL = 'http://127.0.0.1:5173';
const VUE_FIXTURE = 'http://127.0.0.1:5183';
const REACT_FIXTURE = 'http://127.0.0.1:5184';

const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
const ANSI = /\u001b\[[0-9;]*m/g;

/**
 * needs: 'none' | 'live'（需要 4571 + 5173）| 'vue' | 'react'（后两者自托管，按 none 处理）
 * group: 'core' | 'extended' | 'dynamic'
 */
const FIXED = [
  { name: 'typecheck', cmd: 'npx tsc --noEmit', needs: 'none', group: 'core' },
  { name: 'build', cmd: 'npm run build', needs: 'none', group: 'extended', timeout: 12 * 60 * 1000 },
  { name: 'source-smoke', cmd: 'npx tsx test/source-smoke.ts', needs: 'none', group: 'core' },
  { name: 'e2e', cmd: 'node test/e2e.mjs', needs: 'live', group: 'core' },
  { name: 'scroll', cmd: 'node test/scroll.e2e.mjs', needs: 'live', group: 'core' },
  { name: 'workspace', cmd: 'node test/workspace.e2e.mjs', needs: 'live', group: 'core' },
  { name: 'swarm-scale', cmd: 'node test/swarm-scale.e2e.mjs', needs: 'live', group: 'core' },
  { name: 'mixed', cmd: 'node test/mixed.e2e.mjs', needs: 'live', group: 'core' },
  { name: 'feel', cmd: 'node test/feel.e2e.mjs', needs: 'live', group: 'core' },
  { name: 'hud', cmd: 'node test/hud.e2e.mjs', needs: 'live', group: 'core' },
  { name: 'guides', cmd: 'node test/guides.e2e.mjs', needs: 'live', group: 'extended' },
  { name: 'sfx', cmd: 'node test/sfx.e2e.mjs', needs: 'live', group: 'extended' },
  { name: 'inner-scroll', cmd: 'node test/inner-scroll.e2e.mjs', needs: 'live', group: 'extended' },
  { name: 'polish', cmd: 'node test/polish.e2e.mjs', needs: 'live', group: 'extended' },
  { name: 'vue', cmd: 'node test/vue.e2e.mjs', needs: 'none', group: 'extended' },
  { name: 'react', cmd: 'node test/react.e2e.mjs', needs: 'none', group: 'extended' },
  { name: 'cli-probe', cmd: 'node test/cli-probe.mjs', needs: 'live', group: 'extended' },
  { name: 'stream-smoke', cmd: 'npx tsx test/stream-smoke.ts', needs: 'live', group: 'extended' },
];

/** 文件存在才追加；顺序固定，便于总表纵向对比。 */
const DYNAMIC = [
  { name: 'demo-lifecycle', file: 'test/demo-lifecycle.e2e.mjs', needs: 'live' },
  { name: 'perf-budget', file: 'test/perf-budget.e2e.mjs', needs: 'live' },
  { name: 'style-sources', file: 'test/style-sources.e2e.mjs', needs: 'live' },
  { name: 'visual-parity', file: 'test/visual-parity.e2e.mjs', needs: 'live' },
  { name: 'stability', file: 'test/stability.e2e.mjs', needs: 'live' },
  { name: 'demo-script', file: 'test/demo-script.e2e.mjs', needs: 'live' },
  { name: 'mcp-probe', file: 'test/mcp-probe.mjs', needs: 'none' },
];

const stripAnsi = (value) => String(value).replace(ANSI, '');
const pad = (value, width) => {
  const text = String(value);
  return text.length >= width ? text : text + ' '.repeat(width - text.length);
};
const truncate = (value, width) => {
  const text = String(value);
  return text.length <= width ? text : `${text.slice(0, width - 1)}…`;
};
const mdCell = (value) => mdEscape(truncate(value, 220));
function mdEscape(value) {
  return String(value).replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');
}

async function probe(url, timeoutMs = 3000) {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    const body = await response.text().catch(() => '');
    return {
      url,
      ok: response.ok,
      status: response.status,
      ms: Date.now() - started,
      body,
    };
  } catch (error) {
    return {
      url,
      ok: false,
      status: 0,
      ms: Date.now() - started,
      body: '',
      error: error?.name === 'AbortError' ? 'timeout' : String(error?.message ?? error),
    };
  } finally {
    clearTimeout(timer);
  }
}

function killTree(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      /* best effort */
    }
  }
}

const ERROR_PATTERNS = [
  /\bFAILED\b/,
  /\bFAIL\b/,
  /✖/,
  /\bCRASH(?:ED)?\b/,
  /\bpanic\b/i,
  /\bnot ok\b/i,
  /\bException\b/,
  /^\s*(?:Error|ERROR|error)\b/,
  /\bTimed? ?out\b/,
];

function analyze(raw, exitCode) {
  const lines = stripAnsi(raw).split(/\r?\n/);
  if (exitCode === 0) return { summary: [], context: [], errorLine: '' };
  const index = lines.findIndex((line) => !line.startsWith('PASS') && ERROR_PATTERNS.some((re) => re.test(line)));
  const summary = [];
  if (index >= 0) {
    for (let i = index; i < lines.length && summary.length < 3; i += 1) {
      const line = lines[i].trim();
      if (line && ERROR_PATTERNS.some((re) => re.test(line))) summary.push(line);
    }
  } else {
    const tail = lines.map((line) => line.trim()).filter(Boolean).slice(-3);
    summary.push(...tail);
  }
  const context =
    index >= 0
      ? lines.slice(Math.max(0, index - 20), index + 21)
      : lines.slice(Math.max(0, lines.length - 41)).filter((line, _, all) => all.length > 0);
  return { summary: summary.map((line) => truncate(line, 220)), context, errorLine: index >= 0 ? stripAnsi(lines[index]).trim() : '' };
}

function runStep(step, condition) {
  return new Promise((resolve) => {
    const started = Date.now();
    const timeoutMs = step.timeout ?? DEFAULT_TIMEOUT_MS;
    console.log('');
    console.log(`━━ ${step.name} · ${step.cmd} ━━`);
    const child = spawn(step.cmd, {
      cwd: ROOT,
      shell: true,
      windowsHide: true,
      env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
    });
    const chunks = [];
    let timedOut = false;
    let spawnError = '';
    const timer = setTimeout(() => {
      timedOut = true;
      console.log(`[regression] ${step.name} 超过 ${Math.round(timeoutMs / 1000)}s，终止进程树`);
      killTree(child);
    }, timeoutMs);

    child.stdout.on('data', (buf) => {
      chunks.push(buf);
      process.stdout.write(buf);
    });
    child.stderr.on('data', (buf) => {
      chunks.push(buf);
      process.stdout.write(buf);
    });
    child.on('error', (error) => {
      spawnError = String(error?.message ?? error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const raw = Buffer.concat(chunks).toString('utf8');
      const ms = Date.now() - started;
      const exit = timedOut ? 124 : code ?? (spawnError ? 127 : 1);
      const status = exit === 0 ? 'PASS' : 'FAIL';
      const details = analyze(raw, exit);
      if (exit !== 0 && details.context.length) {
        console.log(`━━ ${step.name} 首错前后 20 行 ━━`);
        console.log(details.context.join('\n'));
      }
      if (spawnError) console.error(`[regression] ${step.name} spawn failed: ${spawnError}`);
      console.log(`━━ ${step.name} ${status} · ${(ms / 1000).toFixed(1)}s · exit ${exit} ━━`);
      resolve({ name: step.name, cmd: step.cmd, status, ms, exit, ...details, skipped: false, reason: condition ?? '' });
    });
  });
}

function skip(step, reason) {
  console.log('');
  console.log(`━━ ${step.name} SKIP · ${reason} ━━`);
  return { name: step.name, cmd: step.cmd, status: 'SKIP', ms: 0, exit: '-', summary: [], context: [], errorLine: '', skipped: true, reason };
}

function printTable(rows, totalMs) {
  const headers = ['#', '测试', '命令', '结果', '耗时(s)', '退出码', '首错摘要'];
  const body = rows.map((row, index) => [
    String(index + 1),
    row.name,
    truncate(row.cmd, 46),
    row.status,
    (row.ms / 1000).toFixed(1),
    String(row.exit),
    row.reason || (row.summary[0] ? truncate(row.summary[0], 48) : ''),
  ]);
  const widths = headers.map((header, column) =>
    Math.max(header.length * 2, ...body.map((cells) => String(cells[column]).length)),
  );
  const line = (cells) => `| ${cells.map((cell, column) => pad(cell, widths[column])).join(' | ')} |`;
  console.log(line(headers));
  console.log(`| ${widths.map((width) => '-'.repeat(width)).join(' | ')} |`);
  for (const cells of body) console.log(line(cells));
  console.log(`\n总耗时 ${(totalMs / 1000).toFixed(1)}s`);
}

function writeReport({ rows, probes, startedAt, totalMs }) {
  const pass = rows.filter((row) => row.status === 'PASS').length;
  const fail = rows.filter((row) => row.status === 'FAIL').length;
  const skipRows = rows.filter((row) => row.status === 'SKIP').length;
  const service = probes.api.ok && probes.page.ok;
  const lines = [];
  lines.push(`# 回归总表（${QUICK ? 'quick' : 'full'}）`);
  lines.push('');
  lines.push(`- 生成时间：${new Date().toLocaleString('zh-CN', { hour12: false })}（本地）`);
  lines.push(`- 模式：${QUICK ? '--quick（tsc + 核心 8 套，跳过 build / 扩展 / 动态套件）' : '全量（固定 18 步 + 存在的动态套件）'}`);
  lines.push(`- 工作目录：\`${ROOT}\``);
  lines.push(
    `- 服务探测：4571/health ${probes.api.ok ? `✅ ${probes.api.status}` : `❌ ${probes.api.error ?? probes.api.status}`} · ` +
      `5173 ${probes.page.ok ? `✅ ${probes.page.status}` : `❌ ${probes.page.error ?? probes.page.status}`} · ` +
      `5183(vue 自托管) ${probes.vue.ok ? '✅' : '—'} · 5184(react 自托管) ${probes.react.ok ? '✅' : '—'}`,
  );
  lines.push(`- 结果：PASS ${pass} · FAIL ${fail} · SKIP ${skipRows} · 总耗时 ${(totalMs / 1000).toFixed(1)}s`);
  lines.push(`- 执行方式：脚本内部逐条串行，外层锁 \`node scripts/with-lock.mjs test -- node scripts/regression.mjs${QUICK ? ' --quick' : ''}\``);
  lines.push(`- 服务缺失时只标 SKIP，不启动 4571/5173；服务在线判定：${service ? '两项均在线' : '存在未启动项'}`);
  lines.push('');
  lines.push('| # | 测试 | 命令 | 结果 | 耗时(s) | 退出码 | 首错摘要（前 3 行） |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- |');
  rows.forEach((row, index) => {
    const summary = row.reason ? mdCell(row.reason) : mdCell(row.summary.slice(0, 3).join(' / ')) || '—';
    lines.push(`| ${index + 1} | ${row.name} | \`${mdEscape(row.cmd)}\` | ${row.status} | ${(row.ms / 1000).toFixed(1)} | ${row.exit} | ${summary} |`);
  });

  const failures = rows.filter((row) => row.status === 'FAIL');
  lines.push('');
  lines.push('## 失败详情');
  if (!failures.length) {
    lines.push('');
    lines.push('无失败项。');
  } else {
    for (const row of failures) {
      lines.push('');
      lines.push(`### ${row.name} · exit ${row.exit} · ${(row.ms / 1000).toFixed(1)}s`);
      lines.push('');
      lines.push('```text');
      lines.push(...(row.context.length ? row.context : ['(no captured output)']));
      lines.push('```');
    }
  }

  const skipped = rows.filter((row) => row.status === 'SKIP');
  lines.push('');
  lines.push('## 跳过项');
  lines.push('');
  if (!skipped.length) lines.push('无。');
  else for (const row of skipped) lines.push(`- ${row.name}：${row.reason}`);

  mkdirSync(path.dirname(REPORT), { recursive: true });
  writeFileSync(REPORT, `${lines.join('\n')}\n`, 'utf8');
}

async function main() {
  const startedAt = Date.now();
  console.log(`[regression] mode=${QUICK ? 'quick' : 'full'} cwd=${ROOT} node=${process.version}`);
  console.log('[regression] 串行执行，不并发；不启动 4571/5173，只探测');

  const [api, page, vue, react] = await Promise.all([
    probe(API_HEALTH),
    probe(PAGE_URL),
    probe(VUE_FIXTURE),
    probe(REACT_FIXTURE),
  ]);
  const probes = { api, page, vue, react };
  console.log(
    `[regression] 4571/health ${api.ok ? `ok (${api.status})` : `down (${api.error ?? api.status})`} · ` +
      `5173 ${page.ok ? `ok (${page.status})` : `down (${page.error ?? page.status})`} · ` +
      `5174 ${vue.ok ? 'ok' : 'down'} · 5175 ${react.ok ? 'ok' : 'down'}`,
  );
  if (api.ok) {
    try {
      const health = JSON.parse(api.body);
      console.log(`[regression] server uptime ${Math.round((health.uptimeMs ?? 0) / 1000)}s · clients ${health.clients ?? '?'} · batches ${health.batchCount ?? '?'}`);
    } catch {
      /* keep the raw probe */
    }
  }

  const dynamic = DYNAMIC.filter((entry) => existsSync(path.join(ROOT, entry.file))).map((entry) => ({
    name: entry.name,
    cmd: `node ${entry.file}`,
    needs: entry.needs,
    group: 'dynamic',
  }));

  const steps = [
    ...FIXED.map((step) => ({ ...step, skippedByQuick: QUICK && step.group !== 'core' })),
    ...dynamic.map((step) => ({ ...step, skippedByQuick: QUICK })),
  ];
  console.log(`[regression] 计划 ${steps.length} 条（动态套件 ${dynamic.length} 条：${dynamic.map((s) => s.name).join(', ') || '无'}）`);

  const rows = [];
  for (const step of steps) {
    if (step.skippedByQuick) {
      rows.push(skip(step, QUICK ? 'SKIP (quick mode)' : 'SKIP'));
      continue;
    }
    const liveReady = probes.api.ok && probes.page.ok;
    if (step.needs === 'live' && !liveReady) {
      rows.push(skip(step, `SKIP (service down)${probes.api.ok ? '' : ' · 4571 down'}${probes.page.ok ? '' : ' · 5173 down'}`));
      continue;
    }
    if (step.needs === 'vue' && !(probes.vue.ok && probes.api.ok)) {
      rows.push(skip(step, `SKIP (fixture down)${probes.vue.ok ? '' : ' · 5183 down'}${probes.api.ok ? '' : ' · 4571 down'}`));
      continue;
    }
    if (step.needs === 'react' && !(probes.react.ok && probes.api.ok)) {
      rows.push(skip(step, `SKIP (fixture down)${probes.react.ok ? '' : ' · 5184 down'}${probes.api.ok ? '' : ' · 4571 down'}`));
      continue;
    }
    let row = await runStep(step, '');
    if (row.status === 'FAIL') {
      // Project convention: a flaky suite gets one clean retry before it is
      // reported as a real failure (the first run may overlap a leftover
      // browser / file-watcher tick; see PROGRESS2 module 13).
      console.log(`[regression] retry once · ${step.name}`);
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const retry = await runStep(step, 'retry');
      if (retry.status === 'PASS') {
        row = { ...retry, name: `${step.name} (retry)`, ms: row.ms + retry.ms };
      }
    }
    rows.push(row);
  }

  const totalMs = Date.now() - startedAt;
  const pass = rows.filter((row) => row.status === 'PASS').length;
  const fail = rows.filter((row) => row.status === 'FAIL').length;
  const skipped = rows.filter((row) => row.status === 'SKIP').length;

  console.log('');
  console.log('================ 回归总表 ================');
  printTable(rows, totalMs);
  console.log(`PASS ${pass} · FAIL ${fail} · SKIP ${skipped}`);
  writeReport({ rows, probes, startedAt, totalMs });
  console.log(`[regression] 报告写入 ${REPORT}`);
  if (fail > 0) {
    console.error(`[regression] FAILED · ${fail} 条失败：${rows.filter((row) => row.status === 'FAIL').map((row) => row.name).join(', ')}`);
    process.exit(1);
  }
  console.log('[regression] 全部通过（SKIP 不计失败）');
}

await main();
