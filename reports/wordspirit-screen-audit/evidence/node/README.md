# 言灵 WordSpirit Node 桥接

历史服务名 `skydive-node-bridge`、协议名 `skydive-bridge/1` 与认证头
`x-skydive-token` 均保持不变。环境变量优先 `WORDSPIRIT_*`，旧 `SKYDIVE_*`
仅作回退，新旧同时设置且不同时新名优先；M1 的 `wordspirit` / `skydive`
新旧 CLI 同样等价。旧 Python import `skydive_platform` 继续可用，新示例使用
`wordspirit_platform`。完整历史兼容标识清单见 [../m1/README.md](../m1/README.md)。

语音代理的本地桥接与 MCP 流式服务。一条链路覆盖：

```
PCM16 音频流 → mock ASR（partial + 唯一 final） → mock LLM 流式输出
      → 工具调用 → 串行动作队列 → 高风险人工确认 / 随时叫停 → 哈希链审计
```

另带一条**平台动作链路**（`screen.context` / `action.preview` / `action.confirm` /
`action.execute` / `action.abort`）：Node 通过 stdin/stdout 驱动 Python 平台层
（`../platform`），Linux X11 走真实 xdotool，无显示或 Wayland 时回退 mock 并显式标注。

零运行时依赖（只用 Node 标准库），mock ASR / mock LLM 全部内置，离线即可跑通与回归。

## 环境要求

- Node.js >= 20（`fetch`、`AbortController`、`node --test` 自动发现均为 Node 20 已有能力）
- 平台动作链路需要 Python >= 3.9（平台层核心零第三方依赖）；不装 Python 时其余功能不受影响
- 无需 `npm install`，无第三方依赖，无外部模型、无数据库

开发与测试实际在 Node v22.23.4 上完成；代码未使用 22 专属 API，但 20.x 实机尚未跑过（见文末「边界与未验证」）。

## 快速开始（全部命令一次给全）

```bash
cd /path/to/wordspirit/node

node --version                 # 需要 >= 20
npm test                       # 105 个用例（含安全加固、平台联调、WS RFC 6455 与会话审计链），约 16s
npm run test:browser           # Playwright/Chromium 原生 WebSocket 互操作（需 devDependency）
node scripts/demo.mjs          # 端到端演示（自动起服务、跑完 7 个环节后退出）
node scripts/e2e-platform.mjs  # 平台真端到端：真实 X11 + mock + 无显示/Wayland 回退

npm start                      # 启动服务，默认 127.0.0.1:4590
npm start -- --port 4590 --host 127.0.0.1 --audit-file ./var/audit.jsonl
npm start -- --platform-mode auto     # 平台后端：auto / real / mock（默认 auto）
node bin/serve.mjs --help      # 启动参数说明
WORDSPIRIT_TOKEN=local-dev-token npm start # 开启 Bearer / ?token= 鉴权；旧 SKYDIVE_TOKEN 可回退

node bin/mcp-stdio.mjs --url http://127.0.0.1:4590        # stdio MCP 桥（给宿主持久进程用）
node bin/mcp-stdio.mjs --url http://127.0.0.1:4590 --no-stream
```

启动后：

```bash
curl -s http://127.0.0.1:4590/health
curl -s -X POST http://127.0.0.1:4590/rpc \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"rpc.describe"}' | head -c 400
curl -s -X POST http://127.0.0.1:4590/mcp \
  -H 'content-type: application/json' -H 'accept: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"1"}}}'
```

## 端点

| 端点 | 方法 | 用途 |
| --- | --- | --- |
| `/rpc` | POST | JSON-RPC 2.0，单条或批量；MCP 方法同样可用 |
| `/mcp` | POST | MCP Streamable HTTP；`Accept: text/event-stream` 时以 SSE 流式返回，响应头带 `Mcp-Session-Id` |
| `/mcp` | GET | 服务端→客户端 SSE 通道（配合 `Mcp-Session-Id`） |
| `/events` | GET | 会话遥测 SSE：`?sessionId=…&from=…`；`?all=1` 订阅审计流 |
| `/audit` | GET | 审计查询：`since` / `limit` / `sessionId` / `types`，`verify=1` 附带哈希链校验 |
| `/audit/verify` | GET | 哈希链完整性校验；`?sessionId=` 先判会话存在（404），再判不可用/不完整/缺口（409） |
| `/health` | GET | 存活与概要（公开，便于探活） |
| `/metrics` | GET | 计数、队列、背压、审计头 |
| `/ws` | WS | JSON-RPC 双向 + 二进制 PCM16 音频上行；支持服务端→客户端请求（确认） |

