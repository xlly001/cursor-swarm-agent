/**
 * M1 纵向切片核心：把“WAV PCM → 流式 partial/唯一 final → 意图/提案 → 策略 →
 * 高风险确认 → mock 执行 → 叫停 → 审计/导出”串成一次可观测运行。
 *
 * 复用：
 *   - vendor/node-bridge/src/session.mjs（ASR 状态机、LLM 流、队列、叫停）
 *   - vendor/node-bridge/src/llm-mock.mjs（确定性意图与流式 token）
 *   - vendor/node-bridge/src/actions.mjs（mock 执行器与风险分级）
 *   - vendor/node-bridge/src/queue.mjs / confirm.mjs / audit.mjs
 * 新增：WAV 实时喂入、策略闸门、确认短语、导出与文件级校验。
 */

import { createRequire } from 'node:module';
import { feedPcm } from './feeder.mjs';
import { planReply } from '../vendor/node-bridge/src/llm-mock.mjs';
import { getActionSpec } from '../vendor/node-bridge/src/actions.mjs';
import { evaluatePolicy } from './policy.mjs';
import { writeSessionExport } from './exporter.mjs';
import { sha256Hex } from './backend-client.mjs';
import { resolveAsrConfig } from './asr-config.mjs';

const requireVendor = createRequire(import.meta.url);

function loadVoiceStreaming() {
  const core = requireVendor('../vendor/voice-streaming/dist/index.js');
  const host = requireVendor('../vendor/voice-streaming/dist/host/wav-source.js');
  return {
    StreamingAsrProvider: core.StreamingAsrProvider,
    MockAsrBackend: core.MockAsrBackend,
    createAsrBackend: core.createAsrBackend,
    WavFileSource: host.WavFileSource
  };
}

async function toProposal(session, service, call, proposals, policyDecisions, onEvent, backend) {
  const spec = getActionSpec(call.name);
  const params = call.arguments ?? {};
  let decision = evaluatePolicy(call.name, spec.risk);
  let backendProposal = null;
  if (backend) {
    const prepared = await backend.prepareProposal({
      type: call.name,
      params,
      risk: spec.risk,
      summary: spec.describe(params),
      localDecision: decision
    });
    if (prepared?.decision) decision = prepared.decision;
    backendProposal = prepared?.proposal ?? null;
  }
  const proposal = {
    type: call.name,
    params,
    risk: spec.risk,
    destructive: spec.destructive === true,
    openWorld: spec.openWorld === true,
    summary: spec.describe(params),
    policy: decision,
    backend: backendProposal
      ? {
          actionId: backendProposal.backendActionId,
          decision: backendProposal.backendDecision,
          status: backendProposal.backendStatus,
          policyId: backendProposal.policyId
        }
      : null
  };
  proposals.push(proposal);
  policyDecisions.push(decision);
  service.audit.append('m1.proposal', {
    type: proposal.type,
    risk: proposal.risk,
    summary: proposal.summary,
    params: proposal.params
  }, { sessionId: session.id });
  service.audit.append('m1.policy', {
    type: proposal.type,
    risk: proposal.risk,
    effect: decision.effect,
    requireConfirm: decision.requireConfirm,
    policy: decision.policy,
    reason: decision.reason,
    backendActionId: proposal.backend?.actionId ?? null,
    backendDecision: proposal.backend?.decision ?? null
  }, { sessionId: session.id });
  onEvent({
    method: 'm1.proposal',
    params: { sessionId: session.id, proposal, policy: decision, backend: proposal.backend }
  });
  return proposal;
}

