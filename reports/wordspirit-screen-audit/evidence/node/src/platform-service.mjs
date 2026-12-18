/**
 * 平台动作门面：把 sidecar 的原始返回包装成「可审计、可确认、可叫停」的业务结果。
 *
 * 分工：
 *   Python 平台侧  —— 真实采集/注入、策略闸门、执行后校验、上下文指纹；
 *   Node 门面      —— 确认票据、预览生命周期、审计哈希链、MCP/JSON-RPC 载荷。
 *
 * 硬约束：
 *   - 预览阶段零副作用；高风险动作必须拿票据，票据绑定 previewId + actionDigest + fingerprint；
 *   - 拒绝确认 / 目标漂移 / 密码框 / 短文本提交都在调用真实后端之前返回 refused；
 *   - 审计只记摘要、字符数与 key，不落输入文本与密码值；
 *   - sidecar 不可用时返回 failed/unsupported，绝不写成 succeeded。
 */

import { randomBytes } from 'node:crypto';
import { RpcError, ErrorCodes } from './errors.mjs';
import { now as defaultNow } from './util.mjs';
import { PlatformRpcError, PlatformUnavailableError } from './platform.mjs';
import { TICKET_LEVEL } from './tickets.mjs';

const ACTION_KINDS = new Set(['type_text', 'press_key', 'click', 'submit']);
const CHANNELS = new Set(['button', 'voice', 'hotkey']);
const MAX_PENDING = 64;

const SUCCESS_STATUS = new Set(['succeeded', 'executed_unverified']);

function refused(previewId, error, detail = '') {
  return {
    ok: false,
    action: '',
    status: 'refused',
    verification: 'not_applicable',
    performed: false,
    previewId: previewId ?? '',
    error,
    detail,
    notes: []
  };
}

export class PlatformActionService {
  constructor({ platform, tickets, audit, now = defaultNow } = {}) {
    this.platform = platform;
    this.tickets = tickets;
    this.audit = audit;
    this.now = now;
    this.pending = new Map();
    /// 会话叫停代次：单调递增，用于丢弃在途预览的迟到响应；context 不清零。
    this.abortVersions = new Map();
    /// 当前是否处于叫停闩锁；重新 context 只解除闩锁，不回退版本。
    this.abortedSessions = new Set();
    /// 当前叫停周期；重复 abort 复用同一个 Promise/结果，且只写一条审计。
    this.aborts = new Map();
  }

  async context(params = {}, { sessionId = null } = {}) {
    const startedAt = this.now();
    if (params?.resetAbort !== false) this.#clearAbort(sessionId);
    let result;
    try {
      result = await this.platform.context({
        options: params?.options,
        resetAbort: params?.resetAbort !== false,
        sessionId: sessionId ?? undefined
      });
    } catch (err) {
      result = this.#platformFailure(err, 'screen.context');
    }
    const status = result.platformStatus ?? result.status ?? null;
    const context = result.context ?? null;
    this.audit.append(
      result.ok ? 'screen.captured' : 'screen.unsupported',
      {
        ok: result.ok === true,
        mode: status?.mode ?? null,
        level: status?.level ?? null,
        platform: context?.platform ?? status?.platform ?? null,
        backend: context?.backend ?? status?.backend ?? null,
        app: context?.app ?? null,
        windowTitle: context?.windowTitle ?? null,
        fingerprint: result.fingerprint ?? null,
        degraded: result.degraded ?? status?.reasons ?? [],
        durationMs: this.now() - startedAt,
        error: result.ok ? undefined : result.error
      },
      { sessionId, level: result.ok ? 'info' : 'warn' }
    );
    if (!result.ok) {
      this.audit.append(
        'platform.unavailable',
        { method: 'screen.context', error: result.error, detail: result.detail ?? '' },
        { sessionId, level: 'warn' }
      );
    }
    return { ...result, sessionId };
  }

