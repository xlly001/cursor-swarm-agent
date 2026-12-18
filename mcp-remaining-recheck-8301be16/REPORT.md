# MCP 剩余未验证类别复核报告

## 1. 基线、范围与结论

- 基线标签：`integration-20261217-17`（同一提交亦带 `integration-18`、`asr-frontend-term-0.2.1`）。
- 完整提交：`8301be16edbdf38d1b9cbb121d9450d06de4bc08`。
- 基线 tree：`abb9c0a2062ae11d2c29bb2cfd251fad516fee1f`。
- `git archive --format=tar 8301be16` 的 SHA-256：`4706a1a213bbde410a8c25c6532ddab350818b031c8e9216b3d05eda440996ae`。
- 独立 worktree/分支：`agent/security/mcp-remaining-recheck`，从上述提交建立；未修改 `integration`、`integration-18`、`release-0.2.0`、`asr-frontend-term-0.2.1` 或正在进行的 0.2.1 工作树。改动已暂存但未提交，交付为可直接应用的补丁。
- 实测环境：Linux x86_64，Node `v22.23.4`、`v20.20.2`，npm `10.9.9`；MCP SDK `1.32.2`、Zod `3.25.76`。
- 上一轮材料：`mcp-fix/REPORT.md`、`MANIFEST.json` 已读。其 SHA-256 分别为：
  - REPORT：`140b90e6b088308f5fc97caa57a5cd61bf9856203e1b398689970744937bc868`
  - MANIFEST：`2ab93679297d1a7481475fb8e971b60065ce5e2993a4cd34bd0fd5c0a2c28a31`
  - 最初七条修复补丁：`de65ed3d860f9578d5e2cb9fe7736d40a036258241cee4c55872e4cd0fdd56a1`
  - 本轮第一次五类复核补丁：`27026ab5b4f24d2390623a3471626bc0e1e242e1c6224f0c151334dcb8c4c034`（16 文件，已被最终补丁取代）
- **最终补丁：30 个文件，SHA-256 `76382d929a56944e6d08a9ca261bf1f729472ccc4b05faddc1a3a02864d1c01d`。**
- 最终实测：Node 22/20 各 **185/185**，M1 主测试与 app `test:m1` 各 **183/183**，M1 vendor **54/54**，mind2code **26/26** 且 TypeScript 构建通过；干净 `8301be16` 应用最终补丁后 Node 新增回归 **19/19**、M1 主测试 **183/183**、vendor **54/54**。详见 §4 与 §7。

### 原始五类的映射限制

上一轮报告 §7 只写“其余五类无法核实”，没有保留标题、findings 编号或验收条件；本次在可见共享区仍未找到原始 `findings.json`、`PATCH-SUGGESTIONS.md` 或复现脚本。因此：

- 无法把下面五类与原审计编号做**一一映射**；此映射本身仍为 **UNVERIFIED**。
- 按用户指定的五个重点建立复核矩阵：工具参数校验、stdin/stdout 边界、并发与取消、错误码与超时、旧版兼容路径。
- 审查覆盖主 `node/`、`m1/vendor/node-bridge/`、`app/vendor/m1-src/vendor/node-bridge/` 以及 `mind2code/packages/mcp-server/`。仓库内未发现生产用通用出站 MCP Client；官方 SDK `Client` 仅用于 smoke、测试和本次验证，因此没有虚构“出站客户端缺陷”。

**总结：五个审查面均有实测结论，没有整类停留在“无法复现”。发现并修复了多项真实缺陷；参数校验中的主 Node schema 子集、同会话 turn 互斥等属于现有代码已覆盖。强制请求取消、旧 SSE 断线恢复等没有实现，也不能据本次测试宣称已修复。**

## 2. 五类逐项结论

### 2.1 工具参数校验

结论：**主 Node 已覆盖所测 schema 边界；官方 SDK 入口存在真实未知字段剥离问题，已修复。**

主 Node 的 `validateJsonSchema` 对 object required/additionalProperties/properties、array items、enum、string/number/integer/boolean/object/array/null 做运行时校验。实测以下均在产生副作用前返回 `-32602`：