完整报文格式、方法表、通知表、错误码、确认与叫停语义见 [docs/protocol.md](docs/protocol.md)。

## 目录结构

```
bin/serve.mjs          HTTP/WS 服务入口（--host --port --audit-file --token --confirm-timeout --audit-max-bytes --quiet）
bin/mcp-stdio.mjs      stdio MCP 桥：stdio JSON-RPC ↔ 本地 HTTP 桥，事件回流 stdout
src/server.mjs         传输层：HTTP 路由、SSE、WS 挂载、鉴权、心跳
src/ws.mjs             最小 RFC6455 服务端（文本/二进制/分片/ping-pong/close，零依赖）
src/service.mjs        会话管理 + JSON-RPC 方法表 + 队列事件审计
src/session.mjs        会话状态机：ASR → LLM → 工具 → 队列 → 确认/叫停
src/asr-mock.mjs       mock ASR：按音频时长推进脚本化 partial，产出唯一 final
src/llm-mock.mjs       mock LLM：确定性流式 token + 意图识别 + 工具调用
src/queue.mjs          串行动作队列、风险分级、确认闸门、取消语义
src/confirm.mjs        人工确认 Broker（超时/拒绝/叫停默认拒绝）
src/actions.mjs        动作规格与 mock 执行器（无真实副作用）
src/audit.mjs          哈希链审计（内存环形 + 可选 JSONL 落盘）
src/mcp.mjs            MCP 方法层（initialize / tools/list / tools/call / ping ...）
src/tools.mjs          15 个 MCP 工具（含四项注解）
src/platform.mjs       平台 sidecar 客户端（spawn Python、行协议、超时/重启）
src/platform-service.mjs 平台动作门面（票据、预览生命周期、审计）
src/tickets.mjs        一次性确认票据（摘要/预览/指纹绑定，30s）
src/flow.mjs           流式背压闸门
docs/protocol.md       协议文档
docs/test-results.md   测试结果与覆盖说明
scripts/demo.mjs       端到端演示
scripts/e2e-platform.mjs 平台真端到端联调（真实 X11 / mock / 回退）
tests/                 12 个测试文件 + WS/SSE 测试辅助；tests/browser 为浏览器互操作用例
```

## MCP 客户端接入

推荐用 stdio 桥（宿主只需一个命令）：

```json
{
  "mcpServers": {
    "wordspirit-voice-bridge": {
      "command": "node",
      "args": [
        "/path/to/wordspirit/node/bin/mcp-stdio.mjs",
        "--url",
        "http://127.0.0.1:4590"
      ],
      "env": { "WORDSPIRIT_TOKEN": "" }
    }
  }
}
```

也可以直接走 Streamable HTTP：`POST /mcp` 完成 `initialize` 后带上响应里的 `Mcp-Session-Id`，后续 `tools/list`、`tools/call` 复用它。

## 平台动作链路（与 `../platform` 联调）

Node 不直接调用 xdotool / UIA / AppleScript；它按需启动
`python3 -m wordspirit_platform.bridge`（旧 `python3 -m skydive_platform.bridge`
等价），用 stdin/stdout 行协议通信。
平台层负责真实采集、注入、策略闸门与执行后校验；Node 负责确认票据、预览生命周期与审计。

| JSON-RPC / MCP | 作用 | 副作用 |
| --- | --- | --- |
| `screen.context` / `screen_context` | 读应用、窗口、焦点、控件树、指纹；标 `mode`、`level`、`degraded` | 只读 |
| `action.preview` / `action_preview` | 返回风险、结论、指纹、动作摘要、确认要求 | 只读，15s 过期 |
| `action.confirm` / `action_confirm` | 人工同意后签发一次性票据（30s、一次消费） | 不执行动作 |
| `action.execute` / `action_execute` | 复核指纹后执行；高风险必须带票据 | 真实/ mock 动作 |
| `action.abort` / `action_abort` | 作废未执行预览与票据，旧预览执行返回 `ABORTED` | 协作式叫停，不回滚已完成命令 |
| `debug.state` | 仅显式 mock：零副作用证据（密码只给摘要） | 测试观测 |

