# skl/2 线路协议规范

- 协议 ID：`skl/2`；封装版本：`2`；帧版本：`2.0`
- 来源：`architecture/target.md` §5.1 的线路契约定稿，本文把它落成可实现、可 conformance 的规范
- 机器契约：`schema/*.json`（JSON Schema draft 2020-12）、`types/skl2.d.ts`
- 帧注册表：`schema/registry.json`（唯一权威清单）
- 变更规则：主版本内只做加法；破坏性改动升 `skl/3`

## 1. 范围

本切面实现 13 个帧：

| 方向 | 帧 |
| --- | --- |
| 客户端 → 宿主 | `hello`、`ping`、`action.approve`、`action.cancel`、`session.stop` |
| 宿主 → 客户端 | `welcome`、`asr.partial`、`asr.final`、`plan.proposal`、`action.awaiting_approval`、`action.result`、`error`、`stopped` |
| 双向 | `error` |

其中 `hello`、`ping` 是握手与存活所必需的支撑帧；其余 11 个是交付的核心帧（`registry.json` 中 `tier: "core"`）。

以下帧在 `target.md` 中存在，但不在本切面，已在 `registry.json.reserved` 登记。宿主收到这些类型一律回 `error{code:"unsupported_frame"}`，不得静默丢弃：

`audio.open`、`audio.end`、`screen.request`、`plan.request`、`context.frame`、`audit.record`

## 2. 传输与封装

### 2.1 传输

- 端点：`ws://host:port/skl2`；健康检查：`GET /health`。
- 文本帧：UTF-8 JSON，一个 WS 消息承载恰好一帧。
- 二进制帧：预留给音频旁路（PCM16LE / 16kHz / 单声道 / 640B@20ms），本切面未实现；宿主收到二进制帧回 `error{unsupported_frame, params:{binary:true}}`。
- 控制帧上限：`limits.maxFrameBytes`（缺省 65536，即 64 KiB，按 UTF-8 字节数计）。超限时宿主尽力先发 `error{frame_too_large}`，随后以 `1009` 关闭。

### 2.2 封装

```json
{
  "v": 2,
  "id": "c-1a2b3c-7",
  "seq": 17,
  "ts": 1766000000000,
  "session": "ses_9f8e7d6c5b4a3210",
  "type": "action.approve",
  "payload": { "proposalId": "prp_save01", "decision": "approve", "channel": "button" }
}
```

| 字段 | 必填 | 约束 |
| --- | --- | --- |
| `v` | 是 | 必须是数字 `2`；`1` 或其它值 → `version_mismatch` |
| `id` | 是 | `^[A-Za-z0-9_.:-]{1,64}$`；幂等键，同一发送端窗口内重复出现必须被忽略 |
| `seq` | 是 | 整数 `0..2^53-1`；同一发送端严格递增 |
| `ts` | 是 | epoch 毫秒，整数 `≥0` |
| `session` | 否 | `^ses_[A-Za-z0-9_-]{1,48}$`；`hello` 之前允许缺省，绑定后必须与握手结果一致 |
| `type` | 是 | `^[a-z][a-z0-9]*(\.[a-z][a-z0-9_]*)*$`，且必须在注册表内 |
| `payload` | 是 | JSON 对象；各帧约束见 §7 |

封装层允许未知成员（向前兼容）。生产方新增成员应使用 `x-` 前缀；接收方不得因未知顶层成员拒帧。

## 3. 握手与版本协商

```
客户端                         宿主
  │  hello {clientId, platform, appVersion, accept, protocols?, token?, locale?, caps?}
  │ ───────────────────────────────▶
  │                         校验版本/鉴权
  │  welcome {sessionId, protocol:"skl/2", server, caps, limits, auth, frames}
  │ ◀───────────────────────────────
  │  之后才允许 ping / approve / cancel / stop
```

规则：

1. 连接建立后，客户端 **第一条帧必须是 `hello`**；未握手先发其它帧 → `error{not_authenticated}` + 关闭码 `4401`。
2. 版本协商取 `hello.protocols` 与宿主支持集 `["skl/2"]` 的交集；`protocols` 缺省视为 `["skl/2"]`。
   - 无交集 → `error{version_mismatch, params:{supported, host}}` + 关闭码 `4400`。
   - 封装 `v` 不是 `2` 同样按 `version_mismatch` + `4400` 处理（无论是否已握手）。
3. `hello.protocols` 中出现未来版本（如 `skl/3`）不算错误，只要包含 `skl/2` 就按 `skl/2` 降级，宿主**不得**发送 `skl/3` 的帧。
4. `welcome.frames` 是宿主本次连接可下发的帧类型，等于「宿主可发帧集合 ∩ `hello.accept`」，且必须包含 `welcome` 自身。
5. 同一连接上第二次 `hello`（不同 `id`）→ `error{malformed_frame}`，原会话不被破坏；客户端重连应新建连接或先 `session.stop`。
6. 客户端默认在 5 秒内等不到 `welcome` 即视为握手失败（参考实现行为，不是宿主强制项）。