- `action_preview.point.x=1.5`：integer 拒绝；
- `point.extra=true`：嵌套 additionalProperties 拒绝；
- 缺少 `point.y`：required 拒绝；
- `audit_query.types=[...]` 含数字：数组元素类型拒绝；
- `action_enqueue.params=[]`、`requireConfirmation=1`、`voice_speak.text=null`：类型/空值拒绝；
- `bridge_status.sessionId` 非字符串：拒绝。

这些断言在未修补的 `8301be16` 上也通过，故不是本轮新修复，不能计入“基线失败”。

官方 SDK 入口实测发现：Zod raw shape 默认剥离未知键。`text_inject {text:"hello", unexpected:true}`、`voice_listen`、`confirm_ask` 均会进入业务逻辑；`screen_context {}` 同样接受未知字段。该问题真实但影响主要是拼写错误被静默忽略、参数边界不一致；未证明可绕过票据、目标分类或确认闸门。

修复：`registerTool` 统一把 raw shape 转为 `z.object(...).strict()`，已有 ZodObject 保持不变。新增真实 `Client.callTool` 回归，要求 `screen_context` 与 `text_inject` 的未知字段返回 `-32602` 风格错误，且 runner 调用数为 0。

### 2.2 stdin/stdout 协议边界

结论：**多项真实缺陷，已修复并回归。**

复现与修复：

1. **长请求队头阻塞**：`confirm_request` 挂起时，后续 `session_abort` 在原实现中等待同一 Promise 队列。基线探针 600ms 内未发出 abort，服务端仍为 `idle`、确认仍 pending；修复后约 5ms 返回，确认被取消，会话进入 `aborted`。
2. **批次响应格式**：合法 JSON-RPC 批次在原桥中被拆成多行响应。修复后一个批次输出一个 JSON 数组；空批次返回 `-32600`，非法 JSON 返回 `-32700`，非法单条请求返回 `-32600`，空行继续忽略。
3. **stdin EOF 不退出**：挂起确认后关闭 stdin，原实现等待队列，1 秒后仍未退出；修复后约 100ms 以 0 退出，不等待确认超时。
4. **快速 close 后的会话竞态**：排队请求若在 `session_close` 后才读取当前会话，可能落入新会话。现在消息入队时固定绑定；已显式绑定的请求不会重新 `ensureSession`。实测迟到请求返回 `-32001`，服务端会话数保持 0。
5. **上游无限等待**：本地假服务端只响应 initialize/session.create、挂起 `tools/call` 时，原桥无超时。现在默认 120s，可用 `--rpc-timeout-ms` 或 `WORDSPIRIT_RPC_TIMEOUT_MS` / `SKYDIVE_RPC_TIMEOUT_MS` 配置；超时返回 `-32005`，覆盖响应体读取阶段，不自动重试非幂等动作。

所有 stdout 回归均按行 `JSON.parse`，日志只走 stderr。官方 SDK stdio 客户端对 `mouthpiece-mcp` 的握手、tools/list 和 screen_context smoke 通过。

### 2.3 并发请求与取消

结论：**确认/控制消息阻塞、SSE 重复与 WS 通道抢占为真实缺陷；同会话 turn 互斥已覆盖；强制请求取消未实现。**

- **POST SSE 重复**：同一会话的 `session.aborted`、`session.state` 在原实现各收到 2 次。原因是请求同时订阅 `session.subscribe` 并覆盖 `transport.send`，最终响应也走同一发送函数。修复后每个通知序号只出现一次，最终响应一条。
- **普通 MCP HTTP 抢占 WS**：一次非流式 `/mcp` 调用后，`session.transport.kind` 从 `ws` 变为 `mcp`，随后 WS 收不到 `asr.final`。修复后普通 POST 不附着为会话通知通道，WS 保持绑定并收到事件。
- **GET SSE / 旧 SSE 重复**：长连接不再同时占据 `session.transport` 与订阅回调，消除同一通知经两条路径写出的问题。
- **同会话并发 turn**：两个并发 `turn_run` 实测一个成功，另一个返回 `-32002 SESSION_BUSY`；现有防护有效。该结论不外推到多会话、多进程或长时间高负载。
- **`notifications/cancelled`**：原实现返回 `-32601`。现在显式接收并忽略。MCP 规范允许忽略未知、已完成或无法取消的请求，但**本实现没有 requestId 级中止、资源回收或迟到响应抑制**，所以不能标记为“强制取消已修复”。客户端应自行忽略取消后的迟到响应。
- 没有做大规模并发、连接数上限、慢读者、背压风暴或多实例竞争测试，见 §6。

