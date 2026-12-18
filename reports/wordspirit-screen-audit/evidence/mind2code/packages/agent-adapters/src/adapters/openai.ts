/**
 * OpenAI Chat Completions 兼容适配器
 *
 * 覆盖：DeepSeek / 阿里百炼 / 火山方舟 / OpenAI / Ollama / LM Studio / vLLM。
 * 支持 SSE 流式；传输层不支持流时自动回退为一次性响应。
 */

import {
  AgentAdapterError,
  truncate,
} from '../errors';
import { BaseAgentAdapter } from '../base';
import type { RunPromptResult } from '../base';
import {
  iterateSse,
  parseSseText,
  readResponseText,
  toTransportError,
} from '../runtime';
import type {
  AgentAdapterCreateContext,
  AgentDescriptor,
  AgentHealth,
  AgentPreset,
  AgentRunContext,
  FetchLikeResponse,
} from '../types';

export const OPENAI_COMPATIBLE_PRESETS: AgentPreset[] = [
  {
    id: 'deepseek',
    nameKey: 'agent.preset.deepseek.name',
    descriptionKey: 'agent.preset.deepseek.description',
    settings: {
      endpoint: 'https://api.deepseek.com/v1/chat/completions',
      model: 'deepseek-chat',
    },
  },
  {
    id: 'dashscope',
    nameKey: 'agent.preset.dashscope.name',
    descriptionKey: 'agent.preset.dashscope.description',
    settings: {
      endpoint:
        'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
      model: 'qwen-max',
    },
  },
  {
    id: 'volcengine-ark',
    nameKey: 'agent.preset.volcengine-ark.name',
    descriptionKey: 'agent.preset.volcengine-ark.description',
    settings: {
      endpoint: 'https://ark.cn-beijing.volces.com/api/v3/chat/completions',
      model: 'doubao-pro-32k',
    },
  },
  {
    id: 'ollama',
    nameKey: 'agent.preset.ollama.name',
    descriptionKey: 'agent.preset.ollama.description',
    settings: {
      endpoint: 'http://127.0.0.1:11434/v1/chat/completions',
      model: 'llama3.1',
    },
    tags: ['local'],
  },
  {
    id: 'lmstudio',
    nameKey: 'agent.preset.lmstudio.name',
    descriptionKey: 'agent.preset.lmstudio.description',
    settings: {
      endpoint: 'http://127.0.0.1:1234/v1/chat/completions',
      model: 'local-model',
    },
    tags: ['local'],
  },
  {
    id: 'openai',
    nameKey: 'agent.preset.openai.name',
    descriptionKey: 'agent.preset.openai.description',
    settings: {
      endpoint: 'https://api.openai.com/v1/chat/completions',
      model: 'gpt-4o-mini',
    },
  },
  // —— v2.6.1：更多云服务商（模型为示例，按账号可用项调整） ——
  {
    id: 'gemini',
    nameKey: 'agent.preset.gemini.name',
    descriptionKey: 'agent.preset.gemini.description',
    settings: {
      endpoint:
        'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
      model: 'gemini-2.0-flash',
    },
  },
  {
    id: 'moonshot',
    nameKey: 'agent.preset.moonshot.name',
    descriptionKey: 'agent.preset.moonshot.description',
    settings: {
      endpoint: 'https://api.moonshot.cn/v1/chat/completions',
      model: 'moonshot-v1-8k',
    },
  },
  {
    id: 'zhipu',
    nameKey: 'agent.preset.zhipu.name',
    descriptionKey: 'agent.preset.zhipu.description',
    settings: {
      endpoint: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
      model: 'glm-4-flash',
    },
  },
  {
    id: 'groq',
    nameKey: 'agent.preset.groq.name',
    descriptionKey: 'agent.preset.groq.description',
    settings: {
      endpoint: 'https://api.groq.com/openai/v1/chat/completions',
      model: 'llama-3.3-70b-versatile',
    },
  },
  {
    id: 'mistral',
    nameKey: 'agent.preset.mistral.name',
    descriptionKey: 'agent.preset.mistral.description',
    settings: {
      endpoint: 'https://api.mistral.ai/v1/chat/completions',
      model: 'mistral-large-latest',
    },
  },
  {
    id: 'together',
    nameKey: 'agent.preset.together.name',
    descriptionKey: 'agent.preset.together.description',
    settings: {
      endpoint: 'https://api.together.xyz/v1/chat/completions',
      model: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
    },
  },
  {
    id: 'openrouter',
    nameKey: 'agent.preset.openrouter.name',
    descriptionKey: 'agent.preset.openrouter.description',
    settings: {
      endpoint: 'https://openrouter.ai/api/v1/chat/completions',
      model: 'openai/gpt-4o-mini',
    },
  },
  // —— v2.6.1：本地推理服务（模型由本机已加载模型决定，不预设） ——
  {
    id: 'vllm',
    nameKey: 'agent.preset.vllm.name',
    descriptionKey: 'agent.preset.vllm.description',
    settings: {
      endpoint: 'http://127.0.0.1:8000/v1/chat/completions',
    },
    tags: ['local'],
  },
  {
    id: 'llamacpp',
    nameKey: 'agent.preset.llamacpp.name',
    descriptionKey: 'agent.preset.llamacpp.description',
    settings: {
      endpoint: 'http://127.0.0.1:8080/v1/chat/completions',
    },
    tags: ['local'],
  },
];