平台模式（`--platform-mode` / `WORDSPIRIT_PLATFORM_MODE`，旧 `SKYDIVE_PLATFORM_MODE` 回退）：

| 模式 | 行为 |
| --- | --- |
| `auto`（默认） | Linux X11 且 `DISPLAY` + `xdotool` 可用 → 真实；Wayland / 无显示 → mock，`status.level=unsupported`、`reasons` 写明原因 |
| `real` | 强制真实后端；不可用时 `screen.context` 返回 `ok:false`（`BACKEND_MISSING`），不静默降级 |
| `mock` | 显式内存桌面；`status.mode=mock`，不产生真实副作用 |

高风险确认规则：`click` 需要普通确认（button/voice/hotkey 任一）；`submit` 与含回车的快捷键
需要强确认（只接受 button/voice）。密码框写入、黑名单应用、盲点点击、短文本提交、含换行文本
在预览阶段即 `deny`，执行请求返回 `refused` 且零副作用。

## 工具与风险

| 工具 | readOnly | destructive | idempotent | openWorld | 说明 |
| --- | --- | --- | --- | --- | --- |
| `bridge_status` | 是 | 否 | 是 | 否 | 服务/会话/指标快照 |
| `voice_listen` | 是 | 否 | 否 | 否 | 采集一句并返回唯一 final |
| `voice_speak` | 否 | 否 | 否 | 否 | 播报文本进队列 |
| `action_enqueue` | 否 | 是 | 否 | 是 | 提交动作，高风险先确认 |
| `action_status` | 是 | 否 | 是 | 否 | 查动作/队列 |
| `action_cancel` | 否 | 否 | 是 | 否 | 取消单条或全部 |
| `confirm_request` | 是 | 否 | 否 | 否 | 向用户要一次明确确认 |
| `session_abort` | 否 | 否 | 是 | 否 | 叫停整条链路 |
| `turn_run` | 否 | 是 | 否 | 否 | 跑完一整轮（联调用） |
| `screen_context` | 是 | 否 | 是 | 否 | 读屏幕上下文与指纹（含降级标注） |
| `action_preview` | 是 | 否 | 否 | 否 | 预览动作风险/指纹/确认要求 |
| `action_confirm` | 否 | 是 | 是 | 否 | 人工确认并领取一次性票据 |
| `action_execute` | 否 | 是 | 否 | 否 | 执行预览动作（高风险需票据） |
| `action_abort` | 否 | 否 | 是 | 否 | 叫停平台动作并作废预览/票据 |
| `audit_query` | 是 | 否 | 是 | 否 | 查哈希链审计 |

风险规则：`file.delete`、`device.lock` 为 high，进队列后先发确认；确认超时、拒绝、含混回答、会话叫停一律不执行。`speak`、`notify`、`device.set_volume` 为 low，`app.launch`、`http.request` 为 medium。

## mock 的边界（重要）

- **ASR 不接麦克风**：按收到的 PCM16 字节数折算时长，从脚本话术里切片产出 partial；`voice.listen.end` / 自动断句给出唯一 final。替换真实引擎时只要保持“multiple partial + exactly one final”的上行时序即可。
- **LLM 不接模型**：几条正则决定回复与工具调用（音量、打开应用、删除文件、停止、其它闲聊）。`llm.delta` 是真流式，可被叫停、可背压丢弃。
- **动作不产生真实副作用**：不删文件、不发网络请求、不改系统音量，全部返回 mock 结果。接真实执行器时只替换 `src/actions.mjs` 的 `run` 实现。
- **TTS 未实现**：`voice_speak` 只入队并返回时长估算。

## 安全与审计

- 默认只监听 `127.0.0.1`；设置 `WORDSPIRIT_TOKEN`（旧 `SKYDIVE_TOKEN` 回退）或 `--token` 后，`/health` 之外的端点需要 `Authorization: Bearer`、`x-skydive-token`（历史头名不变）或 `?token=`（WS 用 query）。
- 高风险动作必须人工确认，默认拒绝；叫停会立刻拒绝所有未决确认。
- 审计只追加，带 `seq` 与 `prevHash`/`hash`（SHA-256 哈希链），可用 `GET /audit/verify` 校验；`?sessionId=` 先判定会话是否存在（不存在 404），再与落盘可用性/链完整性/缺口一起判定（409），全部通过才 200。`--audit-file` 可落盘 JSONL。审计只记录摘要，不存音频与完整对话。