### 2.4 错误码与超时

结论：**两处真实不一致已修复；其他错误码语义保持。**

- Python sidecar 请求超时原分支创建 `PlatformUnavailableError`，因此返回 `PLATFORM_UNAVAILABLE`，与协议文档承诺的 `PLATFORM_TIMEOUT` 不符。新增 `PlatformTimeoutError`，保留 `PlatformUnavailableError` 的启动/退出语义。通过注入假 child、20ms 超时验证 `err.name=PlatformTimeoutError`、`err.code=PLATFORM_TIMEOUT`；未启动 Python 的不可用路径仍由既有测试覆盖。
- stdio 上游 `/rpc` 无超时的问题见 §2.2，新增 `-32005 RPC_TIMEOUT`。该错误只表示桥接等待超时，**不表示服务端动作已停止、已回滚或执行结果未知**；调用方仍应查询动作/审计状态。
- 文档补齐已有 `-32004 SESSION_ABORTED` 与新增 `-32005`，避免 `rpc.describe`/协议表与实现脱节。
- 未给所有 HTTP 路由、SSE 长连接和真实平台命令统一设定同一超时；这些路径预算不同，不能用本次 stdio 超时替代。

### 2.5 旧版兼容路径

结论：**版本号协商已覆盖；2024-11-05 HTTP+SSE 传输原本缺失，已补齐；直接 RPC 的会话绑定缺陷已修复。**

- `initialize` 支持 `2025-06-18`、`2025-03-26`、`2024-11-05`；未知 requested version 回落到默认版本，符合协商行为。旧版 `2024-11-05` initialize 实测返回同版本。
- 新版 HTTP 头 `MCP-Protocol-Version`：缺失时按 `2025-03-26` 兼容；显式不支持的版本原来继续处理，现返回 HTTP 400 和支持列表。
- **旧 HTTP+SSE 不是 `/mcp`**：`2024-11-05` 要求 `GET /sse` 获取 endpoint，再 `POST /messages`，响应经 SSE `message` 事件返回。基线只有 `/mcp`，仅返回旧版本号并不等于支持旧传输。现已实现：
  - `GET /sse`：发送文本 URI 形式的 `endpoint` data；
  - `POST /messages?sessionId=...`：校验会话、接收后返回 202，响应异步走 SSE；
  - 未知/断开会话返回 404；
  - 复用 Host/Origin、token、JSON body 上限和 JSON-RPC 分发。
  - 官方 SDK `SSEClientTransport` 1.32.2 实测握手与 `tools/list` 成功（16 个工具）；官方 `StreamableHTTPClientTransport` 也完成握手、tools/list 和 `bridge_status` 调用。
- 旧版 stdio 客户端直接调用 `voice.speak`、`session.get`、`queue.list` 等 RPC 时，原桥只给 `tools/call` 和 `confirm.respond` 补 sessionId，其他请求会在无绑定 `/rpc` 上新建会话。现在统一补齐会话作用域方法；`session.create` 的返回 ID 也会成为后续默认会话。实测 voice.speak、session.get、queue.list 共享一个会话。
- 既有 `SKYDIVE_*` / `WORDSPIRIT_*` 环境变量兼容与冲突告警由全量 Node 测试中的 compat 用例覆盖；未修改其优先级。

## 3. 回归测试与反证

### 3.1 新增测试

