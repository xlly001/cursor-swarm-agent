/**
 * 语音会话：把 ASR、LLM、工具调用、动作队列、确认与叫停编排成一条链路。
 *
 * 状态机：idle → listening → thinking → acting → done
 *                ↘ aborted（任意阶段叫停）
 *
 * 所有可观测变化都通过 `notify()` 广播成 JSON-RPC 通知（`params.seq` 单调递增），
 * 因此 WS、SSE、stdio 三种传输拿到的是同一份事件序列。
 */

import { newId, now } from './util.mjs';
import { MockAsr } from './asr-mock.mjs';
import { mockStream, MOCK_MODEL } from './llm-mock.mjs';
import { FlowGate } from './flow.mjs';
import { RpcError, ErrorCodes } from './errors.mjs';
import { Deferred, sleep } from './util.mjs';
import { createVoiceStopMatcher } from './voice-stop.mjs';

const ACTIVE_STATES = new Set(['listening', 'thinking', 'acting']);

export class VoiceSession {
  constructor(options = {}) {
    this.id = options.id ?? newId('ses');
    this.locale = options.locale ?? 'zh-CN';
    this.audit = options.audit ?? null;
    this.confirm = options.confirm ?? null;
    this.queue = options.queue ?? null;
    this.onNotify = options.onNotify ?? null;
    this.clock = options.clock ?? now;
    this.options = {
      defaultUtterance: options.defaultUtterance ?? '打开音乐',
      autoEndMs: options.autoEndMs ?? 0,
      partialEveryMs: options.partialEveryMs ?? 320,
      mockCaptureMs: options.mockCaptureMs ?? 180,
      llmDelayMs: options.llmDelayMs ?? 12,
      llmChunkChars: options.llmChunkChars ?? 3,
      allowTools: options.allowTools !== false,
      actionTimeoutMs: options.actionTimeoutMs ?? 8000,
      confirmTimeoutMs: options.confirmTimeoutMs ?? 15000,
      maxAudioBytesPerSec: options.maxAudioBytesPerSec ?? 32000 * 8,
      backpressure: {
        highWaterBytes: options.backpressure?.highWaterBytes ?? 1024 * 1024,
        drainTimeoutMs: options.backpressure?.drainTimeoutMs ?? 3000
      },
      voiceStop: null
    };

    // 语音叫停：默认开启；只认“规范化后完全相等”的 final，不会批准任何动作。
    this.voiceStop = createVoiceStopMatcher(options.voiceStop ?? {});
    this.options.voiceStop = this.voiceStop.describe();

    this.state = 'idle';
    this.createdAt = this.clock();
    this.turnId = null;
    this.listenId = null;
    this.lastTranscript = null;
    this.lastReply = null;
    this.history = [];
    this.notifySeq = 0;
    this.listeners = new Set();
    this.transport = null;
    this.gate = null;

    this.asr = null;
    this.listenTimer = null;
    this.pendingListen = null;
    this.audioBucket = {
      tokens: this.options.maxAudioBytesPerSec * 2,
      lastRefill: this.clock()
    };
    this.stats = {
      turns: 0,
      audioBytes: 0,
      audioDroppedBytes: 0,
      partials: 0,
      deltas: 0,
      droppedDeltas: 0,
      toolCalls: 0
    };
    this.turnActive = false;
    this.abortController = null;
    this.abortResult = null;
    this.voiceStopLast = null;
  }

