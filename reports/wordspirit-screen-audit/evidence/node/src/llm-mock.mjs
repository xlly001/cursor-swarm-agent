/**
 * Mock LLM：确定性的流式输出，用于把「ASR → LLM → 工具调用 → 动作队列 → 确认/叫停」整条链路跑通。
 *
 * 刻意不做任何网络请求。意图识别是几条正则，目的是让 demo 与测试能稳定复现
 * 「普通回答 / 触发工具 / 需要二次确认 / 用户叫停」四类路径。
 */

export const MOCK_MODEL = 'mock-llm-1';

const APP_PATTERNS = [/打开\s*([^\s，。,.]+)/, /启动\s*([^\s，。,.]+)/, /(?:launch|open)\s+([a-z0-9_.-]+)/i];
const VOLUME_PATTERN = /(?:音量|volume)[^\d]{0,8}(\d{1,3})/i;

function pickApp(text) {
  for (const pattern of APP_PATTERNS) {
    const match = text.match(pattern);
    if (match && match[1]) return match[1].replace(/[的了吧呢呀]$/u, '');
  }
  return text.match(/打开|启动|launch|open/i) ? '音乐' : null;
}

/** 静态计划：给定文本，返回回复文本、工具调用与意图标记。 */
export function planReply({ prompt, allowTools = true } = {}) {
  const text = String(prompt ?? '').trim();
  const intents = [];
  const toolCalls = [];

  if (!text) {
    return {
      text: '我没有听到有效内容，请再说一次。',
      toolCalls,
      intents: ['empty'],
      model: MOCK_MODEL
    };
  }

  if (/停止|取消|叫停|别动|abort|stop|cancel/i.test(text)) {
    intents.push('abort');
    return { text: '好的，已经停下当前动作。', toolCalls, intents, model: MOCK_MODEL };
  }

  const volumeMatch = text.match(VOLUME_PATTERN);
  if (volumeMatch) {
    intents.push('device.set_volume');
    const level = Math.min(100, Math.max(0, Number(volumeMatch[1])));
    if (allowTools) toolCalls.push({ name: 'device.set_volume', arguments: { level } });
    return { text: `把音量调到 ${level}。`, toolCalls, intents, model: MOCK_MODEL };
  }

  if (/删除|清空|delete|remove/i.test(text)) {
    intents.push('file.delete');
    const captured = (text.match(/删除\s*([^\s，。]+)/) ?? [])[1] ?? '';
    const target = captured ? captured.replace(/[。，,]$/u, '') : '~/Downloads/demo.txt';
    if (allowTools) toolCalls.push({ name: 'file.delete', arguments: { path: target } });
    return {
      text: `准备删除 ${target}，这是不可撤销操作，需要你确认。`,
      toolCalls,
      intents,
      model: MOCK_MODEL
    };
  }

  const app = pickApp(text);
  if (app) {
    intents.push('app.launch');
    if (allowTools) toolCalls.push({ name: 'app.launch', arguments: { app } });
    return { text: `正在为你打开 ${app}。`, toolCalls, intents, model: MOCK_MODEL };
  }

  if (/几点|时间|time/i.test(text)) {
    intents.push('time');
    const clock = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    return { text: `现在是 ${clock}。`, toolCalls, intents, model: MOCK_MODEL };
  }

  intents.push('chat');
  return {
    text: `收到："${text}"。这是本地 mock 模型的流式回复，用来验证语音桥接、工具调用与背压链路。`,
    toolCalls,
    intents,
    model: MOCK_MODEL
  };
}

/**
 * 流式产出：先逐个 delta 吐正文，最后给出 tool_calls 与 done。
 * `signal` 中止时立刻停止产出（不是抛错），由调用方标记 aborted。
 */
export async function* mockStream({ prompt, allowTools = true, delayMs = 12, chunkChars = 3, signal } = {}) {
  const plan = planReply({ prompt, allowTools });
  let emitted = '';
  for (let index = 0; index < plan.text.length; index += chunkChars) {
    if (signal?.aborted) return;
    const piece = plan.text.slice(index, index + chunkChars);
    emitted += piece;
    yield { type: 'delta', text: piece };
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  for (const call of plan.toolCalls) {
    if (signal?.aborted) return;
    yield { type: 'tool_call', name: call.name, arguments: call.arguments };
  }
  yield {
    type: 'done',
    text: emitted,
    toolCalls: plan.toolCalls,
    intents: plan.intents,
    model: plan.model
  };
}