## 4. 能力位

`welcome.caps` 是宿主的完整能力声明，形状固定为六组：

| 组 | 字段 | 说明 |
| --- | --- | --- |
| `audio` | `streaming`, `codecs: ('pcm_s16le'\|'opus')[]`, `maxFps` | 音频采集/编码 |
| `screen` | `uiTree`, `ocr`, `pixels`, `multiMonitor` | 上下文来源 |
| `asr` | `streaming`, `partials`, `languages: string[]`, `offline` | 转写能力 |
| `vision` | `frames`, `fps` | 视觉通道 |
| `action` | `kinds: ActionKind[]`, `apps?`, `requiresApproval: ActionRisk[]` | 可执行动作与必须批准的风险档 |
| `audit` | `hashChain`, `export: ('jsonl'\|'sqlite')[]` | 审计能力 |

义务：

- 客户端 **只可使用** `welcome.caps` 中为真的能力；例如 `caps.asr.partials === false` 时不得依赖 `asr.partial`。
- `hello.caps` 是客户端自报子集，宿主按交集裁剪行为（参考宿主在 `asr.partials === false` 时不发 `asr.partial`），并把交集写回 `welcome.caps`。
- 未声明或未知的能力组必须按「保守降级」处理，不得报错；新增能力组属于加法变更。
- 若客户端请求了宿主未声明能力对应的动作（例如 `action.kind` 不在 `caps.action.kinds`），宿主回 `error{capability_unsupported}`，且不产生副作用。

## 5. 未知字段、未知帧与未知错误码

| 场景 | 接收方行为 | 稳定错误码 |
| --- | --- | --- |
| 封装层出现未知顶层字段 | 忽略，继续处理 | — |
| 数据帧 payload 出现未知字段（`welcome`、`asr.*`、`plan.proposal`、`action.awaiting_approval`、`action.result`、`error`、`stopped`、`hello`、`ping`） | 忽略，继续处理 | — |
| 安全关键帧 payload 出现未知字段（`action.approve`、`action.cancel`、`session.stop`） | 拒帧，不改状态；只放行 `x-` 前缀扩展 | `unknown_field` |
| 未知 `type` | 回 `error{unsupported_frame, params:{type}}`，**保持连接** | `unsupported_frame` |
| 未知 `error.code` | 保留原始 code，按 `internal_error` 语义兜底；不得因未知码崩溃 | — |
| 未知能力组/能力位 | 按 false 处理，不报错 | — |
| 未知二进制帧 | 显式拒绝 | `unsupported_frame` |

「安全关键帧封闭」的原因：批准/撤销/叫停是零副作用闸门，任何未被 schema 认知的字段都可能改变语义，必须显式失败而不是猜测。

## 6. 错误码

`error.payload = {code, messageKey, params?, detail?, retryable, relatedId?}`。

- `code` 是稳定标识；`messageKey` 是 i18n 键；客户端禁止用 `detail` 文本做分支。
- `retryable` 由码表唯一决定；已知码出现不一致的 `retryable` 视为 `malformed_frame`。
- 新增错误码属于加法变更；旧客户端把未知码按 `internal_error` 处理。

| code | retryable | 含义 |
| --- | --- | --- |
| `malformed_frame` | false | 封装或载荷不符合 schema（含 JSON 解析失败） |
| `unsupported_frame` | false | 未登记帧类型或方向不符；连接保持 |
| `version_mismatch` | false | 协议版本无交集；随后 `4400` |
| `not_authenticated` | false | 未完成 `hello`；随后 `4401` |
| `auth_expired` | false | `welcome.auth` 已过期，需重新握手 |
| `frame_too_large` | false | 超过 `limits.maxFrameBytes`；随后 `1009` |
| `unknown_field` | false | 安全关键帧出现未登记字段 |
| `seq_regression` | false | `seq` 未递增；帧被丢弃，连接保持 |
| `session_mismatch` | false | 帧 `session` 与连接绑定会话不一致 |
| `session_stopped` | false | 会话已叫停，需重新 `hello` |
| `proposal_not_found` | false | `proposalId` 不存在或从未待批准 |
| `proposal_mismatch` | false | 批准绑定的不是当前待批准提议 |
| `approval_expired` | false | 批准超过 `expiresAt` |
| `approval_consumed` | false | 批准票据已使用（一次性） |
| `capability_unsupported` | false | 请求的能力位为 false |
| `policy_denied` | false | 策略拒绝，零副作用 |
| `rate_limited` | true | 超过 `limits.rate` |
| `clock_skew` | true | `ts` 偏移超过 `limits.maxClockSkewMs` |
| `internal_error` | true | 未预期异常 |