### 审计文件（0600 / 续链 / 锁 / 轮转）

- **权限**：审计文件、`<audit>.head` 锚点、`<audit>.lock` 一律 `0600`，每次打开都会收紧历史遗留的 `0644` 文件；`0600 & ~umask` 恒为 `0600`，因此不受 umask 影响。
- **跨运行续写**：同一文件被多次启动复用时，从链尾续 `seq`/`prevHash`，形成一条连续长链；崩溃留下的半行会被截断修复，完整 JSON 缺换行只补换行、不丢事件。
- **单写者锁**：`<audit>.lock` 首行是 PID，随后是 `boot=`（Linux `/proc/sys/kernel/random/boot_id`、macOS `kern.boottime`）与 `start=`（Linux `/proc/<pid>/stat` 启动时间）。PID 死了、换过开机、PID 被复用都判僵尸锁并自动接管；持有者真的活着时只报 `AUDIT_LOCKED`，绝不删除。
- **自助恢复**：`--audit-lock-status` 打印锁状态，`--audit-lock-break` 清理僵尸锁（活锁需再给 `--force`）。
- **断链处理（node 侧语义）**：尾部截断/哈希断裂/seq 不连续时进入**只读降级**继续提供只读服务并拒绝高危动作（`AUDIT_READ_ONLY`），不静默重开链，也**不拒绝启动**；这与 M1 的“拒绝启动”是刻意差异，理由见 `audit-convergence/REPORT.md` 决策 D11。
- **fail-closed**：审计写入失败立刻 `isDurable()=false`，需确认/高危动作直接被拒绝（`audit_unavailable`）；恢复后先补一条 `audit.gap`（含 `droppedEvents` 及兼容字段 `missingFrom`/`missingTo`）再继续。
- **落盘路径**：独立 Node 桥接默认只把审计保存在内存；需要 JSONL 时显式使用 `--audit-file` 或 `WORDSPIRIT_AUDIT_FILE`（旧 `SKYDIVE_AUDIT_FILE` 回退）。该显式路径及既有安装/部署路径不因 `~/.wordspirit` 迁移而改变。
- **轮转（默认关闭）**：默认 `maxBytes=0`，即不轮转。需要时用 `--audit-max-bytes <n>` 或 `WORDSPIRIT_AUDIT_MAX_BYTES`（旧 `SKYDIVE_AUDIT_MAX_BYTES` 回退）开启；活跃文件仍是原路径，满阈值切到 `<audit>.000001`、`.000002`…（段号单调、不重排），新段首条写 `audit.rotate`，链跨段连续、`verify` 跨段校验；到 80% 阈值先写一条 `audit.capacity.warning` 便于提前告警。
- **旧段永不自动删除**：归档与保留由部署方负责。**删除任何轮转段都会让 `verify` 报 `seq_gap`**（因为链从 genesis 起不再完整），请用归档而不是删除。
- **平台差异**：`0600` 只在 POSIX 生效；Windows 上 `chmod` 是空操作，后续用 ACL 实现，本轮不做。

## 边界与未验证

- 真实 ASR / TTS / 动作执行器未接入，均在 mock 层替换。
- 平台动作链路只在 **Linux X11 + xdotool + xev 沙箱窗口** 上实测；Windows UIA / macOS Accessibility 仅代码级，未在目标系统运行；Wayland 原生窗口注入不支持（按要求回退 mock）。
- 叫停是协作式的：会作废未执行预览与票据、阻止后续动作启动；已经发出的单条 xdotool 命令可能已完成，不做回滚。
- 未做 TLS、多机互联、鉴权之外的访问控制；跨机部署需自行加反向代理与证书。
- 未在 Node 20.x 实机跑过（仅 22.23.4），未做长稳压测与弱网真机验证；背压逻辑由单测与注入式水位用例覆盖。
- 参考了同项目 `packages/voice-input`、`packages/mcp-server` 的口径（工具名、确认词、`confirmed` 语义），但本目录是独立实现，不 import 其代码。
