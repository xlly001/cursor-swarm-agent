/**
 * MCP 工具定义（含 MCP 规范要求的四项注解）。
 *
 * 注解语义（供宿主决定是否自动执行）：
 *   readOnlyHint    只读，不改动外部状态；
 *   destructiveHint 可能造成不可逆改动（删除、提交、外部写操作）；
 *   idempotentHint  同样参数重复调用结果一致；
 *   openWorldHint   会触及本机之外的世界（网络等）。
 *
 * 高风险动作不会因为工具调用就执行：一律进队列并等待人工确认。
 */

import { RpcError, ErrorCodes } from './errors.mjs';
import { ACTION_SPECS } from './actions.mjs';

function textResult(payload, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
    ...(isError ? { isError: true } : {})
  };
}

function requireString(args, key) {
  if (typeof args?.[key] !== 'string' || args[key].trim() === '') {
    throw new RpcError(ErrorCodes.INVALID_PARAMS, `参数 ${key} 必须是非空字符串`, { field: key });
  }
  return args[key];
}

function terminationSessionOf(ctx, args, method) {
  const sessionId = ctx.service.authorizeTermination(method, args, ctx?.transport ?? null);
  const session = ctx.service.sessions.get(sessionId);
  if (!session) throw new RpcError(ErrorCodes.SESSION_NOT_FOUND, `会话不存在或已关闭：${sessionId}`, { sessionId });
  return session;
}

function sessionOf(ctx, args) {
  // 已绑定会话的连接（WS / MCP / stdio）只能操作自己的会话；
  // 无会话的 HTTP 请求才允许显式指定 sessionId。
  const bound = ctx?.transport?.sessionId ? ctx.service.sessions.get(ctx.transport.sessionId) : null;
  if (bound) {
    if (typeof args?.sessionId === 'string' && args.sessionId && args.sessionId !== bound.id) {
      throw new RpcError(ErrorCodes.CROSS_SESSION_DENIED, '不能操作其他会话', { sessionId: args.sessionId });
    }
    return bound;
  }
  if (args?.sessionId) return ctx.service.getSession(args.sessionId);
  return ctx.session;
}