  snapshot() {
    return {
      sessionId: this.id,
      state: this.state,
      locale: this.locale,
      turnId: this.turnId,
      listenId: this.listenId,
      createdAt: this.createdAt,
      lastTranscript: this.lastTranscript,
      lastReply: this.lastReply,
      stats: { ...this.stats },
      backpressure: this.gate?.snapshot() ?? null,
      queue: this.queue?.snapshot() ?? null,
      pendingConfirmations: this.confirm?.list({ sessionId: this.id }) ?? []
    };
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  attachTransport(transport) {
    this.transport = transport;
  }

  detachTransport(transport) {
    if (this.transport === transport) this.transport = null;
  }

  eventsSince(seq = 0, limit = 500) {
    return this.history.filter((item) => item.seq > seq).slice(0, limit).map((item) => item.msg);
  }

  notify(method, params = {}) {
    const seq = ++this.notifySeq;
    const msg = {
      jsonrpc: '2.0',
      method,
      params: { ...params, sessionId: this.id, seq, at: this.clock() }
    };
    this.history.push({ seq, msg });
    if (this.history.length > 1000) this.history.shift();
    for (const listener of this.listeners) {
      try {
        listener(msg);
      } catch {
        // 订阅者异常不影响主链路。
      }
    }
    this.onNotify?.(msg);
    if (this.transport && this.transport.send) {
      try {
        this.transport.send(msg);
      } catch {
        // 传输已断开，历史与 SSE 仍然可用。
      }
    }
    return msg;
  }

  #setState(state, extra = {}) {
    if (this.state === state) return;
    this.state = state;
    this.notify('session.state', { state, ...extra });
  }

