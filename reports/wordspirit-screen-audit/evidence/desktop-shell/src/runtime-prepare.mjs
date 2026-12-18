import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveCliEntrypoint } from './entrypoints.mjs';

/**
 * 随包 M1 保留 WebSocket 修复；这里只做目标校验，不覆盖业务源码。
 * 每次启动复制到独立可写目录，保证只读安装目录与原始 vendor 不被修改。
 */
export function prepareM1Runtime({ sourceDir, runtimeDir, resetAudit = true }) {
  const entrypoint = resolveCliEntrypoint(sourceDir);
  const wsFile = join(sourceDir, 'vendor', 'node-bridge', 'src', 'ws.mjs');
  if (!entrypoint) throw new Error(`M1 CLI 入口不存在（wordspirit / skydive）：${join(sourceDir, 'bin')}`);
  if (!existsSync(wsFile)) throw new Error(`M1 WebSocket 实现不存在：${wsFile}`);

  const ws = readFileSync(wsFile, 'utf8');
  if (ws.includes('0x80 | payloadLength') || ws.includes('0x80 | 126') || ws.includes('0x80 | 127')) {
    throw new Error('M1 缺少服务端 WebSocket 去掩码修复，拒绝启动');
  }
  if (!ws.includes("this.listenerCount('error') > 0")) {
    throw new Error('M1 缺少断连错误保护，拒绝启动');
  }

  cpSync(sourceDir, runtimeDir, {
    recursive: true,
    force: true,
    filter(source) {
      return !/[\\/](tests|test-results|\.runtime|var)[\\/]/.test(source);
    }
  });
  const dataDir = join(runtimeDir, 'var', 'app');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(dataDir, 'exports'), { recursive: true });
  if (resetAudit) writeFileSync(join(dataDir, 'audit.jsonl'), '', { mode: 0o600 });
  return {
    cwd: runtimeDir,
    entrypoint: resolveCliEntrypoint(runtimeDir),
    auditFile: join(dataDir, 'audit.jsonl'),
    exportDir: join(dataDir, 'exports'),
    logFile: join(dataDir, 'm1.log')
  };
}
