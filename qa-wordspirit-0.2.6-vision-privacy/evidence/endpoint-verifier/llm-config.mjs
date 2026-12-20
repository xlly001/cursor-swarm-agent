/** live-loop 视觉模型配置：env > ~/.wordspirit/config/llm.json > 默认值。 */

import {
  chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { assertSafeEndpointUrl } from './endpoint-security.mjs';

export const DEFAULT_LLM_BASE_URL = 'https://api.openai.com/v1';
export const DEFAULT_LLM_MODEL = 'gpt-4o-mini';
const SECRET_FIELDS = new Set(['apiKey']);

export class LlmConfigError extends Error {
  constructor(code, message, fields = []) {
    super(message);
    this.name = 'LlmConfigError';
    this.code = code;
    this.fields = fields;
  }

  toJSON() {
    return { ok: false, code: this.code, error: this.code, message: this.message, fields: this.fields };
  }
}

function clean(value) {
  return typeof value === 'string' ? value.trim() : '';
}

export function defaultLlmConfigFile(env = process.env) {
  const home = clean(env.HOME) || clean(env.USERPROFILE) || homedir();
  return join(home, '.wordspirit', 'config', 'llm.json');
}

function readFileConfig(file) {
  if (!file || !existsSync(file)) return { values: {}, fileMode: null };
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (cause) {
    throw new LlmConfigError('LLM_CONFIG_FILE_UNREADABLE', '无法读取 LLM 配置文件', ['configFile'], { cause });
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new LlmConfigError('LLM_CONFIG_FILE_INVALID', 'LLM 配置文件不是有效 JSON', ['configFile']);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new LlmConfigError('LLM_CONFIG_FILE_INVALID', 'LLM 配置根节点必须是对象', ['configFile']);
  }
  const values = parsed.llm && typeof parsed.llm === 'object' && !Array.isArray(parsed.llm)
    ? parsed.llm : parsed;
  let fileMode = null;
  try {
    fileMode = statSync(file).mode & 0o777;
    if (process.platform !== 'win32' && fileMode & 0o077) {
      chmodSync(file, 0o600);
      fileMode = 0o600;
    }
  } catch { /* 权限展示不是决策依据；保存时会再次强制 0600 */ }
  return { values, fileMode };
}

function firstEnv(env, names) {
  for (const name of names) {
    const value = clean(env[name]);
    if (value) return { value, source: `env:${name}` };
  }
  return { value: '', source: null };
}

export function normalizeBaseUrl(value, security = {}) {
  const raw = clean(value).replace(/\/+$/, '');
  if (!raw) return '';
  try {
    const url = assertSafeEndpointUrl(raw, security);
    return url.toString().replace(/\/+$/, '');
  } catch (err) {
    if (err instanceof LlmConfigError) throw err;
    if (err.code === 'LLM_ENDPOINT_ADDRESS_BLOCKED') {
      throw new LlmConfigError(err.code, err.message, ['baseUrl']);
    }
    const wrapped = new LlmConfigError('LLM_CONFIG_INVALID', err.message, ['baseUrl']);
    wrapped.endpointCode = err.code || 'LLM_ENDPOINT_INVALID';
    throw wrapped;
  }
}

export function endpointSecurityFromEnv(env = process.env) {
  const allowLoopback = env.WORDSPIRIT_LLM_ALLOW_LOOPBACK === '1';
  return {
    allowLoopback,
    // 本地模型开关同时允许 loopback HTTP；HTTPS loopback 也必须经过同一开关。
    allowInsecureHttp: allowLoopback
  };
}

function normalizePlannerMode(value, hasKey) {
  const raw = clean(value).toLowerCase();
  if (!raw) return hasKey ? 'openai' : 'local';
  if (raw === 'openai' || raw === 'real' || raw === 'openai-compatible' || raw === 'vision') return 'openai';
  if (raw === 'mock' || raw === 'scripted') return 'mock';
  if (raw === 'local' || raw === 'semantic') return 'local';
  if (raw === 'auto' || raw === 'local-auto-vision') return 'auto';
  throw new LlmConfigError('LLM_CONFIG_INVALID', 'planner 模式只能是 openai/auto/local/mock', ['mode']);
}

export function loadLlmConfig(env = process.env, options = {}) {
  const configFile = resolve(options.configFile || clean(env.WORDSPIRIT_LLM_CONFIG) || defaultLlmConfigFile(env));
  const { values: file, fileMode } = options.fileValues
    ? { values: options.fileValues, fileMode: options.fileMode ?? null }
    : readFileConfig(configFile);

  const envBase = firstEnv(env, ['WORDSPIRIT_LLM_BASE_URL', 'OPENAI_BASE_URL', 'OPENAI_API_BASE', 'LLM_BASE_URL']);
  const envModel = firstEnv(env, ['WORDSPIRIT_LLM_MODEL', 'OPENAI_MODEL', 'LLM_MODEL']);
  const envKey = firstEnv(env, ['WORDSPIRIT_LLM_API_KEY', 'OPENAI_API_KEY', 'LLM_API_KEY']);
  const envMode = firstEnv(env, ['WORDSPIRIT_PLANNER', 'WORDSPIRIT_LLM_MODE', 'LLM_MODE']);

  const security = options.security || endpointSecurityFromEnv(env);
  const baseUrl = normalizeBaseUrl(envBase.value || file.baseUrl || DEFAULT_LLM_BASE_URL, security);
  const model = clean(envModel.value || file.model || DEFAULT_LLM_MODEL);
  const apiKey = envKey.value || clean(file.apiKey);
  const configuredMode = envMode.value || clean(file.mode) || clean(file.plannerMode);
  const plannerMode = normalizePlannerMode(configuredMode, Boolean(apiKey));
  const timeoutRaw = Number(env.WORDSPIRIT_LLM_TIMEOUT_MS || file.timeoutMs || 30000);
  if (!Number.isFinite(timeoutRaw) || timeoutRaw < 3000 || timeoutRaw > 300000) {
    throw new LlmConfigError('LLM_CONFIG_INVALID', 'timeoutMs 必须在 3000..300000', ['timeoutMs']);
  }
  if (!model) throw new LlmConfigError('LLM_CONFIG_INVALID', 'model 不能为空', ['model']);

  const endpoint = /\/chat\/completions$/.test(baseUrl)
    ? baseUrl
    : `${baseUrl.replace(/\/v1$/, '')}/v1/chat/completions`;
  const missing = plannerMode === 'openai' && !apiKey ? ['apiKey'] : [];
  const config = {
    apiKey,
    baseUrl,
    model,
    mode: configuredMode || (apiKey ? 'openai' : 'mock'),
    plannerMode,
    timeoutMs: Math.round(timeoutRaw),
    security,
    // 仅进程内单元测试可注入 fetch；验收 E2E 走真实 secureFetch。
    allowInsecureTestFetch: env.WORDSPIRIT_TEST_ALLOW_INSECURE_FETCH === '1',
    endpoint,
    configFile,
    fileMode,
    apiKeySource: envKey.source || (apiKey ? 'file' : null),
    envManaged: Boolean(envKey.source),
    missing,
    get ready() { return missing.length === 0; },
    redacted() {
      return {
        baseUrl,
        model,
        plannerMode,
        timeoutMs: this.timeoutMs,
        loopbackAllowed: Boolean(this.security?.allowLoopback),
        loopbackHttpAllowed: Boolean(this.security?.allowInsecureHttp),
        endpoint,
        configFile,
        fileMode,
        apiKeyConfigured: Boolean(apiKey),
        apiKeySource: this.apiKeySource,
        envManaged: this.envManaged,
        missing: [...missing],
        ready: this.ready,
        verification: 'UNVERIFIED'
      };
    }
  };
  return config;
}

/** HUD 保存只接受白名单字段；空 apiKey 表示保留已保存/环境变量中的 key。 */
export function saveLlmConfig(input = {}, env = process.env) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new LlmConfigError('LLM_CONFIG_INVALID', '配置必须是对象');
  }
  const file = resolve(clean(env.WORDSPIRIT_LLM_CONFIG) || defaultLlmConfigFile(env));
  let existing = {};
  if (existsSync(file)) {
    const loaded = readFileConfig(file);
    existing = loaded.values;
  }
  const baseUrl = normalizeBaseUrl(
    input.baseUrl ?? existing.baseUrl ?? DEFAULT_LLM_BASE_URL,
    endpointSecurityFromEnv({ ...process.env, ...env })
  );
  const model = clean(input.model ?? existing.model ?? DEFAULT_LLM_MODEL);
  if (!model || model.length > 200) {
    throw new LlmConfigError('LLM_CONFIG_INVALID', 'model 长度必须为 1..200', ['model']);
  }
  const nextKey = clean(input.apiKey);
  if (nextKey.length > 4096) throw new LlmConfigError('LLM_CONFIG_INVALID', 'apiKey 过长', ['apiKey']);
  const section = {
    ...existing,
    baseUrl,
    model,
    ...(nextKey ? { apiKey: nextKey } : {})
  };
  const root = { llm: section };
  const directory = dirname(file);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  try { chmodSync(directory, 0o700); } catch { /* Windows 无 POSIX mode */ }
  const temporary = join(directory, `.llm-${process.pid}-${Date.now()}.tmp`);
  const serialized = `${JSON.stringify(root, null, 2)}\n`;
  writeFileSync(temporary, serialized, { mode: 0o600, flag: 'wx' });
  chmodSync(temporary, 0o600);
  renameSync(temporary, file);
  chmodSync(file, 0o600);
  const config = loadLlmConfig(env, { configFile: file });
  return config.redacted();
}