export const OPENAI_COMPATIBLE_DESCRIPTOR: AgentDescriptor = {
  id: 'openai-compatible',
  nameKey: 'agent.openai.name',
  descriptionKey: 'agent.openai.description',
  vendor: 'openai-compatible',
  transport: 'http',
  capabilities: {
    streaming: true,
    multiTurn: true,
    workspaceWrite: false,
    toolCalls: false,
    cancel: true,
    local: false,
  },
  settings: [
    {
      key: 'endpoint',
      type: 'string',
      labelKey: 'agent.field.endpoint.label',
      descriptionKey: 'agent.field.endpoint.description',
      placeholderKey: 'agent.field.endpoint.placeholder',
      required: true,
    },
    {
      key: 'model',
      type: 'string',
      labelKey: 'agent.field.model.label',
      descriptionKey: 'agent.field.model.description',
      placeholderKey: 'agent.field.model.placeholder',
      required: true,
    },
    {
      key: 'apiKey',
      type: 'password',
      labelKey: 'agent.field.apiKey.label',
      descriptionKey: 'agent.field.apiKey.description',
      placeholderKey: 'agent.field.apiKey.placeholder',
      secret: true,
      secretEnv: 'MIND2CODE_OPENAI_API_KEY',
    },
    {
      key: 'systemPrompt',
      type: 'textarea',
      labelKey: 'agent.field.systemPrompt.label',
      descriptionKey: 'agent.field.systemPrompt.description',
      defaultKey: 'agent.openai.defaultSystemPrompt',
    },
    {
      key: 'stream',
      type: 'boolean',
      labelKey: 'agent.field.stream.label',
      descriptionKey: 'agent.field.stream.description',
      default: true,
    },
    {
      key: 'temperature',
      type: 'number',
      labelKey: 'agent.field.temperature.label',
      descriptionKey: 'agent.field.temperature.description',
      default: 0.2,
      min: 0,
      max: 2,
      step: 0.1,
    },
    {
      key: 'timeoutMs',
      type: 'number',
      labelKey: 'agent.field.timeoutMs.label',
      descriptionKey: 'agent.field.timeoutMs.description',
      default: 60000,
      min: 1000,
      max: 600000,
      step: 1000,
    },
  ],
  presets: OPENAI_COMPATIBLE_PRESETS,
  tags: ['remote', 'http'],
};

interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

const MAX_HISTORY_MESSAGES = 20;

export class OpenAICompatibleAdapter extends BaseAgentAdapter {
  private history: ChatMessage[] = [];

  constructor(ctx: AgentAdapterCreateContext) {
    super(ctx);
    const systemPrompt = String(this.settings.systemPrompt ?? '').trim();
    if (systemPrompt) {
      this.history.push({ role: 'system', content: systemPrompt });
    }
  }

