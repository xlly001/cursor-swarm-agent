import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveCliEntrypoint } from './entrypoints.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const SOURCE_ROOT = resolve(HERE, '..');

/** 开发树与 app.asar 内使用只读资源；M1 运行时必须复制到可写目录。 */
export function resourceRoot(appPath = SOURCE_ROOT, packaged = false) {
  if (!packaged) return appPath;
  return join(process.resourcesPath, 'vendor');
}

export function resolveResources({ appPath = SOURCE_ROOT, packaged = false } = {}) {
  const root = resourceRoot(appPath, packaged);
  const candidates = [
    {
      m1Source: join(root, 'vendor', 'm1'),
      webRoot: join(root, 'vendor', 'app', 'web')
    },
    {
      m1Source: join(root, 'm1'),
      webRoot: join(root, 'app', 'web')
    }
  ];
  const found = candidates.find((item) =>
    resolveCliEntrypoint(item.m1Source) !== null &&
    existsSync(join(item.webRoot, 'index.html'))
  );
  if (!found) {
    throw new Error(`找不到 M1/HUD 运行资源（resourceRoot=${root}）`);
  }
  return found;
}

export function defaultPorts(env = process.env) {
  return {
    m1Port: parsePort(env.WORDSPIRIT_M1_PORT ?? env.SKYDIVE_M1_PORT, 4587),
    webPort: parsePort(env.WORDSPIRIT_WEB_PORT ?? env.SKYDIVE_WEB_PORT, 4600)
  };
}

export function parsePort(value, fallback) {
  if (value === undefined || value === '') return fallback;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`非法端口：${value}`);
  }
  return port;
}