export function selectPlannerMode({ configuredMode, requestedMode = null, hasApiKey = false, allowTestOverride = false, hasTestScript = false }) {
  if (!allowTestOverride && (requestedMode || hasTestScript)) {
    throw new LlmConfigError('PLANNER_OVERRIDE_FORBIDDEN', '模型模式只能由主进程配置决定');
  }
  const mode = (allowTestOverride && requestedMode) || configuredMode;
  if (mode === 'openai' && !hasApiKey) {
    throw new LlmConfigError('VISION_API_KEY_REQUIRED', '真实视觉模式需要 API key；未切换到 MOCK/local', ['apiKey']);
  }
  if (mode === 'auto' && !hasApiKey) {
    throw new LlmConfigError('VISION_API_KEY_REQUIRED_FOR_FALLBACK', '本地规划需要视觉兜底但未配置 key；未静默使用 MOCK', ['apiKey']);
  }
  return mode;
}

export function redactSecretText(value, config) {
  let text = String(value ?? '');
  for (const secret of [config?.apiKey, ...(config?.secrets ?? [])]) {
    if (secret) text = text.split(secret).join('[REDACTED]');
  }
  return text.replace(/Bearer\s+[^\s"']+/gi, 'Bearer [REDACTED]');
}

export { SECRET_FIELDS };