  protected async runPrompt(
    prompt: string,
    ctx: AgentRunContext
  ): Promise<RunPromptResult> {
    // 先构造候选历史，只有请求成功后才真正写回，避免失败请求污染上下文
    const messages: ChatMessage[] = [
      ...this.history,
      { role: 'user', content: prompt },
    ];

    const stream = Boolean(this.settings.stream);
    const body = JSON.stringify({
      model: this.model,
      messages,
      temperature: this.temperature,
      stream,
    });

    let response: FetchLikeResponse;
    try {
      response = await this.runtime.fetch(this.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(stream ? { Accept: 'text/event-stream' } : {}),
          ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
        },
        body,
        signal: ctx.signal,
      });
    } catch (err) {
      throw toTransportError(err, ctx.signal);
    }

    if (!response.ok) {
      const raw = await readResponseText(response);
      throw new AgentAdapterError('HTTP', 'agent.error.HTTP', {
        status: response.status,
        detail: truncate(raw),
      });
    }

    let content = '';
    let streamed = false;

    if (stream && response.body) {
      streamed = true;
      for await (const message of iterateSse(response.body)) {
        if (isDone(message.data)) break;
        const streamError = extractOpenAIStreamError(message.data);
        if (streamError) {
          throw new AgentAdapterError('HTTP', 'agent.error.HTTP', {
            status: 200,
            detail: truncate(streamError),
          });
        }
        const delta = extractOpenAIDelta(message.data);
        if (delta) {
          content += delta;
          ctx.emitDelta(delta);
        }
      }
    } else {
      const raw = await readResponseText(response);
      if (stream) {
        ctx.log('info', 'agent.log.streamFallback');
      }
      const parsed = parseOpenAIResponseText(raw, text => ctx.emitDelta(text));
      content = parsed.content;
      streamed = parsed.streamed;
    }

    const assistantMessage: ChatMessage = { role: 'assistant', content };
    this.history = [...messages, assistantMessage];
    this.trimHistory();

    return { output: content, model: this.model, streamed };
  }

  async checkHealth(): Promise<AgentHealth> {
    const checkedAt = Date.now();
    let url: URL;
    try {
      url = new URL(this.endpoint);
    } catch {
      return {
        ok: false,
        status: 'unavailable',
        messageKey: 'agent.health.invalidEndpoint',
        params: { endpoint: this.endpoint },
        checkedAt,
      };
    }

    const isLocal = ['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]'].includes(
      url.hostname
    );
    if (!this.apiKey && !isLocal) {
      return {
        ok: true,
        status: 'degraded',
        messageKey: 'agent.health.missingApiKey',
        checkedAt,
      };
    }

    return {
      ok: true,
      status: 'ready',
      messageKey: 'agent.health.ready',
      checkedAt,
    };
  }

  protected async disposeAdapter(): Promise<void> {
    this.history = this.history.slice(0, 1);
  }

  private get endpoint(): string {
    return String(this.settings.endpoint ?? '').trim();
  }

  private get model(): string {
    return String(this.settings.model ?? '').trim();
  }

  private get apiKey(): string {
    return String(this.settings.apiKey ?? '').trim();
  }

  private get temperature(): number {
    const value = this.settings.temperature;
    return typeof value === 'number' ? value : 0.2;
  }

  private trimHistory(): void {
    const system = this.history.filter(message => message.role === 'system');
    const turns = this.history.filter(message => message.role !== 'system');
    this.history = [...system.slice(0, 1), ...turns.slice(-MAX_HISTORY_MESSAGES)];
  }
}

export function createOpenAICompatibleAdapter(
  ctx: AgentAdapterCreateContext
): OpenAICompatibleAdapter {
  return new OpenAICompatibleAdapter(ctx);
}

// ============ 响应解析（导出便于测试） ============

function isDone(data: string): boolean {
  return data.trim() === '[DONE]';
}

export function extractOpenAIDelta(data: string): string {
  if (!data || isDone(data)) return '';
  try {
    const parsed = JSON.parse(data) as {
      choices?: Array<{ delta?: { content?: string }; text?: string }>;
    };
    const choice = parsed.choices?.[0];
    return choice?.delta?.content ?? choice?.text ?? '';
  } catch {
    return '';
  }
}

/** 部分服务在流式过程中返回 {"error": {...}}，需要显式中断 */
export function extractOpenAIStreamError(data: string): string | undefined {
  if (!data || isDone(data)) return undefined;
  try {
    const parsed = JSON.parse(data) as {
      error?: string | { message?: string };
    };
    if (!parsed.error) return undefined;
    if (typeof parsed.error === 'string') return parsed.error;
    return parsed.error.message ?? 'stream error';
  } catch {
    return undefined;
  }
}

export interface ParsedOpenAIResponse {
  content: string;
  streamed: boolean;
}

/**
 * 解析一次性响应体：优先按 SSE 处理（部分网关在 stream=true 时
 * 仍返回整段 SSE 文本），否则按标准 JSON 解析。
 */
export function parseOpenAIResponseText(
  raw: string,
  emitDelta?: (text: string) => void
): ParsedOpenAIResponse {
  const messages = parseSseText(raw);
  if (messages.length > 0) {
    let content = '';
    for (const message of messages) {
      if (isDone(message.data)) break;
      const streamError = extractOpenAIStreamError(message.data);
      if (streamError) {
        throw new AgentAdapterError('HTTP', 'agent.error.HTTP', {
          status: 200,
          detail: truncate(streamError),
        });
      }
      const delta = extractOpenAIDelta(message.data);
      if (!delta) continue;
      content += delta;
      emitDelta?.(delta);
    }
    return { content, streamed: true };
  }

  return { content: parseOpenAIJson(raw), streamed: false };
}

export function parseOpenAIJson(raw: string): string {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new AgentAdapterError('PARSE', 'agent.error.PARSE', {
      detail: truncate(raw, 200),
    });
  }

  const typed = data as {
    choices?: Array<{ message?: { content?: unknown } }>;
    error?: { message?: string };
  };

  if (typed.error) {
    throw new AgentAdapterError('HTTP', 'agent.error.HTTP', {
      status: 200,
      detail: truncate(typed.error.message ?? '', 200),
    });
  }

  const content = typed.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(part => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          const text = (part as { text?: unknown }).text;
          if (typeof text === 'string') return text;
        }
        return '';
      })
      .join('');
  }

  throw new AgentAdapterError('PARSE', 'agent.error.PARSE', {
    detail: truncate(raw, 200),
  });
}