关闭码约定：`1009` 超帧、`4400` 版本不匹配、`4401` 未握手、`1000` 正常关闭。

## 7. 帧语义

### 7.1 `hello`（c2s）

必填：`clientId`、`platform`（`web|windows|macos|linux|android|ios|cli|unknown`）、`appVersion`、`accept: FrameType[]`（至少 1 项，不得含未登记帧）。

可选：`protocols: string[]`（`^skl/[0-9]+$`）、`token`、`locale`、`caps`。

### 7.2 `ping`（c2s）

必填：`ts`。宿主不回帧，只刷新存活计时；`|now - ts| > limits.maxClockSkewMs` 时回 `error{clock_skew, retryable:true}` 但不断开。

### 7.3 `welcome`（s2c）

必填：`sessionId`、`protocol:"skl/2"`、`server{name,version}`、`caps`、`limits`、`auth{token,expiresAt}`、`frames`。

约束：`frames` 必须含 `welcome`，不得含仅 c2s 的帧；`auth.expiresAt > welcome.ts`；`limits.maxBinaryFrameBytes ≤ limits.maxFrameBytes`。

`limits` 缺省：

```json
{
  "maxFrameBytes": 65536,
  "maxBinaryFrameBytes": 5120,
  "heartbeatMs": 12000,
  "maxClockSkewMs": 5000,
  "idempotencyWindowMs": 300000,
  "maxQueueDepth": 64,
  "approvalTtlMs": 30000,
  "rate": { "framesPerSec": 200, "burst": 400 }
}
```

### 7.4 `asr.partial`（s2c）

必填：`turnId`、`text`（可为空串）、`stableMs`。可选：`language`、`confidence`。
同一 `turnId` 可出现多次；`confidence` 只能为 `-1`（未知）或 `0..1`。

### 7.5 `asr.final`（s2c）

必填：`turnId`、`text`、`confidence`、`language`、`latency{t1,t2,t3}`。
约束：每个 `turnId` 严格一条；`t1 ≤ t2 ≤ t3`；`confidence = -1` 表示未知。

### 7.6 `plan.proposal`（s2c）

必填：`planId`、`turnId`、`steps[]`、`actions[]`（至少 1 条）、`confidence`、`model{providerId,modelId,latencyMs}`。

`ActionProposal` 必填：`proposalId`、`kind`、`risk`、`reversible`、`args`、`rationale`、`preconditions[]`、`expectedEffect{descriptionKey,verify{kind,timeoutMs}}`、`ttlMs`（1..300000）。

约束：`proposalId` 在计划内唯一；`step.actionIds ⊆ actions[].proposalId`；`action.planId` 若存在必须等于 `planId`。
语义：**只提议，不执行**；执行必须经过 §9 的批准流程。

### 7.7 `action.awaiting_approval`（s2c）

必填：`proposalId`、`questionKey`、`questionParams`、`expiresAt`。可选：`risk`、`planId`、`approvalTtlMs`。
约束：`expiresAt > 帧 ts`，否则视为已过期（`approval_expired`）。

### 7.8 `action.approve`（c2s，封闭）

必填：`proposalId`、`decision: approve|deny`、`channel: button|voice|hotkey`。可选：`evidence{heardText?,confidence?,at?,source?}`。

约束：

- `channel === "voice"` 时必须带非空 `evidence.heardText`，否则 `malformed_frame`；这是「语音确认必须留证据」的硬约束。
- 只允许 `x-` 扩展字段；其它未知字段 → `unknown_field`。
- 票据一次性：同一 `proposalId` 只能结算一次；重复/已结算 → `approval_consumed`。
- 没拿到显式 `approve` 不得执行；`deny`、超时、未知票据一律不执行。

### 7.9 `action.cancel`（c2s，封闭）

必填：`reason: user|hotkey|timeout|superseded`。可选：`targetIds: proposalId[]`（缺省撤销当前待执行动作）。
结果：对应动作以 `action.result{status:"aborted"}` 结算；没有可撤销目标时回 `proposal_not_found`。

### 7.10 `session.stop`（c2s，封闭）

必填：`reason: user|hotkey|timeout`。宿主必须：

1. 停止 ASR/规划定时器，不再产生 `asr.*`、`plan.proposal`；
2. 未决批准按拒绝结算（计入 `stopped.deniedApprovals`）；
3. 未执行动作标记 aborted/canceled（计入 `stopped.canceledActions`）；
4. 回 `stopped{reason, at}`。

叫停后连接保持；再发 `action.*` 回 `session_stopped`；重新 `hello` 可开始新会话。

宿主侧语音叫停（ASR final 与叫停短语严格全等）等价于本帧语义：`stopped.reason` 仍取封闭枚举
`user|hotkey|timeout|system`，语音来源用扩展字段 `x-m1-reason:"voice_stop"` 标注，不新增枚举值。

