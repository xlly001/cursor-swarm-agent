/**
 * 平台层 sidecar 客户端。
 *
 * Node 不直接调用 xdotool / UIA / AppleScript：所有平台差异留在 Python 平台层
 * （`skydive_platform`）。这里只负责：
 *   - 启动 `python3 -m skydive_platform.bridge`（stdin/stdout 行协议）；
 *   - 把 JSON-RPC 方法转成一次请求，并处理超时/进程退出；
 *   - 把 sidecar 的结构化失败原样上报，不静默降级成"成功"。
 *
 * 进程按需启动（第一次调用时），sidecar 退出后下次调用自动重启；
 * 请求级超时会杀掉进程并拒绝所有未决请求，避免半死状态继续执行动作。
 */

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { envValue } from './compat.mjs';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const DEFAULT_PLATFORM_DIR = fileURLToPath(new URL('../../platform/', import.meta.url));
const MAX_STDERR = 8192;

export class PlatformUnavailableError extends Error {
  constructor(message, detail = '') {
    super(message);
    this.name = 'PlatformUnavailableError';
    this.code = 'PLATFORM_UNAVAILABLE';
    this.data = { code: this.code, detail };
  }
}

export class PlatformRpcError extends Error {
  constructor(code, message, data) {
    super(message);
    this.name = 'PlatformRpcError';
    this.code = code;
    this.data = data;
  }
}

export class PlatformBridge {
  constructor(options = {}) {
    this.platformDir = options.platformDir ?? envValue('PLATFORM_DIR') ?? DEFAULT_PLATFORM_DIR;
    this.python = options.python ?? envValue('PLATFORM_PYTHON') ?? 'python3';
    this.mode = options.mode ?? envValue('PLATFORM_MODE') ?? 'auto';
    this.locale = options.locale ?? envValue('PLATFORM_LOCALE') ?? '';
    this.submitAllowlist =
      options.submitAllowlist ?? envValue('SUBMIT_ALLOWLIST') ?? '';
    this.allowSubmit = options.allowSubmit ?? envValue('ALLOW_SUBMIT') ?? '';
    this.previewTtlMs = options.previewTtlMs ?? envValue('PREVIEW_TTL_MS') ?? '';
    this.defaultTimeoutMs = options.timeoutMs ?? 15000;
    this.child = null;
    this.pending = new Map();
    this.seq = 0;
    this.buffer = '';
    this.stderr = '';
    this.lastError = null;
    this.spawnCount = 0;
    this.statusCache = null;
    this.statusAt = 0;
    this.closed = false;
  }

  get running() {
    return this.child !== null && this.child.exitCode === null && !this.child.killed;
  }

  /** 当前进程状态（不触发启动）。 */
  snapshot() {
    return {
      running: this.running,
      pid: this.child?.pid ?? null,
      platformDir: this.platformDir,
      python: this.python,
      mode: this.mode,
      submitAllowlist: this.submitAllowlist ? String(this.submitAllowlist).split(',').map((item) => item.trim()).filter(Boolean) : [],
      allowSubmit: String(this.allowSubmit) === 'true' || String(this.allowSubmit) === '1',
      pending: this.pending.size,
      spawnCount: this.spawnCount,
      lastError: this.lastError,
      stderrTail: this.stderr.slice(-600)
    };
  }

  async status({ fresh = false } = {}) {
    const now = Date.now();
    if (!fresh && this.statusCache && now - this.statusAt < 1000) return this.statusCache;
    const status = await this.request('bridge.status', {}, { timeoutMs: 15000 });
    this.statusCache = status;
    this.statusAt = now;
    return status;
  }

  context({ options = undefined, resetAbort = true, sessionId = undefined } = {}) {
    return this.request(
      'screen.context',
      { options, resetAbort, sessionId },
      { timeoutMs: 12000 }
    );
  }

  preview(action, { contextFingerprint = undefined, sessionId = undefined } = {}) {
    return this.request(
      'action.preview',
      { action, contextFingerprint, sessionId },
      { timeoutMs: 12000 }
    );
  }

  execute({ previewId, approval = null, sessionId = undefined }) {
    return this.request('action.execute', { previewId, approval, sessionId }, { timeoutMs: 20000 });
  }

  abort({ reason = 'action_abort', sessionId = undefined } = {}) {
    return this.request('action.abort', { reason, sessionId }, { timeoutMs: 5000 });
  }

  debug(params) {
    return this.request('platform.debug', params, { timeoutMs: 5000 });
  }