/**
 * @param {object} opts
 * @param {import('../vendor/node-bridge/src/service.mjs').BridgeService} opts.service
 * @param {import('../vendor/node-bridge/src/session.mjs').VoiceSession} opts.session
 * @param {Buffer} [opts.pcm]  mock 模式 PCM16LE 单声道
 * @param {string|null} [opts.input] streaming 模式 WAV 路径
 * @param {'streaming'|'mock'} [opts.asrMode='mock'] 流式 ASR 来源
 * @param {number} [opts.sampleRate=16000]
 * @param {number} [opts.frameMs=20]
 * @param {'realtime'|'fast'} [opts.pace='realtime']
 * @param {string|null} [opts.utterance]  mock ASR 话术（默认用会话选项）
 * @param {'ask'|'approve'|'deny'|'pending'|Function} [opts.approval='ask']
 * @param {Function|null} [opts.onConfirm]   approval='ask' 时的处理函数
 * @param {number|null} [opts.abortAfterMs]
 * @param {number|null} [opts.abortOnConfirmMs]
 * @param {Function} [opts.onEvent]
 * @param {Function|null} [opts.onAudio]  音频源生命周期回调：('open'|'release')
 * @param {AbortSignal|null} [opts.signal]
 * @param {string|null} [opts.exportDir]
 * @param {boolean} [opts.writeExport=true]
 * @param {boolean} [opts.runTurn=true]
 * @param {import('./backend-sync.mjs').BackendSync|null} [opts.backend] 后端同步器（可选）
 * @param {number} [opts.channels=1]  音频声道数（只进元数据）
 * @param {number} [opts.audioChunkSeconds=1] 后端音频分片粒度
 */