export function buildTools(service) {
  const actionTypes = Object.keys(ACTION_SPECS);

  return [
    {
      name: 'bridge_status',
      title: '桥接服务状态',
      description:
        '返回桥接服务与当前语音会话的状态：状态机阶段、动作队列长度、待确认请求、流式背压统计。只读，用于排障与巡检。',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: '目标会话；省略时使用当前连接绑定的会话。' }
        },
        additionalProperties: false
      },
      annotations: { title: '桥接服务状态', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: async (args, ctx) => {
        const session = sessionOf(ctx, args);
        return textResult({
          ok: true,
          server: service.info(),
          session: session.snapshot(),
          metrics: service.metrics()
        });
      }
    },
    {
      name: 'voice_listen',
      title: '采集一句语音并转写',
      description:
        '采集一句语音并返回唯一一次最终转写（mock ASR 不接麦克风，按 mockCaptureMs 返回脚本化文本）。真正接入时把 PCM16 音频推进 WS 二进制帧即可。没有听到内容时返回空文本，不要猜测。',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          timeoutMs: { type: 'number', description: '最长聆听时间；mock 下上限为 mockCaptureMs。' },
          utterance: { type: 'string', description: 'mock 专用：指定本次被"听到"的文本。' }
        },
        additionalProperties: false
      },
      annotations: { title: '采集语音', readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      handler: async (args, ctx) => {
        const session = sessionOf(ctx, args);
        const result = await session.listenOnce({ timeoutMs: args?.timeoutMs, utterance: args?.utterance });
        if (result.aborted) {
          return textResult({ ok: false, aborted: true, note: '本轮聆听已被叫停。' }, true);
        }
        return textResult({
          ok: true,
          text: result.text,
          confidence: result.confidence,
          isFinal: true,
          durationMs: result.durationMs,
          engine: 'mock-asr'
        });
      }
    },
    {
      name: 'voice_speak',
      title: '播报一段文本',
      description: '把文本交给本地播报队列（mock TTS）。返回动作 ID，可用 action_status 查询执行结果。',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          text: { type: 'string', description: '要播报的文本。' },
          voice: { type: 'string', description: '音色标识，默认 mock-zh。' }
        },
        required: ['text'],
        additionalProperties: false
      },
      annotations: { title: '语音播报', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      handler: async (args, ctx) => {
        const session = sessionOf(ctx, args);
        const action = service.queue.enqueue({
          sessionId: session.id,
          type: 'speak',
          params: { text: requireString(args, 'text'), voice: args?.voice }
        });
        return textResult({ ok: true, ...action });
      }
    },
    {
      name: 'action_enqueue',
      title: '提交动作到执行队列',
      description:
        `把动作放进串行执行队列。支持类型：${actionTypes.join('、')}。高风险动作（如 file.delete、device.lock）不会直接执行，会先发起人工确认；确认超时或拒绝即视为不执行。`,
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          type: { type: 'string', enum: actionTypes, description: '动作类型。' },
          params: { type: 'object', description: '动作参数，按类型校验。' },
          requireConfirmation: { type: 'boolean', description: '可为低风险动作追加确认；false 不能降低中/高风险或破坏性动作的服务端确认要求。' }
        },
        required: ['type'],
        additionalProperties: false
      },
      annotations: { title: '提交动作', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      handler: async (args, ctx) => {
        const session = sessionOf(ctx, args);
        const action = service.queue.enqueue({
          sessionId: session.id,
          type: requireString(args, 'type'),
          params: args?.params ?? {},
          requireConfirmation: typeof args?.requireConfirmation === 'boolean' ? args.requireConfirmation : null
        });
        return textResult({ ok: true, ...action });
      }
    },
    {
      name: 'action_status',
      title: '查询动作状态',
      description: '按动作 ID 查询，或列出当前会话的动作与队列汇总。只读。',
      inputSchema: {
        type: 'object',
        properties: {
          actionId: { type: 'string' },
          sessionId: { type: 'string' },
          activeOnly: { type: 'boolean', description: '只返回排队/等待确认/执行中的动作。' }
        },
        additionalProperties: false
      },
      annotations: { title: '查询动作', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: async (args, ctx) => {
        const session = sessionOf(ctx, args);
        if (args?.actionId) {
          const action = service.queue.get(args.actionId, { sessionId: session.id });
          if (!action) throw new RpcError(ErrorCodes.INVALID_PARAMS, `未知动作或不属于当前会话：${args.actionId}`);
          return textResult({ ok: true, action });
        }
        return textResult({
          ok: true,
          queue: service.queue.snapshot({ sessionId: session.id }),
          actions: service.queue.list({ sessionId: session.id, activeOnly: args?.activeOnly === true })
        });
      }
    },
    {
      name: 'action_cancel',
      title: '取消动作',
      description: '取消单个动作或清空当前会话队列。正在执行的动作会在执行器返回后标记为 canceled，不做回滚。',
      inputSchema: {
        type: 'object',
        properties: {
          actionId: { type: 'string' },
          all: { type: 'boolean', description: '取消当前会话所有未完成动作。' },
          sessionId: { type: 'string' }
        },
        additionalProperties: false
      },
      annotations: { title: '取消动作', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: async (args, ctx) => {
        const session = terminationSessionOf(ctx, args, 'queue.cancel');
        if (args?.all === true) {
          const count = service.queue.cancelAll('canceled_by_client', { sessionId: session.id });
          return textResult({ ok: true, canceled: count });
        }
        if (!args?.actionId) throw new RpcError(ErrorCodes.INVALID_PARAMS, 'actionId 或 all 必填');
        return textResult({
          ok: true,
          action: service.queue.cancel(args.actionId, 'canceled_by_client', { sessionId: session.id })
        });
      }
    },
    {
      name: 'confirm_request',
      title: '请求人工确认',
      description:
        '向用户发起一次明确确认，只有在明确同意时返回 approved=true；超时、拒绝、任何含混回答都返回 false。宿主应把问题展示给用户后再作答。',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          question: { type: 'string', description: '展示给用户的确认问题。' },
          summary: { type: 'string', description: '被确认动作的摘要。' },
          risk: { type: 'string', enum: ['low', 'medium', 'high'], description: '风险等级，默认 high。' },
          timeoutMs: { type: 'number', description: '等待时长，默认 15000。' }
        },
        required: ['question'],
        additionalProperties: false
      },
      annotations: { title: '请求确认', readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      handler: async (args, ctx) => {
        const session = sessionOf(ctx, args);
        const decision = await service.confirm.request({
          sessionId: session.id,
          question: requireString(args, 'question'),
          summary: args?.summary ?? null,
          risk: args?.risk ?? 'high',
          timeoutMs: args?.timeoutMs,
          push: (payload) => session.pushConfirmation(payload)
        });
        return textResult({
          ok: decision.approved,
          confirmed: decision.approved,
          reason: decision.reason,
          source: decision.source,
          confirmId: decision.confirmId
        });
      }
    },
    {
      name: 'session_abort',
      title: '叫停当前会话',
      description: '立刻叫停：中止转写与 LLM 流、清空动作队列、拒绝所有未决确认。幂等。',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          reason: { type: 'string', description: '叫停原因，写入审计。' }
        },
        additionalProperties: false
      },
      annotations: { title: '叫停会话', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: async (args, ctx) => {
        const session = terminationSessionOf(ctx, args, 'session.abort');
        return textResult({ ok: true, ...session.abort(args?.reason ?? 'mcp_session_abort') });
      }
    },
    {
      name: 'session_close',
      title: '关闭并收尾当前会话',
      description:
        '停止聆听与动作、拒绝未决确认并写入 session.closed 收尾审计，随后当前 MCP 会话 ID 失效。用于显式结束，使审计 verify 不再把该会话列为未收尾；只是叫停当前工作请用 session_abort。',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          reason: { type: 'string', description: '关闭原因，写入审计。' }
        },
        additionalProperties: false
      },
      annotations: { title: '关闭会话', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: async (args, ctx) => {
        const session = terminationSessionOf(ctx, args, 'session.close');
        return textResult({ ok: true, ...service.closeSession(session.id, args?.reason) });
      }
    },
    {
      name: 'turn_run',
      title: '跑完一轮语音代理',
      description:
        '给定一句用户话术，跑完「转写结果 → mock LLM 流式回复 → 工具调用 → 动作队列（含高风险确认）」整轮，返回最终文本与动作列表。用于联调，不接真实模型。',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          text: { type: 'string', description: '用户话术（等价于 ASR 的最终转写）。' },
          awaitActions: { type: 'boolean', description: '是否等动作队列跑完，默认 true。' },
          allowTools: { type: 'boolean', description: '是否允许触发工具调用，默认 true。' }
        },
        required: ['text'],
        additionalProperties: false
      },
      annotations: { title: '跑完一轮', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      handler: async (args, ctx) => {
        const session = sessionOf(ctx, args);
        const result = await session.runTurn({
          text: requireString(args, 'text'),
          source: 'mcp',
          awaitActions: args?.awaitActions !== false,
          allowTools: typeof args?.allowTools === 'boolean' ? args.allowTools : null
        });
        return textResult({ ok: true, ...result });
      }
    },
    {
      name: 'screen_context',
      title: '读取屏幕上下文',
      description:
        '读取当前桌面：前台应用、窗口标题、焦点控件、可见文本与受限控件树，并返回上下文指纹。Linux X11 有 xdotool 时走真实采集；无显示或 Wayland 时回退 mock，并在 status.level / degraded / warning 中如实标注 unsupported 或 degraded。密码框值不会出现在结果里。',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          includeSubtree: { type: 'boolean', description: '是否读取控件子树，默认 true。' },
          includeValues: { type: 'boolean', description: '是否读取控件值（密码框恒为空），默认 true。' },
          maxNodes: { type: 'number', description: '子树节点上限，默认 400。' },
          maxDepth: { type: 'number', description: '子树深度上限，默认 6。' },
          resetAbort: { type: 'boolean', description: '是否清除上一轮叫停状态，默认 true。' }
        },
        additionalProperties: false
      },
      annotations: { title: '读取屏幕上下文', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: async (args, ctx) => {
        const session = sessionOf(ctx, args);
        const options = {};
        for (const key of ['includeSubtree', 'includeValues', 'maxNodes', 'maxDepth']) {
          if (args?.[key] !== undefined) options[key] = args[key];
        }
        const result = await service.platformService.context(
          { options, resetAbort: args?.resetAbort !== false },
          { sessionId: session.id }
        );
        return textResult(result, result.ok === false);
      }
    },
    {
      name: 'action_preview',
      title: '预览屏幕动作',
      description:
        '只读预览：输入 type_text / press_key / click / submit 动作，返回风险级别、策略结论、上下文指纹、动作摘要与确认要求。预览本身零副作用；拒绝类结论（密码框、黑名单、盲点、短文本提交、换行）会在执行前拦截。',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          kind: { type: 'string', enum: ['type_text', 'press_key', 'click', 'submit'], description: '动作类型。' },
          text: { type: 'string', description: 'type_text 要输入的文本（不含提交语义）。' },
          keys: { type: 'string', description: 'press_key 的按键组合，例如 ctrl+s。' },
          targetId: { type: 'string', description: '目标控件 id（来自 screen_context 的控件树）；省略时使用当前焦点。' },
          point: {
            type: 'object',
            properties: { x: { type: 'integer' }, y: { type: 'integer' } },
            required: ['x', 'y'],
            additionalProperties: false,
            description: '坐标点击（屏幕坐标）；必须同时提供 contextFingerprint，且坐标要命中上下文中的控件。'
          },
          textMode: { type: 'string', enum: ['paste', 'type'], description: '输入方式，默认 paste。' },
          submitText: { type: 'string', description: 'submit 动作待提交文本，用于短文本判定。' },
          contextFingerprint: { type: 'string', description: 'screen_context 返回的指纹；不一致时预览直接判为拒绝。' }
        },
        required: ['kind'],
        additionalProperties: false
      },
      annotations: { title: '预览动作', readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      handler: async (args, ctx) => {
        const session = sessionOf(ctx, args);
        const kind = requireString(args, 'kind');
        const action = { kind };
        for (const key of ['text', 'keys', 'targetId', 'textMode', 'submitText', 'point']) {
          if (args?.[key] !== undefined) action[key] = args[key];
        }
        const result = await service.platformService.preview(
          { action, contextFingerprint: args?.contextFingerprint },
          { sessionId: session.id }
        );
        return textResult(result, result.ok === false);
      }
    },
    {
      name: 'action_confirm',
      title: '确认屏幕动作并领取票据',
      description:
        '对一次预览做人工确认。approved=true 才签发一次性票据；拒绝或含混回答返回 approved=false 且不签发票据。强确认动作只接受 button / voice 渠道，hotkey 不够。票据绑定 previewId + 动作摘要 + 上下文指纹，30 秒过期且只能消费一次。',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          previewId: { type: 'string', description: 'action_preview 返回的预览 id。' },
          approved: { type: 'boolean', description: '是否明确同意；省略视为拒绝。' },
          channel: { type: 'string', enum: ['button', 'voice', 'hotkey'], description: '确认渠道，默认 button。' },
          evidenceId: { type: 'string', description: '确认证据号（HUD 按钮 id、语音片段 id 等），写入审计。' },
          reason: { type: 'string', description: '拒绝原因，写入审计。' }
        },
        required: ['previewId'],
        additionalProperties: false
      },
      annotations: { title: '确认动作', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      handler: async (args, ctx) => {
        const session = sessionOf(ctx, args);
        const result = await service.platformService.confirm(args ?? {}, { sessionId: session.id });
        return textResult(result, result.ok === false);
      }
    },
    {
      name: 'action_execute',
      title: '执行已预览的屏幕动作',
      description:
        '执行一次已预览动作，执行前会重新采集并比对上下文指纹；目标漂移、预览过期、票据缺失/不匹配一律 refused 且零副作用。执行后返回 succeeded / executed_unverified / refused / failed / unsupported，读不到控件值时不会写成 succeeded。',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          previewId: { type: 'string', description: 'action_preview 返回的预览 id。' },
          ticketId: { type: 'string', description: 'action_confirm 签发的一次性票据；allow 级动作可省略。' }
        },
        required: ['previewId'],
        additionalProperties: false
      },
      annotations: { title: '执行动作', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      handler: async (args, ctx) => {
        const session = sessionOf(ctx, args);
        const result = await service.platformService.execute(
          { previewId: args?.previewId, ticketId: args?.ticketId },
          { sessionId: session.id }
        );
        return textResult(result, result.ok !== true);
      }
    },
    {
      name: 'action_abort',
      title: '叫停屏幕动作',
      description:
        '立即叫停平台动作：作废所有未执行预览与未使用票据，之后对旧预览的执行请求返回 ABORTED 且零副作用。已发出的单条平台命令可能已经完成，不会回滚。',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          reason: { type: 'string', description: '叫停原因，写入审计。' }
        },
        additionalProperties: false
      },
      annotations: { title: '叫停动作', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: async (args, ctx) => {
        const session = terminationSessionOf(ctx, args, 'action.abort');
        const result = await service.platformService.abort(
          { reason: args?.reason },
          { sessionId: session.id }
        );
        return textResult(result);
      }
    },
    {
      name: 'audit_query',
      title: '查询审计事件',
      description: '按序号/会话/类型查询哈希链审计事件。审计只追加，可用于事后追责与断点校验。',
      inputSchema: {
        type: 'object',
        properties: {
          since: { type: 'number', description: '只返回 seq 大于该值的事件。' },
          limit: { type: 'number', description: '最多返回条数，默认 100。' },
          sessionId: { type: 'string' },
          types: { type: 'array', items: { type: 'string' }, description: '只返回这些事件类型。' }
        },
        additionalProperties: false
      },
      annotations: { title: '查询审计', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: async (args) => {
        const events = service.audit.list({
          since: Number(args?.since ?? 0),
          limit: Math.min(500, Math.max(1, Number(args?.limit ?? 100))),
          sessionId: args?.sessionId ?? null,
          types: Array.isArray(args?.types) ? args.types : null
        });
        return textResult({ ok: true, count: events.length, events, head: service.audit.head() });
      }
    }
  ];
}