- `node/tests/mcp-remaining-recheck.test.mjs`：最终 **19 个顶层用例**。最初 13 个覆盖 schema 已覆盖项、取消通知、协议头、SSE 去重、WS 通道、旧 HTTP+SSE、stdio 阻塞/批次/EOF/close 竞态/旧 RPC/上游超时/sidecar 超时；追加 R9a–R9f 覆盖递归文本 JSON 脱敏、HTTP POST/GET 与 stdio 标准确认、跨会话应答拒绝、屏幕动作协议字段保留。
- `m1/vendor/node-bridge/tests/mcp-remaining-recheck.test.mjs` 与 app 镜像：**10 个适用用例**（不含主 Node 专属 `/mcp`、平台 sidecar 用例）。
- `m1/tests/confirm-binding.test.mjs` 与 app 镜像：原有 5 条加新增 3 条，共 **8 条**；新增覆盖真实 M1 `/rpc` 文本 JSON 脱敏、无 token 真实 `action_enqueue` 双内容一致脱敏、真实 stdio + token 标准请求应答。
- `mind2code/packages/mcp-server/tests/security.test.ts`：新增 1 个用例，并在其中断言两个工具的未知字段拒绝。

### 3.2 基线反证

> 以下“1/13、12/13”是**上一轮 13 条版本**的记录，对应日志在本轮环境清理后未找回，因此仅作为上一轮结论保留，不计入本轮最终交付日志。本轮重新直接复现了追加问题的基线，见 §7.1。

把上一轮主 Node 测试复制到未修补的 `8301be16` 后运行：

- **1/13 通过**：通过的是 `MCP-R1a` schema 已覆盖项；
- **12/13 失败**：对应取消通知、协议头、SSE 重复、WS 抢占、旧 SSE、stdio 阻塞/批次/EOF/close 竞态/旧 RPC/两类超时。

这证明上一轮测试不是只验证修复后 happy path；该轮完整 TAP 日志在本轮环境清理后未找回，因此这里只保留上述计数记录。本轮新增问题的基线复现日志已随交付保存。

### 3.3 干净补丁应用

在全新 `8301be16` worktree：

```bash
git apply --check mcp-remaining-8301be16.patch
git apply mcp-remaining-8301be16.patch
node --test node/tests/mcp-remaining-recheck.test.mjs
cd m1 && node scripts/run-tests.mjs vendor/node-bridge/tests
```

上一轮 13 条版本结果：主 Node **13/13**，M1 **52/52**。最终 30 文件版本的干净应用结果已更新为 **19/19、183/183、54/54**，见 §4。补丁没有依赖本任务临时的 `node_modules`、`dist` 或绝对路径。

## 4. 最终测试计数

| 门禁 | 上一轮计数 | 本轮最终 | 结果 |
| --- | ---: | ---: | --- |
| Node 22 `node --test`（`node/`） | 179 | **185** | 185 pass / 0 fail |
| Node 20.20.2 `node --test`（`node/`） | 179 | **185** | 185 pass / 0 fail |
| M1 主测试 `m1/scripts/run-tests.mjs tests` | 180 | **183** | 183 pass / 0 fail |
| M1 vendor 桥接测试 | 52 | **54** | 54 pass / 0 fail（其中新增回归文件 10 条） |
| `app npm run test:m1`（app 运行时的 M1 主目录） | 180 | **183** | 183 pass / 0 fail |
| `@mind2code/mcp-server` Vitest | 26 | **26** | 26 pass / 0 fail |
| mcp-server TypeScript `tsc` | 通过 | **通过** | exit 0 |
| 主 Node 新增回归文件 | 13 | **19** | 19 pass / 0 fail |
| 干净应用最终补丁后主 Node 新增回归 | — | **19** | 19 pass / 0 fail |
| 干净应用最终补丁后 M1 主测试 | — | **183** | 183 pass / 0 fail |
| 干净应用最终补丁后 M1 vendor | — | **54** | 54 pass / 0 fail |

口径说明：M1 主测试与 `vendor/node-bridge/tests` 是两个目录，**183 与 54 不应相加**；app 的 `test:m1` 默认执行前者。app 的 vendor 镜像与 m1 vendor 逐字节同步，但本轮没有单独再执行 app vendor 全量，故只把 m1 vendor 的 54 计入实测。SDK 测试使用共享仓库已有 pnpm 依赖和临时链接完成，未改锁文件；`node_modules`、`dist` 等临时链接/构建产物未纳入补丁。