### 7.11 `action.result`（s2c）

必填：`proposalId`、`status: succeeded|failed|refused|expired|aborted`、`startedAt`、`endedAt`、`auditId`。
可选：`turnId`、`observed{before?,after?,nodeId?}`、`error{code,messageKey,detail?}`。

约束：`endedAt ≥ startedAt`；`failed` 必须带 `error`；`succeeded` 不得带 `error`。

### 7.12 `error`（双向）

必填：`code`、`messageKey`、`retryable`。可选：`params`（标量值）、`detail`、`relatedId`。
`relatedId` 指向触发本错误的帧 `id`，便于客户端对账。

### 7.13 `stopped`（s2c）

必填：`reason: user|hotkey|timeout|system`、`at`。可选：`turnId`、`canceledActions`、`deniedApprovals`。
收到后客户端应清空本地待批准 UI 与倒计时。

## 8. 会话状态机

```
connect
  └─(hello)─▶ handshake ─(welcome)─▶ idle
                                      ├─(asr.partial)─▶ listening
                                      ├─(asr.final)──▶ planning
                                      ├─(plan.proposal)─▶ awaiting
                                      ├─(action.awaiting_approval)─▶ awaiting
                                      ├─(action.approve{approve})─▶ executing
                                      ├─(action.result)─▶ done
                                      ├─(session.stop)─▶ stopped
                                      └─(error)─▶ error（可恢复则留在原状态）
```

- `welcome` 之前只允许 `hello`。
- `awaiting` 是唯一可以批准的状态；其它状态收到 `action.approve` 一律 `proposal_not_found` / `proposal_mismatch`。
- `stopped` 是会话内终态；新会话必须重新 `hello`。

## 9. 幂等、顺序与重复

1. `id` 是幂等键。接收方在 `limits.idempotencyWindowMs`（缺省 5 分钟，实现可保留更久）内遇到重复 `id` 必须**直接丢弃，不产生第二次副作用、不回错误**。
2. `seq` 必须严格递增；`seq ≤ 上一次` 时回 `error{seq_regression}` 并丢弃该帧，连接保持。允许跳号（丢帧检测属于遥测，不阻断）。
3. 重复 `hello`（新 `id`）回 `malformed_frame`；重复 `session.stop`（新 `id`）是幂等的，`stopped` 仍只结算一次。
4. 同一 `proposalId` 的批准票据一次性；重复批准回 `approval_consumed`。
5. 客户端同样要对宿主帧去重：收到的重复 `id` 不得二次渲染/二次执行。

## 10. 限额与背压

- 控制帧上限 `limits.maxFrameBytes`；超过即 `frame_too_large` + `1009`。
- 速率：`limits.rate.framesPerSec` + `burst` 令牌桶；超限丢帧并回 `rate_limited`（可重试）。
- 背压（二进制音频 200ms 窗口、`stream.overflow`）属于 reserved 能力，本切面不实现。
- 客户端心跳间隔取 `limits.heartbeatMs`（参考实现按 0.8 倍发送 `ping`）。

## 11. 安全约束

1. **零副作用闸门**：`action.approve` 是唯一能放行动作的帧；`approve` 必须同时满足 proposalId 匹配、未过期、未消费、通道证据齐备。
2. **一次性票据**：批准与 `proposalId` 强绑定，换提议必须重新批准。
3. **语音证据**：`channel:"voice"` 必须带 `heardText` 与可选 `confidence`，供审计复盘。
4. **叫停优先**：`session.stop` 一旦到达，未决批准立即作废，不得「先执行再叫停」。
5. **封闭安全帧**：批准/撤销/叫停不接受未知字段。
6. `welcome.auth.token` 只通过握手下发，不得出现在日志与 URL 中；本切面参考宿主只签发不校验，token 校验属于宿主实现。

## 12. 版本演进与 conformance 门禁

- 加法变更：新增可选字段、新增帧、新增能力组、新增错误码。旧实现必须能忽略/降级。
- 破坏性变更：修改既有字段语义、删除帧、改变错误码含义 → 升 `skl/3`，`skl/2` 至少保留一个大版本。
- **新增帧必须同时登记**：`schema/<type>.json`、`schema/registry.json`、`types/skl2.d.ts`、`fixtures/cases.json` 的 valid 与 invalid 用例；否则 `conformance/run.mjs` 的 `registry.core-frames` 与 fixtures 检查失败。
- conformance 层级：schema（合法/非法/边界 + Ajv 交叉）→ 线路（握手/版本/未知帧/超大帧/重复/seq/能力）→ 接入（HUD 真实浏览器往返）。

参考实现与文档不一致时，以 `schema/registry.json` + `conformance/run.mjs` 的判定为准，并同步修文档。
