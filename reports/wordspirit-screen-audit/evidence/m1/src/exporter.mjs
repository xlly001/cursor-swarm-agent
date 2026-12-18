/**
 * 把“本次运行”的完整记录导出为 JSON：转写、提案、策略、动作、会话通知、审计事件。
 * 与 `audit-file.mjs` 的文件级导出互补：这里能看到 in-memory 的完整文本与动作结果。
 */

import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

const EXPORT_MODE = 0o600;

export function buildSessionExport({ service, session, run = null }) {
  const sessionId = session.id;
  const auditEvents = service.audit.list({ sessionId, limit: 100000 });
  return {
    format: 'skydive.m1.session/1',
    exportedAt: new Date().toISOString(),
    mock: {
      asr: 'mock-asr（按 PCM 字节数推进脚本话术）',
      llm: 'mock-llm-1（确定性正则意图）',
      actuator: 'mock（无真实副作用）',
      note: '真实 ASR / Windows 动作执行器未接入，详见 README「mock 边界」。'
    },
    sessionId,
    status: run?.status ?? 'unknown',
    final: run?.final ?? null,
    partials: run?.partials ?? [],
    proposals: run?.proposals ?? [],
    policy: run?.policy ?? [],
    actions: service.queue.list({ sessionId }),
    snapshot: session.snapshot(),
    notifications: session.eventsSince(0, 100000),
    audit: {
      head: service.audit.head(),
      // 导出件是留存证据，必须全量重算，不能复用增量检查点（见 README「审计校验的两种模式」）。
      verify: service.audit.verify({ full: true }),
      events: auditEvents
    }
  };
}

export function writeSessionExport({ service, session, run = null, exportDir }) {
  const payload = buildSessionExport({ service, session, run });
  const dir = resolve(exportDir);
  mkdirSync(dir, { recursive: true });
  const file = resolve(dir, `${session.id}.json`);
  writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, { mode: EXPORT_MODE });
  chmodSync(file, EXPORT_MODE);
  return { file, payload };
}

/**
 * 后台导出写盘：会话收尾只入队，不阻塞请求路径。
 *
 * 旧的 writeSessionExport() 在会话结束时同步做三件事：
 *   buildSessionExport（扫描审计 + 序列化 ≈ 数百 KB）+ mkdirSync + writeFileSync + chmodSync，
 * 共享盘上 p50 4.3 ms / p99 6.1 ms，全部落在事件循环上。
 *
 * 现在：入队立刻返回文件名（文件名只由 sessionId 决定，可预测），
 * 构建与写盘在 setImmediate 之后按队列串行执行（并发度 1，避免 FD/IO 抖动），
 * 关闭服务时用 drain() 等队列清空，保证已有文件不丢。
 */
export function createExportWriter({ exportDir, mode = EXPORT_MODE, maxPending = 4000 } = {}) {
  const dir = resolve(exportDir);
  const stats = {
    queued: 0,
    written: 0,
    failed: 0,
    pending: 0,
    maxPending: 0,
    buildMsTotal: 0,
    writeMsTotal: 0,
    lastError: null
  };
  let chain = Promise.resolve();
  let closed = false;

  function enqueue({ service, session, run = null }) {
    const file = resolve(dir, `${session.id}.json`);
    if (closed) return { file, error: 'writer_closed' };
    if (stats.pending >= maxPending) {
      stats.failed += 1;
      stats.lastError = 'export_queue_full';
      return { file, error: 'export_queue_full' };
    }
    stats.queued += 1;
    stats.pending += 1;
    if (stats.pending > stats.maxPending) stats.maxPending = stats.pending;
    chain = chain.then(async () => {
      const buildStartedAt = performance.now();
      try {
        const payload = buildSessionExport({ service, session, run });
        const text = `${JSON.stringify(payload, null, 2)}\n`;
        const buildMs = performance.now() - buildStartedAt;
        const writeStartedAt = performance.now();
        await mkdir(dir, { recursive: true });
        await writeFile(file, text, { mode });
        await chmod(file, mode);
        stats.written += 1;
        stats.buildMsTotal += buildMs;
        stats.writeMsTotal += performance.now() - writeStartedAt;
      } catch (err) {
        stats.failed += 1;
        stats.lastError = err?.message ?? String(err);
      } finally {
        stats.pending -= 1;
      }
    });
    return { file };
  }

  async function drain() {
    await chain.catch(() => {});
    return { ...stats };
  }

  function close() {
    closed = true;
  }

  return { enqueue, drain, close, stats };
}