上一轮“基线 Node 166、M1 180、vendor 44、Vitest 25”来自此前记录；本轮没有重新在干净基线跑这些全量门禁，因此不把它们冒充为本轮新测的基线计数。

## 5. 交付物与校验

- `mcp-remaining-8301be16.patch`：**30 个文件、202575 字节**，可在 `8301be16` 根目录 `git apply`；包含上一轮五类修复和本轮真实链路追加修复。
- 补丁 SHA-256：`76382d929a56944e6d08a9ca261bf1f729472ccc4b05faddc1a3a02864d1c01d`。
- `MANIFEST.json`：基线、tree、归档 SHA-256、30 个源文件的字节数与 SHA-256、测试计数。
- `SHA256SUMS`：补丁、清单、报告、日志与探针 JSON 的哈希。
- `logs/`：最终全量、基线反证、干净应用、TypeScript 与官方客户端日志。
- `probes/`：关键前后 JSON 证据；正式最小复现固化在上述测试文件中。

应用示例：

```bash
cd /path/to/repository-at-8301be16
git apply --check /path/to/mcp-remaining-8301be16.patch
git apply /path/to/mcp-remaining-8301be16.patch
```

## 6. 真实链路验收追加问题（本轮）

本节对应独立 Linux 验收报告 `wordspirit-linux-acceptance-20261218-final/REPORT.md` §4.2–4.3。该报告的原始环境是 **M1 + `m1/src/server.mjs` `/rpc` + stdio MCP 桥**，不是主 `node/src/server.mjs` 的 Streamable HTTP `/mcp`。本轮同时核查了两条服务路径，避免用一套实现的结果替代另一套。

### 6.1 `content[0].text` 内嵌 JSON 绕过脱敏

**判定：真实，已修复并补回归。**

基线 `8301be16` 的直接工具出口复现（`probes/baseline-redact-content.mjs`、`logs/baseline-redact-content.log`）：

- `content[0].text` 中的 `sk-live_…`、嵌套 `cfm_NESTED_BASELINE`、`hunter2` 均原样存在；
- 原因是 `textResult()` 先 `JSON.stringify(payload)`，而既有脱敏只遍历 HTTP 响应对象的字段，不解析 `text` 字符串内部的 JSON；
- M1 外层 `redactConfirmIds()` 也只处理对象键 `confirmId`，不处理文本内嵌 JSON，因此真实 `action_enqueue` 出现过：文本是真实 `cfm_…`，`structuredContent.action.confirmId` 却是 `cfm_redacted`。

修复分两层：

1. 主 Node / M1 / app 共享 `util.mjs`：新增 `redactDeep()` 与 `redactToolPayload()`，递归处理对象、数组、字符串中的 JSON 容器和多层转义字符串；敏感键支持 snake_case、kebab-case 归一化后的 camelCase（如 `accessToken`、`dbPassword`、`apiKey`），并保留 token、Bearer、JWT、私钥、`tkt_*`、`cfm_*`、URL userinfo、绝对路径等文本规则。
2. M1 与 app 的 `src/server.mjs`：`redactConfirmIds()` 同样递归解析 JSON 字符串；无 token 时把 HTTP/SSE 可见的 `confirmId`（包括 `content[0].text` 内嵌值）统一替换为 `cfm_redacted`。有 token 时按原信任语义保留原值。

**协议字段不是一律删除**：`action_confirm` 顶层 `ticketId`、屏幕上下文/预览顶层 `fingerprint`、动作或确认结果顶层 `confirmId` 是后续调用所需绑定值，按明确结果形状保留；任意嵌套元数据中的同名字段仍遮蔽。`security.redactValue()` 保留旧审计/队列路径的深度 8、每层 50 项、文本 4096 字符上限；MCP 工具出口使用单独的有界深度 12、200 项和内嵌 JSON 256 KiB 限制。

回归：