  async preview(params = {}, { sessionId = null } = {}) {
    const action = params?.action;
    if (!action || typeof action !== 'object' || Array.isArray(action)) {
      throw new RpcError(ErrorCodes.INVALID_PARAMS, 'action 必须是对象', { field: 'action' });
    }
    if (!ACTION_KINDS.has(action.kind)) {
      throw new RpcError(ErrorCodes.INVALID_PARAMS, `不支持的动作类型：${action.kind}`, {
        field: 'action.kind',
        supported: [...ACTION_KINDS]
      });
    }

    let result;
    const abortVersion = this.#abortVersion(sessionId);
    try {
      result = await this.platform.preview(action, {
        contextFingerprint: params?.contextFingerprint,
        sessionId: sessionId ?? undefined
      });
    } catch (err) {
      if (err instanceof PlatformRpcError && ['INVALID_ACTION', 'INVALID_PARAMS'].includes(err.code)) {
        throw new RpcError(ErrorCodes.INVALID_PARAMS, err.message, err.data);
      }
      result = this.#platformFailure(err, 'action.preview');
    }

    if (this.#abortVersion(sessionId) !== abortVersion || this.#isAborted(sessionId)) {
      // 预览请求在 abort 前发出、abort 后才返回：不能让迟到的预览重新进入 pending。
      if (result?.previewId) {
        try {
          await this.platform.execute({
            previewId: result.previewId,
            approval: null,
            sessionId: sessionId ?? undefined
          });
        } catch {
          // sidecar 已按会话 epoch 作废时这里只是清理；不掩盖 abort 结果。
        }
      }
      return {
        ok: false,
        error: 'ABORTED',
        detail: '预览在叫停期间返回，已作废；请重新读取上下文',
        executable: false,
        previewId: result?.previewId,
        sessionId
      };
    }
    if (!result.ok) {
      this.audit.append(
        'action.preview_failed',
        {
          kind: action.kind,
          error: result.error,
          detail: result.detail ?? '',
          mode: result.platformStatus?.mode ?? result.status?.mode ?? null
        },
        { sessionId, level: 'warn' }
      );
      return { ...result, sessionId };
    }

    this.#store({
      previewId: result.previewId,
      actionDigest: result.actionDigest,
      fingerprint: result.fingerprint,
      risk: result.risk,
      verdict: result.verdict,
      ruleId: result.ruleId,
      reasons: result.reasons ?? [],
      kind: result.action,
      target: result.target,
      chars: typeof action.text === 'string' ? action.text.length : 0,
      expiresAt: result.expiresAt,
      createdAt: this.now(),
      sessionId,
      aborted: false,
      ticketId: null,
      confirmation:
        result.verdict === 'allow'
          ? 'not_required'
          : result.verdict === 'deny'
            ? 'denied_by_policy'
            : 'pending'
    });

    this.audit.append(
      'action.previewed',
      {
        previewId: result.previewId,
        kind: result.action,
        target: result.target,
        chars: typeof action.text === 'string' ? action.text.length : 0,
        risk: result.risk,
        verdict: result.verdict,
        ruleId: result.ruleId,
        actionDigest: result.actionDigest,
        fingerprint: result.fingerprint,
        confirmationLevel: result.confirmation?.level ?? 'none',
        expiresAt: result.expiresAt
      },
      { sessionId }
    );
    return { ...result, sessionId };
  }

  async confirm(params = {}, { sessionId = null } = {}) {
    const previewId = params?.previewId;
    if (typeof previewId !== 'string' || !previewId) {
      throw new RpcError(ErrorCodes.INVALID_PARAMS, 'previewId 必填', { field: 'previewId' });
    }
    const item = this.pending.get(previewId);
    if (!item) {
      throw new RpcError(ErrorCodes.INVALID_PARAMS, `未知预览：${previewId}`, {
        code: 'PREVIEW_NOT_FOUND'
      });
    }
    if (item.sessionId && sessionId && item.sessionId !== sessionId) {
      throw new RpcError(ErrorCodes.CROSS_SESSION_DENIED, '预览不属于当前会话', {
        previewId
      });
    }
    if (item.expiresAt <= this.now()) {
      this.pending.delete(previewId);
      throw new RpcError(ErrorCodes.INVALID_PARAMS, '预览已过期，请重新预览', {
        code: 'PREVIEW_EXPIRED'
      });
    }
    if (item.aborted || this.#isAborted(sessionId)) {
      item.aborted = true;
      this.tickets.revokePreview(previewId, 'action_abort');
      throw new RpcError(ErrorCodes.INVALID_PARAMS, '预览已被叫停作废', { code: 'ABORTED' });
    }
    if (item.verdict === 'deny') {
      this.audit.append(
        'action.confirm_rejected',
        {
          previewId,
          error: 'POLICY_DENIED',
          reason: item.reasons?.[0] ?? 'policy.denied',
          risk: item.risk
        },
        { sessionId, level: 'warn' }
      );
      return {
        ok: false,
        approved: false,
        previewId,
        error: 'POLICY_DENIED',
        detail: item.reasons?.[0] ?? 'policy.denied',
        ticketId: null,
        ticket: null
      };
    }

    if (params?.approved !== true) {
      item.confirmation = 'denied';
      this.audit.append(
        'action.confirm_denied',
        {
          previewId,
          kind: item.kind,
          risk: item.risk,
          verdict: item.verdict,
          reason: typeof params?.reason === 'string' ? params.reason : 'not_approved'
        },
        { sessionId, level: 'warn' }
      );
      return {
        ok: true,
        approved: false,
        previewId,
        actionDigest: item.actionDigest,
        ticketId: null,
        ticket: null
      };
    }

    if (item.verdict === 'allow') {
      item.confirmation = 'not_required';
      return {
        ok: true,
        approved: true,
        ticketRequired: false,
        previewId,
        actionDigest: item.actionDigest,
        ticketId: null,
        ticket: null
      };
    }

    const channel = typeof params?.channel === 'string' ? params.channel : 'button';
    if (!CHANNELS.has(channel)) {
      this.audit.append(
        'action.confirm_rejected',
        { previewId, error: 'INVALID_CHANNEL', channel },
        { sessionId, level: 'warn' }
      );
      return {
        ok: false,
        approved: false,
        previewId,
        error: 'INVALID_CHANNEL',
        ticketId: null
      };
    }
    const strong = item.verdict === 'require_strong_confirm';
    if (strong && !['button', 'voice'].includes(channel)) {
      this.audit.append(
        'action.confirm_rejected',
        { previewId, error: 'CONFIRMATION_LEVEL_TOO_LOW', channel, verdict: item.verdict },
        { sessionId, level: 'warn' }
      );
      return {
        ok: false,
        approved: false,
        previewId,
        error: 'CONFIRMATION_LEVEL_TOO_LOW',
        detail: '强确认动作只接受 button 或 voice 渠道',
        ticketId: null
      };
    }

    if (item.ticketId && this.tickets.has(item.ticketId)) {
      const existing = this.tickets.peek(item.ticketId);
      if (existing.sessionId && sessionId && existing.sessionId !== sessionId) {
        throw new RpcError(ErrorCodes.CROSS_SESSION_DENIED, '票据不属于当前会话', {
          previewId
        });
      }
      return {
        ok: true,
        approved: true,
        ticketRequired: true,
        idempotent: true,
        previewId,
        ticketId: existing.ticketId,
        ticket: existing,
        level: existing.level,
        expiresAt: existing.expiresAt,
        actionDigest: existing.actionDigest,
        fingerprint: existing.fingerprint
      };
    }

    const evidenceId =
      typeof params?.evidenceId === 'string' && params.evidenceId
        ? params.evidenceId
        : `ev_${randomBytes(8).toString('base64url')}`;
    const level = strong ? TICKET_LEVEL.STRONG : TICKET_LEVEL.NORMAL;
    const ticket = this.tickets.grant({
      previewId,
      actionDigest: item.actionDigest,
      fingerprint: item.fingerprint,
      level,
      channel,
      evidenceId,
      sessionId
    });
    item.ticketId = ticket.ticketId;
    item.confirmation = 'granted';

    this.audit.append(
      'action.confirmed',
      {
        previewId,
        kind: item.kind,
        risk: item.risk,
        verdict: item.verdict,
        actionDigest: item.actionDigest,
        fingerprint: item.fingerprint,
        ticketId: ticket.ticketId,
        level,
        channel,
        evidenceId
      },
      { sessionId }
    );
    return {
      ok: true,
      approved: true,
      ticketRequired: true,
      previewId,
      ticketId: ticket.ticketId,
      ticket,
      level,
      channel,
      evidenceId,
      expiresAt: ticket.expiresAt,
      actionDigest: ticket.actionDigest,
      fingerprint: ticket.fingerprint
    };
  }

  async execute(params = {}, { sessionId = null } = {}) {
    const previewId = params?.previewId;
    if (typeof previewId !== 'string' || !previewId) {
      throw new RpcError(ErrorCodes.INVALID_PARAMS, 'previewId 必填', { field: 'previewId' });
    }
    const ticketId = typeof params?.ticketId === 'string' ? params.ticketId : null;
    const item = this.pending.get(previewId);

    if (!item) {
      return this.#refusedOut(sessionId, previewId, 'PREVIEW_NOT_FOUND', '预览不存在、已执行或已过期', null);
    }
    if (item.sessionId && item.sessionId !== sessionId) {
      // 预览归属另一个会话：按协议返回 403 语义（JSON-RPC -32009），不执行、不泄漏票据。
      throw new RpcError(ErrorCodes.CROSS_SESSION_DENIED, '预览不属于当前会话', { previewId });
    }
    if (item.aborted || this.#isAborted(sessionId)) {
      item.aborted = true;
      // 保留作废墓碑到预览过期/下一轮清理：重复 execute 与迟到的 confirm 都稳定返回 ABORTED，
      // 而不是在首次执行后退化成 PREVIEW_NOT_FOUND。
      this.tickets.revokePreview(previewId, 'action_abort');
      return this.#refusedOut(sessionId, previewId, 'ABORTED', '预览已被叫停作废', item);
    }
    if (item.expiresAt <= this.now()) {
      this.pending.delete(previewId);
      return this.#refusedOut(sessionId, previewId, 'PREVIEW_EXPIRED', '预览已过期', item);
    }
    if (item.verdict === 'deny') {
      this.pending.delete(previewId);
      const reason = item.reasons?.[0] ?? 'policy.denied';
      return this.#refusedOut(sessionId, previewId, 'POLICY_DENIED', reason, item);
    }

    let confirmationUsed = null;
    let approval = null;
    if (item.verdict !== 'allow') {
      if (!ticketId) {
        return this.#refusedOut(sessionId, previewId, 'APPROVAL_REQUIRED', '高风险动作需要确认票据', item);
      }
      const consumed = this.tickets.consume(ticketId, {
        previewId,
        actionDigest: item.actionDigest,
        fingerprint: item.fingerprint,
        sessionId
      });
      if (!consumed.ok) {
        if (consumed.code === 'TICKET_CROSS_SESSION') {
          throw new RpcError(ErrorCodes.CROSS_SESSION_DENIED, '票据不属于当前会话', {
            previewId
          });
        }
        const error = ['TICKET_EXPIRED', 'TICKET_EXHAUSTED', 'TICKET_MISMATCH'].includes(consumed.code)
          ? 'APPROVAL_STALE'
          : 'APPROVAL_REQUIRED';
        return this.#refusedOut(sessionId, previewId, error, consumed.code, item, {
          ticketCode: consumed.code
        });
      }
      confirmationUsed = {
        ticketId: consumed.ticket.ticketId,
        level: consumed.ticket.level,
        channel: consumed.ticket.channel
      };
      approval = {
        channel: consumed.ticket.channel,
        at: consumed.ticket.confirmedAt,
        evidenceId: consumed.ticket.evidenceId,
        actionDigest: consumed.ticket.actionDigest
      };
    }

    let result;
    try {
      result = await this.platform.execute({ previewId, approval, sessionId: sessionId ?? undefined });
    } catch (err) {
      result = this.#platformFailure(err, 'action.execute', { performed: false });
      result.status = 'failed';
      result.verification = 'unavailable';
      result.notes = [...(result.notes ?? []), 'execution_state_unknown'];
      this.pending.delete(previewId);
      this.audit.append(
        'action.failed',
        {
          previewId,
          kind: item.kind,
          error: result.error,
          detail: result.detail ?? '',
          mode: result.platformStatus?.mode ?? null
        },
        { sessionId, level: 'error' }
      );
      return { ...result, previewId, confirmationUsed, ok: false };
    }

    this.pending.delete(previewId);
    const status = result.status;
    const isSuccess = SUCCESS_STATUS.has(status);
    const data = {
      previewId,
      kind: item.kind,
      target: item.target,
      chars: item.chars,
      status,
      verification: result.verification,
      performed: result.performed === true,
      actionDigest: item.actionDigest,
      fingerprint: item.fingerprint,
      error: result.error ?? undefined,
      notes: result.notes ?? [],
      mode: result.mode ?? result.platformStatus?.mode ?? null,
      ticketId: confirmationUsed?.ticketId ?? null
    };
    if (isSuccess) {
      this.audit.append('action.executed', data, { sessionId });
    } else if (status === 'refused') {
      this.audit.append('action.refused', data, { sessionId, level: 'warn' });
    } else {
      this.audit.append('action.failed', data, { sessionId, level: 'error' });
    }

    return {
      ...result,
      ok: isSuccess,
      previewId,
      confirmationUsed
    };
  }

  async abort(params = {}, { sessionId = null } = {}) {
    const reason = typeof params?.reason === 'string' ? params.reason : 'action_abort';
    const scope = sessionId ?? '__global__';
    const existing = this.aborts.get(scope);
    if (existing) {
      // 同一叫停周期内的重复/并发请求共享第一次结果，不重复写审计、不重复撤销计数。
      const first = await existing;
      return { ...first, idempotent: true };
    }
    if (this.#isAborted(sessionId)) {
      // 兼容闩锁由全局 abort 设置、但本周期没有 session scope Promise 的情况。
      return {
        ok: true,
        aborted: true,
        idempotent: true,
        sessionId,
        abortVersion: this.#abortVersion(sessionId),
        reason: 'already_aborted',
        previewsMarked: 0,
        ticketsRevoked: 0,
        platform: null,
        platformError: null
      };
    }

    // 同步完成本会话的作废标记与票据撤销，再 await sidecar：
    // abort 与 confirm/execute 竞争时，后进入的同步调用一定看到 aborted。
    const version = this.#abortVersion(sessionId) + 1;
    this.abortVersions.set(sessionId, version);
    this.abortedSessions.add(sessionId);
    let marked = 0;
    let revokedCount = 0;
    for (const item of this.pending.values()) {
      if (sessionId && item.sessionId !== sessionId) continue;
      if (!item.aborted) marked += 1;
      item.aborted = true;
      if (item.ticketId) {
        revokedCount += this.tickets.revokePreview(item.previewId, reason).revoked;
      }
    }
    const revoked = sessionId
      ? this.tickets.revokeSession(sessionId, reason)
      : this.tickets.revokeAll(reason);
    revokedCount += revoked.revoked;

    const operation = (async () => {
      let platformResult = null;
      let platformError = null;
      try {
        platformResult = await this.platform.abort({
          reason,
          sessionId: sessionId ?? undefined
        });
      } catch (err) {
        platformError = {
          error: err?.code ?? 'PLATFORM_UNAVAILABLE',
          detail: err?.message ?? String(err)
        };
      }

      this.audit.append(
        'action.aborted',
        {
          reason,
          sessionScoped: sessionId !== null,
          abortVersion: version,
          idempotent: false,
          markedPreviews: marked,
          clearedPreviews: platformResult?.clearedPreviews ?? null,
          revokedTickets: revokedCount,
          epoch: platformResult?.epoch ?? null,
          platformError
        },
        { sessionId, level: 'warn' }
      );

      return {
        ok: true,
        aborted: true,
        idempotent: false,
        sessionId,
        abortVersion: version,
        reason,
        previewsMarked: marked,
        ticketsRevoked: revokedCount,
        platform: platformResult,
        platformError
      };
    })();
    this.aborts.set(scope, operation);
    return operation;
  }

  async debug(params = {}) {
    const status = await this.platform.status();
    if (status?.mode !== 'mock') {
      throw new RpcError(ErrorCodes.INVALID_PARAMS, 'debug.state 只在显式 mock 模式下可用', {
        code: 'MOCK_ONLY',
        mode: status?.mode ?? null
      });
    }
    const result = await this.platform.debug(params ?? {});
    if ((params?.op ?? 'state') === 'fixture') {
      this.audit.append(
        'debug.fixture',
        { keys: Object.keys(params ?? {}).sort(), activeApp: result.activeApp },
        { level: 'warn' }
      );
    }
    return result;
  }

  // -- 内部 ---------------------------------------------------------------

  #abortVersion(sessionId) {
    return this.abortVersions.get(sessionId) ?? 0;
  }

  #isAborted(sessionId) {
    if (sessionId) {
      return this.abortedSessions.has(sessionId) || this.abortedSessions.has(null);
    }
    return this.abortedSessions.has(null);
  }

  #clearAbort(sessionId) {
    if (sessionId) {
      this.abortedSessions.delete(sessionId);
      this.aborts.delete(sessionId);
      return;
    }
    this.abortedSessions.delete(null);
    this.aborts.delete('__global__');
  }

  /** 预览归属会话；不存在返回 undefined，用于 batch 预检与跨会话拒绝。 */
  ownerOf(previewId) {
    const item = previewId ? this.pending.get(previewId) : null;
    return item ? item.sessionId : undefined;
  }

  /** 票据归属会话；不存在返回 undefined。 */
  ticketOwnerOf(ticketId) {
    const ticket = ticketId ? this.tickets.peek(ticketId) : null;
    return ticket ? ticket.sessionId : undefined;
  }

  #store(item) {
    for (const [id, existing] of this.pending) {
      if (existing.expiresAt <= this.now()) this.pending.delete(id);
    }
    while (this.pending.size >= MAX_PENDING) {
      this.pending.delete(this.pending.keys().next().value);
    }
    this.pending.set(item.previewId, { ...item });
  }

  #refusedOut(sessionId, previewId, error, detail, item, extra = {}) {
    const result = { ...refused(previewId, error, detail), ...extra };
    this.audit.append(
      'action.refused',
      {
        previewId,
        kind: item?.kind ?? null,
        target: item?.target ?? null,
        chars: item?.chars ?? 0,
        risk: item?.risk ?? null,
        verdict: item?.verdict ?? null,
        error,
        detail,
        performed: false,
        ...extra
      },
      { sessionId, level: 'warn' }
    );
    return result;
  }

  #platformFailure(err, method, extra = {}) {
    const unavailable = err instanceof PlatformUnavailableError;
    const code = err?.code ?? (unavailable ? 'PLATFORM_UNAVAILABLE' : 'PLATFORM_ERROR');
    const detail = err?.message ?? String(err);
    this.audit.append(
      'platform.error',
      { method, error: code, detail: detail.slice(0, 300), platform: this.platform.snapshot?.() ?? null },
      { level: 'error' }
    );
    return {
      ok: false,
      error: code,
      detail,
      ...extra,
      platformStatus: {
        mode: 'unavailable',
        level: 'unsupported',
        realInjection: false,
        degraded: true,
        message: '平台 sidecar 不可用'
      },
      status: {
        mode: 'unavailable',
        level: 'unsupported',
        realInjection: false,
        degraded: true,
        message: '平台 sidecar 不可用'
      }
    };
  }
}