export async function runSession({
  service,
  session,
  pcm,
  input = null,
  asrMode = 'mock',
  sampleRate = 16000,
  channels = 1,
  frameMs = 20,
  pace = 'realtime',
  utterance = null,
  approval = 'ask',
  onConfirm = null,
  abortAfterMs = null,
  abortOnConfirmMs = null,
  onEvent = () => {},
  onAudio = null,
  signal = null,
  runId = null,
  exportDir = null,
  writeExport = true,
  exportWriter = null,
  runTurn = true,
  backend = null,
  audioChunkSeconds = 1,
  paraformerModelDir: legacyParaformerModelDir,
  vadEndSilenceMs: legacyVadEndSilenceMs,
  partialIntervalMs: legacyPartialIntervalMs,
  asrConfig = null,
  asrEngineFactory = null
} = {}) {
  if (!service || !session) throw new Error('service 与 session 必填');
  const resolvedAsr = asrConfig ?? resolveAsrConfig({
    body: {
      asr: asrMode,
      paraformerModelDir: legacyParaformerModelDir,
      asrEndSilenceMs: legacyVadEndSilenceMs,
      asrPartialIntervalMs: legacyPartialIntervalMs,
    },
  });
  asrMode = resolvedAsr.mode;
  if (!['mock', 'streaming', 'paraformer', 'whisper', 'auto'].includes(asrMode)) {
    throw new Error(`不支持的 ASR 模式：${asrMode}`);
  }
  const streamingAsr = asrMode !== 'mock';
  if (asrMode === 'mock' && (!Buffer.isBuffer(pcm) || pcm.length === 0)) throw new Error('PCM 不能为空');
  if (streamingAsr && !input) throw new Error(`${asrMode} 模式需要 input WAV 路径`);

  const startedAt = Date.now();
  const notifications = [];
  const partials = [];
  const finals = [];
  const proposals = [];
  const policyDecisions = [];
  const confirmTasks = [];
  const feedController = new AbortController();

  let aborted = false;
  let abortReason = null;
  let abortExtra = null;
  let voiceStop = null;
  let abortTimer = null;
  let confirmAbortTimer = null;
  let reply = null;
  let error = null;
  let status = 'running';
  let feedResult = null;
  let cancelStreaming = null;
  let cancelPromise = null;
  let audioSource = null;
  let audioReleased = !streamingAsr;
  let engineSelection = null;
  let glossaryAudits = [];

  function emit(event) {
    try {
      onEvent(event);
    } catch {
      // 观察者异常不影响主链路。
    }
  }

  // 后端会话：启动即建会话，音频只上哈希与元数据。
  if (backend) {
    backend.attachEmitter((event) => emit(event));
    const pcmBytes = Buffer.isBuffer(pcm) ? pcm.length : 0;
    backend.metadata = {
      ...backend.metadata,
      mock: true,
      asr_mode: asrMode,
      pace,
      sample_rate: sampleRate,
      channels,
      pcm_bytes: pcmBytes,
      pcm_sha256: pcmBytes > 0 ? sha256Hex(pcm) : null,
      duration_ms: pcmBytes > 0 ? Math.round((pcmBytes / (sampleRate * 2 * channels)) * 1000) : null,
      input_name: input ? String(input).split(/[\\/]/).pop() : null
    };
    await backend.open();
    backend.syncAudioFromPcm({ pcm, sampleRate, channels, chunkSeconds: audioChunkSeconds });
  }

  function reportAudio(state) {
    try {
      onAudio?.(state);
    } catch {
      // 观察者异常不影响主链路。
    }
  }

  /** 叫停只结算一次：重复调用返回第一次的结果，不再重复审计/广播。 */
  function doAbort(reason, extra = null) {
    if (aborted) return false;
    aborted = true;
    abortReason = reason;
    abortExtra = extra;
    if (abortTimer) clearTimeout(abortTimer);
    if (confirmAbortTimer) clearTimeout(confirmAbortTimer);
    feedController.abort(reason);
    if (cancelStreaming) {
      try {
        cancelPromise = cancelStreaming(reason);
      } catch {
        // 流式 provider 可能已关闭。
      }
    }
    let abortResult = null;
    try {
      abortResult = session.abort(reason, extra ?? {});
    } catch {
      // 会话可能已经结束。
    }
    backend?.syncAbort({
      reason: String(reason),
      canceledActions: abortResult?.canceledActions ?? 0,
      deniedConfirmations: abortResult?.deniedConfirmations ?? 0
    });
    emit({ method: 'm1.abort', params: { sessionId: session.id, reason, at: Date.now() } });
    return true;
  }

  /** 等音频源真正释放（不是发个 cancel 就算）。 */
  async function releaseAudio() {
    if (cancelPromise) {
      try {
        await cancelPromise;
      } catch {
        // 取消失败也要继续关本地源。
      }
    }
    if (audioSource) {
      try {
        await audioSource.close();
      } catch {
        // 关闭失败不改变运行结论。
      }
      audioSource = null;
    }
    if (!audioReleased) {
      audioReleased = true;
      reportAudio('release');
    }
  }

  async function decideConfirmation(params) {
    if (abortOnConfirmMs !== null && abortOnConfirmMs >= 0) {
      confirmAbortTimer = setTimeout(() => doAbort('abort_during_confirm'), abortOnConfirmMs);
      return null;
    }
    let decision = null;
    if (typeof approval === 'function') {
      decision = await approval(params, { session, signal: feedController.signal });
    } else if (approval === 'approve') {
      decision = { approved: true, reason: 'm1_auto_approve' };
    } else if (approval === 'deny') {
      decision = { approved: false, reason: 'm1_auto_deny' };
    } else if (approval === 'pending') {
      return null;
    } else if (typeof onConfirm === 'function') {
      decision = await onConfirm(params, { session, signal: feedController.signal });
    } else {
      decision = { approved: false, reason: 'no_confirmation_handler' };
    }
    if (!decision || aborted) return decision;
    try {
      service.confirm.respond({
        confirmId: params.confirmId,
        approved: decision.approved === true,
        reason: decision.reason ?? (decision.approved ? 'm1_approved' : 'm1_denied')
      });
      emit({
        method: 'm1.confirm.decision',
        params: {
          sessionId: session.id,
          confirmId: params.confirmId,
          approved: decision.approved === true,
          reason: decision.reason ?? null
        }
      });
    } catch {
      // 已超时或被叫停结算，不重复处理。
    }
    return decision;
  }

  async function runStreamingAsr() {
    // 叫停已经生效时不再打开音频源：避免“停了之后又去开设备/发 asr.start”。
    if (aborted) return null;
    const { StreamingAsrProvider, MockAsrBackend, WavFileSource, createAsrBackend } = loadVoiceStreaming();
    const listenId = `asr_${Date.now().toString(36)}`;
    const asrStartedAt = Date.now();
    const phrase = utterance ?? '删除下载目录里的演示文件';
    const expectedSpeechMs = Math.max(600, (Array.from(phrase).length / 5.2) * 1000);
    const vadEndSilenceMs = resolvedAsr.vadEndSilenceMs;
    const partialIntervalMs = resolvedAsr.partialIntervalMs;
    glossaryAudits = [];
    const warn = (code, detail) => emit({
      method: 'm1.warning',
      params: { code, message: String(detail).slice(0, 800) }
    });

    let backend;
    if (asrMode === 'streaming') {
      // 历史默认：确定性 Mock，保证 demo/测试不依赖外部 ASR。
      backend = new MockAsrBackend({
        phrases: [phrase],
        expectedSpeechMs,
        partialDelayMs: 0,
        finalDelayMs: 0
      });
      engineSelection = { requested: 'mock', active: 'mock', fallback: false, reason: null, candidates: [] };
    } else {
      const selected = await (asrEngineFactory ?? createAsrBackend)({
        preference: asrMode,
        paraformer: {
          modelDir: resolvedAsr.paraformerModelDir,
          python: resolvedAsr.paraformerPython || undefined,
          threads: resolvedAsr.paraformerThreads,
          frontend: resolvedAsr.frontend
        },
        whisper: {
          endpoint: resolvedAsr.whisperUrl,
          flavor: /** @type {any} */ (resolvedAsr.whisperFlavor),
          language: resolvedAsr.whisperLanguage,
          transport: requireVendor('../vendor/voice-streaming/dist/host/fetch-transport.js').fetchTransport,
          timeoutMs: resolvedAsr.whisperTimeoutMs
        },
        glossary: {
          mode: resolvedAsr.glossary,
          glossaryPath: resolvedAsr.glossaryPath || undefined,
          python: resolvedAsr.paraformerPython || undefined,
          minTermChars: resolvedAsr.glossaryMinTermChars,
          maxChangesPerSegment: resolvedAsr.glossaryMaxChangesPerSegment,
          maxSyllableDistance: resolvedAsr.glossaryMaxSyllableDistance,
          onWarning: ({ code, detail }) => warn(code, detail)
        },
        onRuntimeFallback: (nextSelection) => {
          engineSelection = nextSelection;
          warn('ASR_ENGINE_RUNTIME_FALLBACK', nextSelection.reason ?? 'Paraformer runtime failure');
        }
      });
      backend = selected.backend;
      engineSelection = selected.selection;
    }
    emit({ method: 'asr.engine', params: { listenId, ...engineSelection } });
    if (engineSelection.fallback) {
      emit({
        method: 'm1.warning',
        params: {
          code: 'ASR_ENGINE_FALLBACK',
          message: `Paraformer unavailable; using Whisper: ${engineSelection.reason ?? 'unknown'}`,
          selection: engineSelection
        }
      });
    }

    const provider = new StreamingAsrProvider({
      backend,
      vad: {
        energyThreshold: 0.005,
        minSpeechMs: 100,
        // demo.wav 是单句；把端点静音阈值拉长，保证整段只产生一个 final。
        endSilenceMs: vadEndSilenceMs,
        maxUtteranceMs: 60000,
        preRollMs: 100
      },
      partialIntervalMs,
      maxPartialWindowMs: 6000,
      maxPendingSegments: 2,
      deviceReconnect: false
    });
    cancelStreaming = (reason) => provider.cancel(String(reason));

    const rawFinals = [];
    let providerError = null;
    const offEvents = provider.on((event) => {
      if (event.type === 'partial') {
        const transcript = event.transcript;
        session.notify('asr.partial', {
          turnId: null,
          listenId,
          text: transcript.text,
          durationMs: transcript.endedAt,
          isFinal: false,
          revision: transcript.revision,
          segmentId: transcript.segmentId,
          source: 'voice-streaming'
        });
      } else if (event.type === 'final') {
        const transcript = event.transcript;
        rawFinals.push(transcript);
        const glossary = transcript.metrics?.glossary;
        if (glossary && typeof glossary === 'object') {
          const auditRow = { segmentId: transcript.segmentId, ...glossary };
          glossaryAudits.push(auditRow);
          emit({ method: 'm1.asr.glossary', params: { listenId, ...auditRow } });
          service.audit.append('asr.glossary', {
            segmentId: transcript.segmentId,
            applied: glossary.applied === true,
            profile: glossary.profile ?? resolvedAsr.glossary,
            changes: Array.isArray(glossary.changes) ? glossary.changes.length : 0,
            rejected: Array.isArray(glossary.rejected) ? glossary.rejected.length : 0,
            glossarySha256: glossary.glossarySha256 ?? null,
            modelHotword: false
          }, { sessionId: session.id });
        }
        // 语音叫停只在 final 上判：partial 再像也不算（partial 会随着说话不断变长）。
        if (!aborted && !voiceStop) {
          const hit = session.voiceStop?.enabled ? session.voiceStop.match(transcript.text) : null;
          if (hit) {
            const detectedAt = Date.now();
            const confidence = Number((transcript.confidence >= 0 ? transcript.confidence : 0.9).toFixed(3));
            voiceStop = { phraseIndex: hit.index, phraseHash: hit.hash, source: 'streaming_asr', detectedAt };
            // final 本身就是这次叫停的依据：先如实广播与留痕，再走叫停。
            session.notify('asr.final', {
              turnId: null,
              listenId,
              text: transcript.text,
              confidence,
              isFinal: true,
              locale: 'zh-CN',
              durationMs: transcript.endedAt,
              revision: transcript.revision,
              segmentId: transcript.segmentId,
              voiceStop: true,
              source: 'voice-streaming'
            });
            service.audit.append('asr.final', {
              chars: Array.from(transcript.text).length,
              confidence,
              revision: transcript.revision,
              segmentId: transcript.segmentId,
              voiceStop: true,
              source: 'voice-streaming'
            }, { sessionId: session.id });
            doAbort('voice_stop', {
              voiceStop: true,
              phraseIndex: hit.index,
              phraseHash: hit.hash,
              source: 'streaming_asr',
              detectedAt
            });
            voiceStop.settledAt = Date.now();
            voiceStop.latencyMs = Math.max(0, voiceStop.settledAt - detectedAt);
            voiceStop.state = session.state;
          }
        }
      } else if (event.type === 'error') {
        providerError = new Error(`${event.error.code}: ${event.error.detail ?? event.error.messageKey}`);
      }
    });

    session.notify('asr.start', {
      turnId: null,
      listenId,
      sampleRate,
      format: 'pcm16le',
      locale: 'zh-CN',
      source: 'voice-streaming'
    });
    service.audit.append('asr.listening', {
      listenId,
      sampleRate,
      engine: engineSelection?.active ?? asrMode,
      requestedEngine: engineSelection?.requested ?? asrMode,
      fallback: engineSelection?.fallback ?? false
    }, { sessionId: session.id });

    let resolveClosed;
    const closed = new Promise((resolve) => {
      resolveClosed = resolve;
    });
    const offState = provider.on((event) => {
      if (event.type === 'state' && (event.state === 'closed' || event.state === 'idle')) resolveClosed();
    });
    const onAbort = () => resolveClosed();
    feedController.signal.addEventListener('abort', onAbort, { once: true });

    try {
      const source = new WavFileSource({ path: input, realtime: pace === 'realtime' });
      audioSource = source;
      audioReleased = false;
      reportAudio('open');
      await provider.start({ source, locale: 'zh-CN', signal: feedController.signal });
      await closed;
    } catch (err) {
      if (!aborted) throw err;
    } finally {
      offEvents();
      offState();
      feedController.signal.removeEventListener('abort', onAbort);
    }

    const summary = await provider.stop();
    cancelStreaming = null;
    // provider 的 stop/cancel 已经释放过一次；这里再兜底关一次（close 幂等），
    // 保证运行结束时音频源一定处于释放状态，而不是“已通知取消”。
    if (audioSource) {
      try {
        await audioSource.close();
      } catch {
        // 关闭失败不改变运行结论。
      }
      audioSource = null;
    }
    if (!audioReleased) {
      audioReleased = true;
      reportAudio('release');
    }
    if (providerError) throw providerError;
    if (aborted || summary.cancelled) return null;

    const text = (rawFinals.map((item) => item.text).join('') || summary.text || '').trim();
    if (!text) return null;
    const confidence =
      rawFinals.length > 0
        ? rawFinals.reduce((sum, item) => sum + (item.confidence >= 0 ? item.confidence : 0.9), 0) / rawFinals.length
        : summary.confidence;
    session.lastTranscript = text;
    session.notify('asr.final', {
      turnId: null,
      listenId,
      text,
      confidence: Number(confidence.toFixed(3)),
      isFinal: true,
      locale: 'zh-CN',
      durationMs: summary.durationMs ?? Date.now() - asrStartedAt,
      partials: summary.partials,
      segments: summary.segments,
      source: 'voice-streaming'
    });
    service.audit.append('asr.final', {
      chars: Array.from(text).length,
      confidence: Number(confidence.toFixed(3)),
      durationMs: summary.durationMs,
      partials: summary.partials,
      segments: summary.segments,
      source: 'voice-streaming',
      engine: engineSelection?.active ?? asrMode,
      fallback: engineSelection?.fallback ?? false
    }, { sessionId: session.id });
    feedResult = {
      mode: 'streaming',
      frames: summary.stats?.framesIn ?? null,
      bytes: summary.stats?.bytesIn ?? null,
      durationMs: summary.durationMs,
      cancelled: false,
      frontend: resolvedAsr.frontend,
      glossary: resolvedAsr.glossary
    };
    return { text, glossaryAudits, engineSelection };
  }

  const unsubscribe = session.subscribe((msg) => {
    notifications.push(msg);
    emit(msg);
    if (backend) {
      if (msg.method === 'queue.action') backend.handleQueueEvent(msg);
      if (msg.method === 'asr.partial') {
        backend.syncTranscript({
          text: msg.params.text,
          isFinal: false,
          confidence: msg.params.confidence ?? null,
          audioChunkSeq: backend.audio.chunks || null
        });
      }
      if (msg.method === 'asr.final') {
        backend.syncTranscript({
          text: msg.params.text,
          isFinal: true,
          confidence: msg.params.confidence ?? null,
          audioChunkSeq: backend.audio.chunks || null
        });
      }
    }
    if (msg.method === 'asr.partial') partials.push(msg.params);
    if (msg.method === 'asr.final') finals.push(msg.params);
    if (msg.method === 'confirm.request') {
      const task = decideConfirmation(msg.params).catch((err) => {
        emit({ method: 'm1.error', params: { sessionId: session.id, message: err?.message ?? String(err) } });
      });
      confirmTasks.push(task);
    }
  });

  const onExternalAbort = () => doAbort(signal?.reason ?? 'external_abort');
  if (signal) {
    if (signal.aborted) onExternalAbort();
    else signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  if (abortAfterMs !== null && abortAfterMs >= 0) {
    abortTimer = setTimeout(() => doAbort('abort_after_ms'), abortAfterMs);
    abortTimer.unref?.();
  }

  try {
    let final = null;
    if (aborted) {
      status = 'aborted';
    } else if (streamingAsr) {
      final = await runStreamingAsr();
    } else {
      session.beginListening({ sampleRate, utterance: utterance ?? undefined });
      feedResult = await feedPcm({
        pcm,
        sampleRate,
        frameMs,
        pace,
        signal: feedController.signal,
        onFrame: (chunk) => {
          session.pushAudio(chunk);
        }
      });
      if (!aborted && !feedResult.aborted) final = session.endListening();
    }

    if (aborted || !final) {
      status = 'aborted';
    } else if (!runTurn) {
      status = 'done';
    } else {
      const plan = planReply({ prompt: final.text, allowTools: true });
      for (const call of plan.toolCalls) {
        await toProposal(session, service, call, proposals, policyDecisions, emit, backend);
      }

      const blocked = policyDecisions.some((decision) => decision.effect === 'deny');
      if (blocked) {
        status = 'policy_denied';
        const turn = await session.runTurn({
          text: final.text,
          source: 'm1',
          allowTools: false,
          awaitActions: true
        });
        reply = turn.reply;
      } else {
        const turn = await session.runTurn({
          text: final.text,
          source: 'm1',
          allowTools: true,
          awaitActions: true
        });
        reply = turn.reply;
        if (aborted || turn.aborted || session.state === 'aborted') status = 'aborted';
        else status = 'done';
      }
    }
  } catch (err) {
    error = err;
    status = 'failed';
    try {
      session.abort('runtime_error');
    } catch {
      // 忽略清理异常。
    }
  } finally {
    if (abortTimer) clearTimeout(abortTimer);
    if (confirmAbortTimer) clearTimeout(confirmAbortTimer);
    signal?.removeEventListener?.('abort', onExternalAbort);
  }

  // 音频源必须真正释放后才算结束（麦克风/WAV 源都走这一条）。
  await releaseAudio();

  // 等确认任务落定：这里是终态判定前最后一个 await，
  // 任何在这之前受理的叫停都必须决定终态（见下方 aborted 覆盖）。
  if (confirmTasks.length > 0) {
    await Promise.race([
      Promise.allSettled(confirmTasks),
      new Promise((resolve) => setTimeout(resolve, 50))
    ]);
  }

  // 终态只在这里定一次：叫停已受理则终态必须是 aborted，
  // 不允许出现“叫停返回 true，但结果仍是 done”。
  if (aborted && status === 'done') status = 'aborted';

  // mock ASR 路径的语音叫停发生在 session 内部（endListening 之后），
  // 这里把会话已经受理的叫停结论对齐到运行结果，避免 status=aborted 但 reason 为空。
  if (!abortReason && session.abortResult?.reason) {
    abortReason = session.abortResult.reason;
    abortExtra = session.abortResult.voiceStop
      ? {
          voiceStop: true,
          phraseIndex: session.abortResult.phraseIndex,
          phraseHash: session.abortResult.phraseHash,
          source: session.voiceStopLast?.source ?? 'asr.final'
        }
      : null;
    if (status === 'done') status = 'aborted';
  }

  const actions = service.queue.list({ sessionId: session.id });
  if (status === 'done') {
    if (actions.some((action) => action.status === 'failed')) status = 'failed';
    else if (actions.some((action) => action.status === 'denied')) status = 'denied';
    else if (actions.some((action) => action.status === 'canceled')) status = 'aborted';
  }

  // 正常/异常收尾都写一条运行结束标记；没有这条标记的会话在 verify 里算“未完成会话”。
  service.audit.append(
    'm1.run.finished',
    {
      ...(runId ? { runId } : {}),
      status,
      resultSeq: session.notifySeq + 1,
      finals: finals.length,
      final: finals.at(-1) ?? null,
      // 审计中的结束摘要也不复制可用于应答的 confirmId。
      actions: actions.map(({ confirmId, ...action }) => ({ ...action, confirmId: null })),
      aborted: aborted === true,
      abortReason,
      error: error ? { message: error.message } : null,
      audio: { released: audioReleased },
      recoverableResultVersion: 1
    },
    { sessionId: session.id }
  );

  // 语音叫停的观测值：只有序号、哈希与耗时，没有转写原文。
  const voiceStopReport = voiceStop
    ? { ...voiceStop }
    : session.voiceStopLast
      ? { ...session.voiceStopLast }
      : null;

  const result = {
    sessionId: session.id,
    ...(runId ? { runId } : {}),
    status,
    final: finals.at(-1) ?? null,
    exactlyOneFinal: finals.length === 1,
    finals: finals.length,
    partials: partials.length,
    partialTexts: partials.map((item) => item.text),
    proposals,
    policy: policyDecisions,
    actions,
    reply,
    aborted,
    abortReason,
    abortExtra,
    voiceStop: voiceStopReport,
    asr: {
      ...(engineSelection ?? { requested: asrMode, active: asrMode, fallback: false }),
      frontend: resolvedAsr.frontend,
      glossary: resolvedAsr.glossary,
      glossaryAudits
    },
    audio: {
      source: streamingAsr ? 'wav-file' : 'inline-pcm',
      released: audioReleased
    },
    feed: feedResult,
    backend: null,
    auditHead: service.audit.head(),
    auditVerify: service.audit.verify(),
    elapsedMs: Date.now() - startedAt,
    error: error ? { message: error.message, stack: error.stack } : null
  };

  if (backend) {
    result.backend = await backend.finish({
      status,
      reason: abortReason ? `m1_abort:${abortReason}` : null
    });
  }

  if (writeExport && (exportWriter || exportDir)) {
    try {
      if (exportWriter) {
        // 后台落盘：只入队，不占用会话收尾的请求路径。
        const queued = exportWriter.enqueue({ service, session, run: result });
        result.exportFile = queued.file;
        if (queued.error) result.exportError = queued.error;
        result.exportMode = 'background';
      } else {
        const exported = writeSessionExport({ service, session, run: result, exportDir });
        result.exportFile = exported.file;
        result.exportMode = 'sync';
      }
    } catch (err) {
      result.exportError = err?.message ?? String(err);
    }
  }

  unsubscribe();
  return result;
}