- 主 Node `MCP-R9a`：真实 `action_confirm` 工具出口、文本/结构化同源、多层转义、camelCase、嵌套敏感字段；
- 主 Node `MCP-R9f`：真实 mock 屏幕上下文 → 点击预览 → 确认领票 → 执行成功，证明 `fingerprint` 与 `ticketId` 未被误遮蔽；
- M1 `M1 真实 /rpc …`：注入的内嵌 JSON/密钥/密码在真实 HTTP 响应中不泄漏；
- M1 `M1 无 token 真实 action_enqueue …`：真实高风险动作的 `content[0].text` 与 `structuredContent` 都为 `cfm_redacted`；
- 既有 `confirm-binding`、`confirm-redaction`、`mcp-legacy-safety`、`security-014`、`m2-click` 全部通过。

### 6.2 标准 `confirm/request` 未观察到送达客户端

**判定：真实，主 Node HTTP 与真实 M1 stdio 各有独立根因；已修复并补回归。**

基线在干净 `8301be16` 上用真实 M1 + stdio 复现（`probes/m1-baseline-stdio-probe.mjs`、`logs/baseline-m1-stdio.log`）：

```json
{
  "receivedStandardRequest": false,
  "textHasRealConfirmId": true,
  "structuredConfirmId": "cfm_redacted",
  "pending": 1
}
```

根因与修复：

1. **主 Node Streamable HTTP 原来只发 `confirm.request` 通知**，没有可结算的服务端 JSON-RPC request。现在 `/mcp` GET、POST SSE 与旧 `/sse` 都有 request transport，生成 `mcp-srv-…` id；客户端 response 在普通 RPC 分发前结算。`confirm_request` 可在当前 POST SSE 内完成；`action_enqueue` 即返后的异步确认需要独立 GET `/mcp`（或旧 `/sse`），不能绑定已经结束的短 POST 流。
2. **真实 M1 `/rpc` 会话没有 run，因此不在 M1 的 runner 事件总线上**。`m1/src/server.mjs` 只在 `/listen` 的 `runSession.onEvent` 中调用 `broadcast()`；直接 `/rpc` 创建的会话虽写入 `session.history`，但 `/events` 收不到实时通知。现在为直接 `/rpc` 会话建立单独桥接，已有 `/listen` runner 的会话不重复桥接，关闭时解绑。
3. **stdio 桥的 `/events` 请求漏带 token**，且会话建立后事件流在后台连接，极端情况下首个工具调用早于订阅。现在事件请求携带同一 Bearer token，并在 `session.create` / MCP initialize 后只等待 SSE 响应头就绪，不等待长流结束。
4. **stdio 标准 response 转 `confirm.respond` 时补上已绑定 `sessionId`**，满足 M1 的会话归属校验；服务端仍校验确认票据属于该会话。
5. **跨会话 response 加固**：主 Node 的服务端 request 按 `request id + sessionId` 结算。此前本轮新增的原始探针证明 B 会话可凭 A 的 request id 批准并使动作成功（`logs/cross-session-response-before.log`）；现在返回 HTTP 403 / `-32009`，原确认仍 pending，A 随后可正常批准（`MCP-R9e`）。

### 6.3 验证边界：mock、SDK、原始协议与真实宿主

| 验证层 | 实际完成 | 不能外推的结论 |
| --- | --- | --- |
| 真实 M1 服务 + stdio 子进程 + JSON-RPC | 有 token 时收到带 id 的 `confirm/request`，response 批准后 mock 动作 `succeeded`；无 token 时请求也送达，但 `confirmId=cfm_redacted`，动作保持 `waiting_confirmation` | 不等于真实桌面动作、真实宿主 UI 或真实用户点击已验证 |
| 官方 MCP SDK 1.32.2，stdio + 真实 M1 | 显式注册 handler 后收到 `confirm/request`；有 token 时批准成功，无 token 时不执行。SDK handler 的 request 对象不向回调暴露 JSON-RPC `id`，线上 id 由原始 stdio 用例断言 | 不等于 TRAE / Claude Code / Cursor 已注册该自定义方法或会弹出确认框 |
| 官方 MCP SDK 1.32.2，主 Node HTTP | `confirm_request` 探针收到 `confirm/request`，返回 `confirmed:true` | `action_enqueue` 的 SDK 自动 GET 流与自动应答未验证；SDK 不会自动建立本实现所需的 GET 流 |
| 原始 HTTP GET/POST SSE 探针 | 独立 GET `/mcp` 收到带 id 请求，POST response 202，动作 `succeeded`；旧 `/sse` 握手与 tools/list 由上一轮测试覆盖 | 未覆盖断线重放、`Last-Event-ID`、真实反向代理和高负载 |
| 平台执行 | 使用仓库内置 mock 动作/平台服务；`file.delete` 等不会真的删除文件，屏幕链使用 mock X11 数据 | 不证明真实 X11 点击/输入、真实文件副作用或真实 ASR/LLM 已可用 |
| 真实宿主交互 | **未执行** TRAE、Claude Code、Cursor 等宿主的交互验收 | `confirm/request` 不是 MCP 预定义标准方法名；宿主必须注册自定义 handler 并把它呈现给用户，不能宣称“标准宿主确认 UI 已兼容” |

