import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const out = process.argv[2];
if (!out) throw new Error('usage: node analyze-fix.mjs <evidence-dir>');

function csv(path) {
  const lines = readFileSync(path, 'utf8').trim().split('\n');
  const header = lines[0].split(',');
  // 本文件的指标值由脚本转义；当前字段不含逗号/引号，按简单 CSV 解析即可。
  return lines.slice(1).filter(Boolean).map((line) => {
    const cells = line.split(',');
    const row = {};
    header.forEach((key, index) => { row[key] = cells[index] ?? ''; });
    return row;
  });
}
const number = (value) => value === '' || value === undefined ? null : Number(value);
function median(values) {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}
function window(rows, start, end) {
  return rows.filter((row) => {
    const t = number(row.loadElapsedSec);
    return t !== null && t >= start && t < end;
  });
}
const rows = csv(join(out, 'metrics.csv')).map((row) => ({
  ...row,
  serverRssMiB: number(row.serverRssMiB),
  heapUsedMiB: number(row.heapUsedMiB),
  heapTotalMiB: number(row.heapTotalMiB),
  externalMiB: number(row.externalMiB),
  arrayBuffersMiB: number(row.arrayBuffersMiB),
  loadElapsedSec: number(row.loadElapsedSec)
}));
const early = window(rows, 300, 600);
const late = window(rows, 1500, 1805);
const medianMetrics = (list) => ({
  samples: list.length,
  fromSec: list[0]?.loadElapsedSec ?? null,
  toSec: list.at(-1)?.loadElapsedSec ?? null,
  rssMiB: median(list.map((r) => r.serverRssMiB)),
  heapUsedMiB: median(list.map((r) => r.heapUsedMiB)),
  heapTotalMiB: median(list.map((r) => r.heapTotalMiB)),
  externalMiB: median(list.map((r) => r.externalMiB)),
  arrayBuffersMiB: median(list.map((r) => r.arrayBuffersMiB))
});
const e = medianMetrics(early);
const l = medianMetrics(late);
const peakRssMiB = Math.max(...rows.filter((r) => r.phase === 'load').map((r) => r.serverRssMiB).filter(Number.isFinite));
const peakHeapUsedMiB = Math.max(...rows.filter((r) => r.phase === 'load').map((r) => r.heapUsedMiB).filter(Number.isFinite));
const operations = readFileSync(join(out, 'operations.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
const errors = operations.filter((op) => op.status === 'error' && op.category !== 'drain');
const auditRows = readFileSync(join(out, 'audit-full-verify.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
const strictAudit = auditRows.map((row) => ({
  elapsedSec: row.elapsedSec,
  status: row.status,
  latencyMs: row.latencyMs,
  mode: row.body?.mode,
  sessionAnalysis: row.body?.sessionAnalysis,
  fileMode: row.body?.fileVerify?.mode,
  fileOk: row.body?.fileVerify?.ok,
  complete: row.body?.fileVerify?.complete,
  gaps: row.body?.fileVerify?.gaps?.length ?? null,
  unfinishedSessions: row.body?.fileVerify?.unfinishedSessions?.length ?? null,
  reason: row.body?.fileVerify?.reason ?? null
}));
const finalAudit = JSON.parse(readFileSync(join(out, 'final-audit-verify.json'), 'utf8'));
const summary = JSON.parse(readFileSync(join(out, 'run-summary.json'), 'utf8'));
const finalMetrics = JSON.parse(readFileSync(join(out, 'final-metrics.json'), 'utf8'));
const cliPath = join(out, 'cli-verify.json');
const cli = existsSync(cliPath) ? JSON.parse(readFileSync(cliPath, 'utf8')) : null;
const result = {
  generatedAt: new Date().toISOString(),
  definition: 'growth = median(last 5m RSS) - median(load minute 5-10 RSS); same for heap',
  early: e,
  late: l,
  rssGrowthMiB: e.rssMiB !== null && l.rssMiB !== null ? l.rssMiB - e.rssMiB : null,
  heapUsedGrowthMiB: e.heapUsedMiB !== null && l.heapUsedMiB !== null ? l.heapUsedMiB - e.heapUsedMiB : null,
  peakRssMiB,
  peakHeapUsedMiB,
  operations: operations.length,
  errors: errors.length,
  errorRatePercent: operations.length ? errors.length / operations.length * 100 : 0,
  errorCategories: errors.reduce((acc, op) => {
    acc[op.category] = (acc[op.category] ?? 0) + 1;
    return acc;
  }, {}),
  runsTotal: finalMetrics.runsTotal,
  httpRuns: operations.filter((op) => op.category === 'http_listen').length,
  wsRuns: operations.filter((op) => op.category === 'ws_listen_started').length,
  exports: finalMetrics.exports,
  auditExportVerify: finalMetrics.auditExportVerify ?? null,
  sessionsFinal: finalMetrics.sessions,
  runsRetained: finalMetrics.runsRetained,
  queueFinal: {
    actions: finalMetrics.queue?.actions?.size ?? finalMetrics.queue?.total ?? null,
    running: finalMetrics.queue?.running ?? null
  },
  cli: cli ? {
    exitCode: cli.exitCode ?? null,
    ok: cli.json?.ok ?? cli.ok,
    strictOk: cli.json?.strictOk ?? cli.strictOk,
    complete: cli.json?.complete ?? cli.complete,
    count: cli.json?.count ?? cli.count,
    lastSeq: cli.json?.lastSeq ?? cli.lastSeq,
    head: cli.json?.head ?? cli.head,
    gaps: cli.json?.gaps?.length ?? cli.gaps?.length,
    unfinished: cli.json?.unfinishedSessions?.length ?? cli.unfinishedSessions?.length
  } : null,
  serverExit: summary.serverExit,
  finalAudit: {
    status: finalAudit.status,
    latencyMs: finalAudit.latencyMs,
    ok: finalAudit.body?.ok,
    mode: finalAudit.body?.mode,
    fileMode: finalAudit.body?.fileVerify?.mode,
    fileOk: finalAudit.body?.fileVerify?.ok,
    complete: finalAudit.body?.fileVerify?.complete,
    count: finalAudit.body?.fileVerify?.count,
    lastSeq: finalAudit.body?.fileVerify?.lastSeq,
    head: finalAudit.body?.fileVerify?.head,
    gaps: finalAudit.body?.fileVerify?.gaps?.length,
    unfinishedSessions: finalAudit.body?.fileVerify?.unfinishedSessions?.length,
    incomplete: finalAudit.body?.incomplete,
    reason: finalAudit.body?.fileVerify?.reason ?? null
  },
  patrol: {
    count: strictAudit.length,
    byMode: strictAudit.reduce((acc, row) => {
      const key = `${row.mode}/${row.fileMode}/${row.sessionAnalysis}`;
      acc[key] = (acc[key] ?? 0) + 1;
      return acc;
    }, {}),
    chainFailures: strictAudit.filter((row) => row.fileOk !== true || row.complete !== true).length,
    non200: strictAudit.filter((row) => row.status !== 200).length,
    maxLatencyMs: Math.max(...strictAudit.map((row) => row.latencyMs ?? 0)),
    rows: strictAudit
  }
};
writeFileSync(join(out, 'rss-analysis.json'), `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify(result, null, 2));