  #audit(type, data, meta = {}) {
    this.audit?.append(type, data, { sessionId: this.id, ...meta });
  }

  /** —— ASR —— */

  beginListening({ sampleRate = 16000, autoEndMs = null, autoRun = false, utterance = null } = {}) {
    if (this.state === 'aborted' || this.state === 'closed') {
      throw new RpcError(ErrorCodes.SESSION_ABORTED, '会话已叫停或关闭，不再接受新的聆听', {
        state: this.state
      });
    }
    if (this.state === 'listening') {
      throw new RpcError(ErrorCodes.SESSION_BUSY, '已经在一轮聆听中', { listenId: this.listenId });
    }
    const listenId = newId('asr');
    const text = utterance ?? this.options.defaultUtterance;
    this.listenId = listenId;
    this.asr = new MockAsr({
      utterance: text,
      sampleRate,
      partialEveryMs: this.options.partialEveryMs,
      locale: this.locale,
      listenId,
      startedAt: this.clock()
    });
    this.pendingListen = null;
    // 新的一轮聆听意味着叫停已结束：允许下一次 abort 重新生效。
    this.abortResult = null;
    this.audioBucket = { tokens: this.options.maxAudioBytesPerSec * 2, lastRefill: this.clock() };
    this.#clearListenTimer();
    this.#setState('listening', { listenId, sampleRate });
    this.#audit('asr.listening', { listenId, sampleRate, format: 'pcm16' });
    this.notify('asr.start', { listenId, sampleRate, format: 'pcm16le', locale: this.locale });

    const budget = Number(autoEndMs ?? this.options.autoEndMs);
    if (budget > 0) {
      this.#armAutoEnd(budget, autoRun);
    }
    return { listenId, sampleRate, state: this.state };
  }

  #armAutoEnd(ms, autoRun) {
    this.#clearListenTimer();
    this.listenTimer = setTimeout(() => {
      this.listenTimer = null;
      try {
        const result = this.endListening();
        if (autoRun && result.text) {
          void this.runTurn({ text: result.text, source: 'asr' });
        }
      } catch {
        // 已经结束或已中止，忽略。
      }
    }, ms);
    this.listenTimer.unref?.();
  }

  #clearListenTimer() {
    if (this.listenTimer) {
      clearTimeout(this.listenTimer);
      this.listenTimer = null;
    }
  }

  /** 音频限速：超出桶容量直接丢弃并计数，避免内存被灌爆。 */
  #admitAudio(bytes) {
    const bucket = this.audioBucket;
    const elapsed = Math.max(0, this.clock() - bucket.lastRefill);
    bucket.lastRefill = this.clock();
    const capacity = this.options.maxAudioBytesPerSec * 2;
    bucket.tokens = Math.min(capacity, bucket.tokens + (this.options.maxAudioBytesPerSec * elapsed) / 1000);
    if (bucket.tokens < bytes) {
      this.stats.audioDroppedBytes += bytes;
      this.notify('asr.throttled', {
        listenId: this.listenId,
        droppedBytes: bytes,
        totalDroppedBytes: this.stats.audioDroppedBytes,
        capacityBytes: capacity
      });
      return false;
    }
    bucket.tokens -= bytes;
    return true;
  }

  pushAudio(buffer) {
    if (this.state !== 'listening' || !this.asr) {
      throw new RpcError(ErrorCodes.NOT_LISTENING, '当前没有进行中的聆听', { state: this.state });
    }
    const bytes = Buffer.isBuffer(buffer) ? buffer.length : 0;
    if (bytes === 0) return { acceptedBytes: 0 };
    if (!this.#admitAudio(bytes)) {
      return { acceptedBytes: 0, droppedBytes: bytes, durationMs: this.asr.durationMs };
    }
    this.stats.audioBytes += bytes;
    const partial = this.asr.push(buffer);
    if (partial) {
      this.stats.partials += 1;
      this.notify('asr.partial', {
        listenId: this.listenId,
        text: partial,
        durationMs: this.asr.durationMs,
        isFinal: false
      });
    }
    if (this.options.autoEndMs > 0) this.#armAutoEnd(this.options.autoEndMs, true);
    return { acceptedBytes: bytes, partial: partial ?? null, durationMs: this.asr.durationMs };
  }

  pushAudioBase64(base64) {
    if (typeof base64 !== 'string' || base64.length === 0) {
      throw new RpcError(ErrorCodes.INVALID_PARAMS, 'chunkBase64 不能为空');
    }
    return this.pushAudio(Buffer.from(base64, 'base64'));
  }

  /** 结束一轮聆听，产出唯一一次 final。 */
  endListening() {
    if (!this.asr) {
      throw new RpcError(ErrorCodes.NOT_LISTENING, '当前没有进行中的聆听', { state: this.state });
    }
    // 先记下“此刻是否在会话进行中”：final 之后状态会落到 done。
    const stopEligible = this.voiceStop.enabled && ACTIVE_STATES.has(this.state);
    this.#clearListenTimer();
    const result = this.asr.finish();
    const stopMatch = stopEligible ? this.voiceStop.match(result.text) : null;
    const listenId = this.listenId;
    this.lastTranscript = result.text;
    this.#audit('asr.final', {
      listenId,
      chars: result.text.length,
      durationMs: result.durationMs,
      partials: result.partials,
      confidence: result.confidence
    });
    this.notify('asr.final', {
      turnId: this.turnId,
      listenId,
      ...result
    });
    const pending = this.pendingListen;
    this.pendingListen = null;
    pending?.resolve({ ...result, aborted: false });
    this.asr = null;
    this.listenId = null;
    this.#setState('done', { listenId });
    // 状态落定后再叫停：否则 #setState('done') 会把 aborted 覆盖掉。
    if (stopMatch) this.#applyVoiceStop(stopMatch, 'asr.final');
    return result;
  }

  /** mock 聆听：不需要真实音频，等 mockCaptureMs 后给出一次 final。 */
  async listenOnce({ timeoutMs = null, utterance = null } = {}) {
    this.beginListening({ utterance: utterance ?? undefined });
    const budget = Math.max(60, Math.min(Number(timeoutMs) > 0 ? Number(timeoutMs) : this.options.mockCaptureMs, this.options.mockCaptureMs));
    const deferred = new Deferred();
    this.pendingListen = deferred;
    const timer = setTimeout(() => {
      try {
        if (this.state === 'listening') this.endListening();
      } catch {
        // 已结束
      }
    }, budget);
    timer.unref?.();
    try {
      return await deferred.promise;
    } finally {
      clearTimeout(timer);
    }
  }

  /** —— LLM + 工具 + 队列 —— */

  /** 注入一条"已经是最终结果"的转写文本（文本输入、或上游 ASR 在别处完成）。 */
  injectTranscript(text) {
    const value = String(text ?? '').trim();
    if (!value) throw new RpcError(ErrorCodes.INVALID_PARAMS, 'text 不能为空');
    const stopEligible = this.voiceStop.enabled && ACTIVE_STATES.has(this.state);
    this.lastTranscript = value;
    const result = { text: value, confidence: 1, isFinal: true, locale: this.locale, durationMs: 0, partials: 0 };
    this.#audit('asr.manual', { chars: value.length });
    this.notify('asr.final', { turnId: this.turnId, listenId: null, ...result });
    if (stopEligible) {
      const stopMatch = this.voiceStop.match(value);
      if (stopMatch) this.#applyVoiceStop(stopMatch, 'asr.manual');
    }
    return result;
  }

  async runTurn({ text, source = 'text', allowTools = null, awaitActions = true } = {}) {
    const prompt = String(text ?? '').trim();
    if (!prompt) throw new RpcError(ErrorCodes.INVALID_PARAMS, 'text 不能为空');
    if (this.state === 'aborted') {
      // 已叫停的会话不再开启新一轮：否则会把终态从 aborted 改成 thinking/done。
      return {
        turnId: null,
        transcript: prompt,
        reply: '',
        actions: this.queue?.list({ sessionId: this.id }) ?? [],
        aborted: true,
        state: this.state
      };
    }
    if (this.turnActive || this.state === 'listening') {
      throw new RpcError(ErrorCodes.SESSION_BUSY, '上一轮还在进行中', { state: this.state, turnId: this.turnId });
    }

    this.turnActive = true;
    this.turnId = newId('turn');
    const turnId = this.turnId;
    this.abortController = new AbortController();
    const signal = this.abortController.signal;
    const streamId = newId('llm');
    const toolsEnabled = allowTools === null ? this.options.allowTools : allowTools !== false;
    const isAborted = () => signal.aborted || this.state === 'aborted';

    this.gate = new FlowGate({
      getBuffered: () => (typeof this.transport?.bufferedAmount === 'function' ? this.transport.bufferedAmount() : 0),
      waitDrain: (highWater, ms) =>
        typeof this.transport?.waitDrain === 'function' ? this.transport.waitDrain(highWater, ms) : Promise.resolve(true),
      highWaterBytes: this.options.backpressure.highWaterBytes,
      drainTimeoutMs: this.options.backpressure.drainTimeoutMs,
      onDrop: (label, info) => {
        this.stats.droppedDeltas += 1;
        this.notify('stream.overflow', { turnId, streamId, label, ...info });
      }
    });

    this.stats.turns += 1;
    this.#setState('thinking', { turnId, source });
    this.#audit('llm.start', { turnId, promptChars: prompt.length, model: MOCK_MODEL, source });
    this.notify('llm.start', { turnId, streamId, model: MOCK_MODEL, prompt });

    let reply = '';
    let deltaSeq = 0;
    let finalPayload = null;
    const actions = [];

    try {
      for await (const event of mockStream({
        prompt,
        allowTools: toolsEnabled,
        delayMs: this.options.llmDelayMs,
        chunkChars: this.options.llmChunkChars,
        signal
      })) {
        if (isAborted()) break;

        if (event.type === 'delta') {
          const allowed = await this.gate.guard('llm.delta');
          if (!allowed) continue;
          reply += event.text;
          deltaSeq += 1;
          this.stats.deltas += 1;
          this.notify('llm.delta', { turnId, streamId, seqDelta: deltaSeq, text: event.text });
          continue;
        }

        if (event.type === 'tool_call') {
          this.stats.toolCalls += 1;
          this.notify('llm.tool_call', { turnId, streamId, name: event.name, arguments: event.arguments });
          const dispatched = await this.#dispatchToolCall({ turnId, name: event.name, args: event.arguments, awaitActions, signal });
          if (dispatched) actions.push(dispatched);
          continue;
        }

        if (event.type === 'done') {
          finalPayload = event;
        }
      }
    } catch (err) {
      this.turnActive = false;
      this.abortController = null;
      this.#setState('error', { turnId, message: err?.message ?? String(err) });
      this.#audit('llm.error', { turnId, message: err?.message ?? String(err) }, { level: 'error' });
      throw err;
    } finally {
      this.turnActive = false;
      this.abortController = null;
    }

    if (isAborted()) {
      this.#audit('llm.aborted', { turnId, partialChars: reply.length }, { level: 'warn' });
      this.notify('llm.aborted', { turnId, streamId, partialChars: reply.length });
      return { turnId, transcript: prompt, reply, actions, aborted: true, state: this.state };
    }

    this.lastReply = reply;
    this.#audit('llm.done', {
      turnId,
      replyChars: reply.length,
      deltas: deltaSeq,
      toolCalls: finalPayload?.toolCalls?.length ?? 0,
      model: MOCK_MODEL
    });
    this.notify('llm.done', {
      turnId,
      streamId,
      text: reply,
      toolCalls: finalPayload?.toolCalls ?? [],
      intents: finalPayload?.intents ?? [],
      model: finalPayload?.model ?? MOCK_MODEL
    });

    if (awaitActions && !isAborted()) {
      this.#setState('acting', { turnId });
      const idle = await this.queue.idle(this.options.actionTimeoutMs);
      if (!idle) this.notify('queue.timeout', { turnId, timeoutMs: this.options.actionTimeoutMs });
    }

    const abortedTurn = isAborted();
    if (!abortedTurn) {
      this.#setState('done', { turnId });
    }
    return {
      turnId,
      transcript: prompt,
      reply,
      actions: this.queue.list({ sessionId: this.id }),
      aborted: abortedTurn,
      state: this.state
    };
  }

  async #dispatchToolCall({ turnId, name, args, awaitActions, signal }) {
    if (name === 'session.abort') {
      this.abort('llm_requested_abort');
      return null;
    }
    if (signal?.aborted || this.state === 'aborted') {
      // 叫停之后不再登记新动作：否则会出现“界面已停止，动作还在队列里跑”。
      this.#audit('tool.skipped', { turnId, name, reason: 'session_aborted' }, { level: 'warn' });
      this.notify('tool.result', {
        turnId,
        name,
        ok: false,
        error: { code: ErrorCodes.SESSION_ABORTED, message: '会话已叫停，不再登记动作' }
      });
      return null;
    }
    let action;
    try {
      action = this.queue.enqueue({ sessionId: this.id, type: name, params: args ?? {} });
    } catch (err) {
      this.#audit('tool.error', { turnId, name, message: err?.message ?? String(err) }, { level: 'error' });
      this.notify('tool.result', {
        turnId,
        name,
        ok: false,
        error: { code: err?.code ?? ErrorCodes.INTERNAL_ERROR, message: err?.message ?? String(err) }
      });
      return null;
    }

    this.#audit('tool.call', {
      turnId,
      name,
      actionId: action.actionId,
      risk: action.risk,
      summary: action.summary
    });
    this.notify('tool.result', { turnId, name, ok: true, action });

    if (!awaitActions) return action;
    const settled = await this.queue.wait(action.actionId, this.options.actionTimeoutMs);
    this.notify('tool.done', {
      turnId,
      name,
      actionId: action.actionId,
      status: settled.status,
      result: settled.result ?? null,
      error: settled.error ?? null
    });
    return settled;
  }

  /** —— 叫停 —— */

  /**
   * 把一次确认请求推给客户端。
   * 所有传输都会收到 `confirm.request` 通知（含 confirmId，可回答）；
   * 若传输支持双向请求（WS / stdio），再补一个带 id 的 JSON-RPC 请求，
   * 让标准 JSON-RPC 客户端可以直接用 response 应答。
   */
  pushConfirmation(payload = {}) {
    const params = {
      confirmId: payload.confirmId,
      question: payload.question,
      summary: payload.summary ?? null,
      risk: payload.risk ?? 'high',
      actionId: payload.actionId ?? null,
      timeoutMs: payload.timeoutMs ?? this.options.confirmTimeoutMs
    };
    this.notify('confirm.request', params);
    const requestFn = this.transport?.request;
    if (typeof requestFn !== 'function') return;
    Promise.resolve(requestFn.call(this.transport, 'confirm/request', params, params.timeoutMs))
      .then((answer) => {
        const approved = answer?.approved === true || answer?.result?.approved === true;
        try {
          this.confirm?.respond({ confirmId: params.confirmId, approved, reason: 'transport_response' });
        } catch {
          // 已经超时或被叫停结算。
        }
      })
      .catch(() => {
        // 请求通道断开时依赖超时拒绝。
      });
  }

  /**
   * 受理一次语音叫停：调用方必须已经确认「会话进行中 + 规范化后完全相等」。
   * 审计只写序号与哈希（`phraseIndex` / `phraseHash`），不写转写原文。
   */
  #applyVoiceStop(hit, source) {
    const detectedAt = this.clock();
    const result = this.abort('voice_stop', {
      voiceStop: true,
      phraseIndex: hit.index,
      phraseHash: hit.hash,
      source,
      detectedAt
    });
    const settledAt = this.clock();
    const latencyMs = Math.max(0, settledAt - detectedAt);
    // 供结果/观测使用：只有序号、哈希与耗时，没有转写原文。
    this.voiceStopLast = {
      phraseIndex: hit.index,
      phraseHash: hit.hash,
      source,
      detectedAt,
      settledAt,
      latencyMs
    };
    return { ...hit, aborted: result.aborted === true, latencyMs };
  }

  abort(reason = 'user_abort', extra = {}) {
    // 幂等：同一会话重复叫停只结算一次，审计与广播都不会重复。
    if (this.abortResult) {
      return { ...this.abortResult, duplicate: true };
    }
    const wasActive = ACTIVE_STATES.has(this.state);
    this.abortController?.abort();
    const denied = this.confirm?.denyAll('aborted', { sessionId: this.id }) ?? 0;
    const canceled = this.queue?.cancelAll('aborted', { sessionId: this.id }) ?? 0;
    this.#clearListenTimer();
    if (this.pendingListen) {
      const pending = this.pendingListen;
      this.pendingListen = null;
      pending.resolve({ text: '', confidence: -1, isFinal: true, aborted: true, durationMs: 0 });
    }
    this.asr = null;
    this.listenId = null;
    const extraData = extra && typeof extra === 'object' ? extra : {};
    this.#audit(
      'session.aborted',
      {
        reason,
        canceledActions: canceled,
        deniedConfirmations: denied,
        turnId: this.turnId,
        ...extraData
      },
      { level: 'warn' }
    );
    this.notify('session.aborted', {
      reason,
      canceledActions: canceled,
      deniedConfirmations: denied,
      turnId: this.turnId,
      ...(extraData.voiceStop
        ? { voiceStop: true, phraseIndex: extraData.phraseIndex, phraseHash: extraData.phraseHash, source: extraData.source }
        : {})
    });
    this.#setState('aborted', { reason });
    this.abortResult = {
      aborted: true,
      wasActive,
      canceledActions: canceled,
      deniedConfirmations: denied,
      reason,
      ...(extraData.voiceStop
        ? { voiceStop: true, phraseIndex: extraData.phraseIndex, phraseHash: extraData.phraseHash }
        : {})
    };
    return { ...this.abortResult };
  }

  close(reason = 'client_close') {
    if (this.state === 'closed') return;
    this.#clearListenTimer();
    this.abortController?.abort();
    // 会话消失后不能再有人等确认：直接拒绝并清空，避免占着全局队列。
    this.confirm?.denyAll('session_closed', { sessionId: this.id });
    this.queue?.cancelAll('session_closed', { sessionId: this.id });
    this.listeners.clear();
    this.transport = null;
    this.#setState('closed');
    this.#audit('session.closed', { turns: this.stats.turns, reason });
  }

  /** 等待一小段时间（用于 mock TTS 之类不需要真实实现的地方）。 */
  async settle(ms = this.options.mockCaptureMs) {
    await sleep(ms);
  }
}