因此，“标准方法送达”在本报告中指 **JSON-RPC 2.0 服务端→客户端请求形态（有 `id`、`method`、`params`，客户端可返回 response）**，不是指 MCP 官方已经定义了名为 `confirm/request` 的内置方法。真实宿主是否显示确认、如何回传 result，仍是 **UNVERIFIED**。

## 7. 明确未测项 / 残余风险（UNVERIFIED）

1. **原始 findings 编号映射**：原始五类标题与脚本缺失，无法声称逐条对应原编号。
2. **真实 MCP 宿主 UI**：未在 TRAE、Claude Code、Cursor 等宿主中做交互验收；已测官方 SDK 客户端和 stdio/HTTP 协议。
3. **强制请求取消**：`notifications/cancelled` 仅按规范允许的方式忽略；未实现 requestId 级 AbortController、资源回收、服务端停止或迟到响应抑制。正在执行的真实动作仍可能完成，副作用不回滚。
4. **旧 HTTP+SSE 高级能力**：未实现/未验证 `Last-Event-ID` 断线重放、长连接恢复、服务端 session 过期协商；只验证新连接的 endpoint、初始化、tools/list、POST 202 和未知会话 404。
5. **真实 Python sidecar 超时**：`PLATFORM_TIMEOUT` 通过可控假 child 验证错误分类；未让真实 Python 平台命令挂起，也未验证真实注入在超时后的执行状态。执行后 `execution_state_unknown` 语义未在本轮重新做故障注入。
6. **高负载与多实例**：未做大量并发请求、慢读者、SSE 广播风暴、队列上限长稳、多进程共享审计或跨实例竞争；`SESSION_BUSY` 的结论仅来自一次两请求并发。
7. **平台与网络**：Windows、macOS、Android/iOS 未运行；TLS、HTTPS/WSS、反向代理、真实鉴权网关未覆盖。Node 20 Linux 已实测，不再列为未测。
8. **通用出站 MCP 客户端**：仓库没有生产实现可测；若原始审计指的是某个外部客户端或宿主内置客户端，该对象在当前仓库之外，需提供名称/版本后另测。
9. **全量 monorepo 门禁**：本轮只跑受影响的 Node/M1/app-vendor/mcp-server 测试与类型构建，未跑完整 mind2code 11 包、桌面 Electron、Android 或 Playwright UI 套件；这些模块未被本次补丁直接修改。
10. **真实宿主的确认 handler**：官方 SDK 探针是显式注册自定义 `confirm/request` handler 的 mock 客户端；未验证任何真实宿主的自动弹窗、用户选择、response 格式与超时行为。`action_enqueue` 在主 Node HTTP 上的 SDK 自动 GET/应答也未验证。
11. **无 token M1 的自动批准**：按既有安全策略，HTTP/SSE 中的 `confirmId` 为 `cfm_redacted`；本轮没有验证也没有宣称“无 token 时标准 response 可自动批准”。需要 token，或由绑定会话的 `/confirm`、WS/HUD 完成。
12. **补丁提交状态**：改动在独立分支工作区已暂存但未创建 commit；共享仓库 `integration` 仍为 `32bc3d3`，其工作区原有两处 `mind2code/apps/voice-bridge` 修改不是本任务产生，未触碰。