  request(method, params = {}, { timeoutMs = this.defaultTimeoutMs } = {}) {
    if (this.closed) {
      return Promise.reject(new PlatformUnavailableError('平台 sidecar 已关闭'));
    }
    this.#ensureStarted();
    const id = `p-${++this.seq}`;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const err = new PlatformUnavailableError(`平台 sidecar 请求超时：${method}`, `${timeoutMs}ms`);
        this.#kill(err);
        reject(err);
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.child.stdin.write(`${payload}\n`);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new PlatformUnavailableError(`写入平台 sidecar 失败：${err?.message ?? err}`));
      }
    });
  }

  async close() {
    this.closed = true;
    if (!this.child) return;
    const child = this.child;
    this.#rejectAll(new PlatformUnavailableError('平台 sidecar 已关闭'));
    this.child = null;
    child.stdin.end();
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 1000);
      timer.unref?.();
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  // -- 内部 ---------------------------------------------------------------

  #ensureStarted() {
    if (this.running) return;
    const env = {
      ...process.env,
      PYTHONPATH: [this.platformDir, process.env.PYTHONPATH].filter(Boolean).join(':'),
      PYTHONIOENCODING: 'utf-8',
      PYTHONUNBUFFERED: '1',
      WORDSPIRIT_PLATFORM_MODE: this.mode,
      SKYDIVE_PLATFORM_MODE: this.mode
    };
    if (this.locale) {
      env.WORDSPIRIT_PLATFORM_LOCALE = this.locale;
      env.SKYDIVE_PLATFORM_LOCALE = this.locale;
    }
    if (this.submitAllowlist) {
      env.WORDSPIRIT_SUBMIT_ALLOWLIST = String(this.submitAllowlist);
      env.SKYDIVE_SUBMIT_ALLOWLIST = String(this.submitAllowlist);
    }
    if (this.allowSubmit) {
      env.WORDSPIRIT_ALLOW_SUBMIT = String(this.allowSubmit);
      env.SKYDIVE_ALLOW_SUBMIT = String(this.allowSubmit);
    }
    if (this.previewTtlMs) {
      env.WORDSPIRIT_PREVIEW_TTL_MS = String(this.previewTtlMs);
      env.SKYDIVE_PREVIEW_TTL_MS = String(this.previewTtlMs);
    }

    const newPackageDir = join(this.platformDir, 'wordspirit_platform');
    const moduleName = existsSync(join(newPackageDir, 'bridge.py'))
      ? 'wordspirit_platform.bridge'
      : 'skydive_platform.bridge';
    let child;
    try {
      child = spawn(this.python, ['-m', moduleName, '--mode', this.mode], {
        cwd: this.platformDir,
        env,
        stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch (err) {
      throw new PlatformUnavailableError(`无法启动平台 sidecar：${err?.message ?? err}`);
    }
    this.child = child;
    this.spawnCount += 1;
    this.buffer = '';
    this.stderr = '';
    this.statusCache = null;

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this.#ingest(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      this.stderr = (this.stderr + chunk).slice(-MAX_STDERR);
    });
    child.on('error', (err) => {
      this.lastError = err?.message ?? String(err);
      this.#rejectAll(new PlatformUnavailableError(`平台 sidecar 启动失败：${this.lastError}`));
      this.child = null;
    });
    child.on('exit', (code, signal) => {
      this.lastError = `sidecar exited code=${code} signal=${signal}`;
      this.#rejectAll(new PlatformUnavailableError(`平台 sidecar 已退出（${code ?? signal}）`, this.stderr.slice(-600)));
      if (this.child === child) this.child = null;
    });
  }

  #ingest(chunk) {
    this.buffer += chunk;
    let index = this.buffer.indexOf('\n');
    while (index !== -1) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      index = this.buffer.indexOf('\n');
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        this.stderr = (this.stderr + `\n[unparsed] ${line}`).slice(-MAX_STDERR);
        continue;
      }
      this.#settle(message);
    }
  }

  #settle(message) {
    const record = this.pending.get(message.id);
    if (!record) return;
    clearTimeout(record.timer);
    this.pending.delete(message.id);
    if (message.error) {
      const data = message.error.data ?? {};
      record.reject(
        new PlatformRpcError(
          data.code ?? message.error.code ?? 'PLATFORM_RPC_ERROR',
          message.error.message ?? '平台 sidecar 返回错误',
          data
        )
      );
      return;
    }
    record.resolve(message.result ?? {});
  }

  #rejectAll(err) {
    for (const [id, record] of this.pending) {
      clearTimeout(record.timer);
      this.pending.delete(id);
      record.reject(err);
    }
  }

  #kill(reason) {
    if (!this.child) return;
    const child = this.child;
    this.child = null;
    this.lastError = reason?.message ?? String(reason);
    try {
      child.kill('SIGKILL');
    } catch {
      // 进程可能已退出。
    }
    this.#rejectAll(reason);
  }
}
