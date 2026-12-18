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
  - 上一轮补丁：`de65ed3d860f9578d5e2cb9fe7736d40a036258241cee4c55872e4cd0fdd56a1`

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

- `node/tests/mcp-remaining-recheck.test.mjs`：13 个顶层用例，覆盖 schema 已覆盖项、取消通知、协议头、SSE 去重、WS 通道、旧 HTTP+SSE、stdio 阻塞/批次/EOF/close 竞态/旧 RPC/上游超时/sidecar 超时。
- `m1/vendor/node-bridge/tests/mcp-remaining-recheck.test.mjs` 与 app 镜像：8 个适用用例（不含主 Node 专属 `/mcp`、平台 sidecar 用例）。
- `mind2code/packages/mcp-server/tests/security.test.ts`：新增 1 个用例，并在其中断言两个工具的未知字段拒绝。

### 3.2 基线反证

把最终主 Node 测试复制到未修补的 `8301be16` 后运行：

- **1/13 通过**：通过的是 `MCP-R1a` schema 已覆盖项；
- **12/13 失败**：对应取消通知、协议头、SSE 重复、WS 抢占、旧 SSE、stdio 阻塞/批次/EOF/close 竞态/旧 RPC/两类超时。

这证明测试不是只验证修复后 happy path。完整 TAP 见 `logs/regression-on-baseline.log`。

### 3.3 干净补丁应用

在全新 `8301be16` worktree：

```bash
git apply --check mcp-remaining-8301be16.patch
git apply mcp-remaining-8301be16.patch
node --test node/tests/mcp-remaining-recheck.test.mjs
cd m1 && node scripts/run-tests.mjs vendor/node-bridge/tests
```

结果：主 Node **13/13**，M1 **52/52**。补丁没有依赖本任务临时的 `node_modules`、`dist` 或绝对路径。

## 4. 最终测试计数

| 门禁 | 基线 | 最终 | 结果 |
| --- | ---: | ---: | --- |
| Node 22 `node --test`（`node/`） | 166 | **179** | 179 pass / 0 fail |
| Node 20.20.2 `node --test`（`node/`） | 未单独跑基线 | **179** | 179 pass / 0 fail |
| M1 主测试 `m1/scripts/run-tests.mjs tests` | 180 | **180** | 180 pass / 0 fail |
| M1 vendor 桥接测试 | 44 | **52** | 52 pass / 0 fail |
| `app npm run test:m1`（app 运行时的 M1 主目录） | 180 | **180** | 180 pass / 0 fail |
| app `.runtime/m1` 的 vendor 桥接测试 | 未单独记录 | **52** | 52 pass / 0 fail |
| `@mind2code/mcp-server` Vitest | 25 | **26** | 26 pass / 0 fail |
| mcp-server TypeScript `tsc -p` | — | 通过 | exit 0 |
| MCP/stdio/安全定向集合 | — | **35** | 35 pass / 0 fail |
| 干净应用后主 Node 新增回归 | — | **13** | 13 pass / 0 fail |
| 干净应用后 M1 vendor | — | **52** | 52 pass / 0 fail |

口径说明：M1 主测试与 `vendor/node-bridge/tests` 是两个目录，**180 与 52 不应相加**；app 的 `test:m1` 默认执行前者，本报告另行执行了后者。SDK 测试使用共享仓库已有 pnpm 依赖和临时链接完成，未改锁文件；临时 `voice-input/dist` 链接已移除，未纳入补丁。

## 5. 交付物与校验

- `mcp-remaining-8301be16.patch`：16 个文件，可在 `8301be16` 根目录 `git apply`。
- 补丁 SHA-256：`27026ab5b4f24d2390623a3471626bc0e1e242e1c6224f0c151334dcb8c4c034`。
- `MANIFEST.json`：基线、tree、归档 SHA-256、16 个源文件的字节数与 SHA-256、测试计数。
- `SHA256SUMS`：补丁、清单、报告、日志与探针 JSON 的哈希。
- `logs/`：最终全量、基线反证、干净应用、TypeScript 与官方客户端日志。
- `probes/`：关键前后 JSON 证据；正式最小复现固化在上述测试文件中。

应用示例：

```bash
cd /path/to/repository-at-8301be16
git apply --check /path/to/mcp-remaining-8301be16.patch
git apply /path/to/mcp-remaining-8301be16.patch
```

## 6. 明确未测项 / 残余风险（UNVERIFIED）

1. **原始 findings 编号映射**：原始五类标题与脚本缺失，无法声称逐条对应原编号。
2. **真实 MCP 宿主 UI**：未在 TRAE、Claude Code、Cursor 等宿主中做交互验收；已测官方 SDK 客户端和 stdio/HTTP 协议。
3. **强制请求取消**：`notifications/cancelled` 仅按规范允许的方式忽略；未实现 requestId 级 AbortController、资源回收、服务端停止或迟到响应抑制。正在执行的真实动作仍可能完成，副作用不回滚。
4. **旧 HTTP+SSE 高级能力**：未实现/未验证 `Last-Event-ID` 断线重放、长连接恢复、服务端 session 过期协商；只验证新连接的 endpoint、初始化、tools/list、POST 202 和未知会话 404。
5. **真实 Python sidecar 超时**：`PLATFORM_TIMEOUT` 通过可控假 child 验证错误分类；未让真实 Python 平台命令挂起，也未验证真实注入在超时后的执行状态。执行后 `execution_state_unknown` 语义未在本轮重新做故障注入。
6. **高负载与多实例**：未做大量并发请求、慢读者、SSE 广播风暴、队列上限长稳、多进程共享审计或跨实例竞争；`SESSION_BUSY` 的结论仅来自一次两请求并发。
7. **平台与网络**：Windows、macOS、Android/iOS 未运行；TLS、HTTPS/WSS、反向代理、真实鉴权网关未覆盖。Node 20 Linux 已实测，不再列为未测。
8. **通用出站 MCP 客户端**：仓库没有生产实现可测；若原始审计指的是某个外部客户端或宿主内置客户端，该对象在当前仓库之外，需提供名称/版本后另测。
9. **全量 monorepo 门禁**：本轮只跑受影响的 Node/M1/app-vendor/mcp-server 测试与类型构建，未跑完整 mind2code 11 包、桌面 Electron、Android 或 Playwright UI 套件；这些模块未被本次补丁直接修改。
