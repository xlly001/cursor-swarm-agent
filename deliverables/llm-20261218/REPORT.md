# OpenAI 兼容 LLM 接入报告

- 日期：2026-12-18
- 项目：Skydive / 言灵 WordSpirit（App + Node M1）
- 基线：`integration-20261218-1`，peeled commit `fcf538f56ab4a13a14cb37f7e5b7b9b6e3aa4201`
- 工作分支：`feat/real-openai-llm`
- 交付补丁：`openai-compatible-llm.patch`
- 范围声明：未修改 `release-0.2.0/`，未移动基线标签，未创建提交，未改桌面安装包、Android、iOS、后端与 xlly-harness。

## 1. 实现内容

### 配置

新增 `m1/src/llm-config.mjs`，App 通过 `app/vendor/m1-src/src/llm-config.mjs` 使用同一实现。

- 优先级：CLI > 环境变量 > JSON 文件 > 默认值。
- 环境变量：
  - `OPENAI_BASE_URL` / `OPENAI_MODEL` / `OPENAI_API_KEY`
  - `WORDSPIRIT_LLM_*`（含 `BASE_URL/MODEL/API_KEY/TIMEOUT_MS/MAX_RETRIES/RETRY_BASE_MS/RETRY_MAX_MS/MAX_OUTPUT_TOKENS/TEMPERATURE/CONFIG`）
  - 旧 `SKYDIVE_LLM_*` 与通用 `LLM_*` 仅作回退。
- 配置文件：`--llm-config <path>`、`WORDSPIRIT_LLM_CONFIG`；支持顶层字段或 `{"llm": {...}}`。
- `real` 必须显式开启，且 `baseUrl/model/apiKey` 均必填；URL 协议、内嵌凭据、query/fragment 和数值范围均校验。
- 默认 `mock`，保持离线 demo 与既有测试行为；`real` 配置无效时 `listen/serve` 返回退出码 2，App 在监听前退出，不会静默回退 mock。
- App 将父进程最终解析值经环境变量传给 M1，并清理可能造成旧值回退的继承变量；API key 不进入 argv。

### OpenAI 兼容客户端

新增 `m1/vendor/node-bridge/src/llm-openai.mjs`：

- `POST {baseUrl}/chat/completions`，`Authorization: Bearer ...`。
- 支持 SSE `stream:true`（LF/CRLF、分片工具参数、`[DONE]`）与一次性 JSON 响应。
- 支持文本与工具调用；工具参数必须为有效 JSON 对象，空参数按 `{}` 处理。
- 超时覆盖响应头等待和响应体每次底层读取的空闲等待；事件处理、策略检查和用户确认时间不计入。
- 重试：408/409/425/429/500/502/503/504、连接失败、响应头超时；默认首次 + 2 次，指数退避并支持 `Retry-After`。
- 不重试：400/401/403/404/422、无效响应、开始输出后的断流/读取超时。开始输出后绝不自动重放，避免重复 delta 和工具调用。
- 稳定错误码：`LLM_CONFIG_INVALID`、`LLM_BAD_REQUEST`、`LLM_AUTH`、`LLM_RATE_LIMITED`、`LLM_UPSTREAM_ERROR`、`LLM_TIMEOUT`、`LLM_CONNECTION_FAILED`、`LLM_INVALID_RESPONSE`、`LLM_STREAM_INTERRUPTED`、`LLM_HTTP_ERROR`、`LLM_ABORTED`。
- 错误携带 `status/attempts/retryable`；扩展 JSON-RPC 数值码与 `error.data.reason`，run.result 和 `llm.error` 审计保留稳定原因。
- 日志、`/health`、run 结果、App 配置接口只暴露 `apiKeyConfigured`，不返回 key；上游错误文本做 Bearer/key 字段脱敏。HTTP 请求体不能覆盖 LLM 端点/模型/key。

### App / M1 / HUD

- `BridgeService → VoiceSession` 使用同一 LLM 实例；`listen`、`serve`、JSON-RPC 会话共享配置。
- real 工具调用在入队前经过既有 `getActionSpec`、本地策略和后端提案闸门；高危动作仍需确认，执行器仍为 mock。
- 保持 mock 原有“先 plan 再 run”时序，避免重复提案。
- App `/wordspirit-config.json` 与 M1 `/health` 返回一致的脱敏 LLM 状态；HUD 显示真实模型名与认证/限流/超时/配置/不可用错误。
- `demo` 明确不支持 real，要求使用 `listen/serve` 或显式 mock；独立 node-bridge 在未接入时对 real 明确报错，不伪装为真实模式。

## 2. 测试计数（最终实际执行）

环境：Linux x86_64，Node.js v22.23.4，npm 10.9.9。所有 Node 套件均为 0 failed / 0 skipped / 0 todo。

| 套件 | 最终结果 | 说明 |
|---|---:|---|
| 主 M1 `tests/*.test.mjs` | **242 / 242** | 基线 224 + LLM 配置/协议/服务端/CLI 进程 18；含既有持久化、安全、ASR、重启等 |
| App 内嵌 M1 `npm run test:m1` | **225 / 225** | App 基线测试集 207 + 同步的 18 项 LLM 测试；运行时应用既有 WS 补丁 |
| 主 M1 node-bridge | **44 / 44** | `vendor/node-bridge/tests` |
| App unit + 进程启动 `npm run test:unit` | **9 / 9** | 原 skl2-map 7 + App real 缺配置/配置下发 2 |
| App Playwright | **31 / 31** | hud 20 + live 6 + manual-fix 5；最终无并行负载执行 |
| 干净基线补丁验证 | **11 / 11** | 在 `fcf538f5` 临时 worktree 应用补丁后运行配置 + OpenAI 客户端测试 |

说明：历史报告曾记录 App 内嵌 M1 224/224，但该数字对应的集成副本与当前 `fcf538f5` 树中的实际测试文件集合不同。本报告以当前检出和实际执行计数为准，不沿用旧数字。

### 本地故障矩阵

| 场景 | 验证结果 |
|---|---|
| 200 SSE | 请求路径/model/Bearer/messages/tools 正确；文本、分片工具参数、model、attempts 正确 |
| 200 JSON | 一次性 `choices[0].message` 可解析；非法 JSON、空响应映射 `LLM_INVALID_RESPONSE` |
| 400 / 401 / 404 | 分别映射 `LLM_BAD_REQUEST` / `LLM_AUTH` / `LLM_BAD_REQUEST`，attempts=1，不重试，错误正文不含测试 key |
| 429 | `Retry-After: 0`，第 3 次成功，attempts=3，退避调用 2 次 |
| 500 | 重试耗尽后 `LLM_UPSTREAM_ERROR`，status=500，attempts=3 |
| 连接拒绝 | 重试后 `LLM_CONNECTION_FAILED`，attempts=2 |
| 响应头前断连 | 自动重试并在第 2 次成功 |
| 等待响应头超时 | `LLM_TIMEOUT`，按配置重试，attempts=2 |
| 200 输出中途断连 | `LLM_STREAM_INTERRUPTED`，requests=1，不重放 |
| 200 响应体空闲超时 | `LLM_TIMEOUT`，不重试，不重复 delta/tool_call |
| 用户确认慢于 LLM timeout | 模型流结束后等待 180ms（timeout=50ms）仍可批准并执行成功 |
| 配置缺失/损坏/非法 | 缺 baseURL/model/key、非法 URL/数值、文件不可读/JSON 损坏均明确拒绝 |
| 真实 CLI 子进程 | `skydive serve` 读环境变量启动，本地 `/listen` 实际请求 `/v1/chat/completions`，`/runs` 返回真实回复；缺配置退出 2 |
| App 进程 | 缺配置退出 2；real 配置经同一解析器到子 M1，页面与 `/m1/health` 一致且无 key |

## 3. 真实端点状态

**UNVERIFIED。** 当前环境没有可用的真实 OpenAI 或其他厂商凭据，未向真实外部端点发送请求，也未伪造成功结果。

已验证的是本地 OpenAI 兼容测试服务器上的协议与故障行为。不同厂商对 `max_tokens`/`temperature`、工具调用、SSE、错误体、限流与代理的具体兼容性仍需用真实凭据验收；模型回复质量、工具选择正确率、延迟、配额和费用均未评估。

## 4. 未测项 / 限制

1. 真实外部 LLM 端点、真实 API key、真实厂商模型与计费/配额：UNVERIFIED。
2. 真实麦克风、真实 ASR（Paraformer/Whisper）、真实语音识别准确率与噪声场景未测；本次仍使用脚本/mock ASR。
3. 真实系统动作执行器未接入；文件删除、应用启动、音量等仍只返回 mock 结果。
4. 桌面安装包、Electron 打包、Windows/macOS/Linux 原生路径、签名、自动更新、托盘与全局快捷键未在本轮重新构建或验证。桌面 supervisor 会继承环境变量，但桌面专属网关模型标识与安装包不在本次完整验收范围。
5. Android/iOS、后端 Python、xlly-harness、分布式 agents_lang/handoff 未测且未改动。
6. 未做高并发真实模型压测、长会话 token 截断策略、费用控制、prompt 注入专项、模型返回恶意参数的全面 fuzz；现有动作 schema、策略与确认仍是安全边界。
7. 未验证所有 OpenAI 兼容服务的差异，例如 reasoning 字段、responses API、非标准 SSE、代理自签证书、HTTP/2 与厂商特有错误码。
8. 未创建 Git commit、未推送、未移动标签；补丁以工作树 diff 形式交付。

## 5. 复现命令

```bash
cd m1
node scripts/run-tests.mjs tests
node scripts/run-tests.mjs vendor/node-bridge/tests

cd ../app
npm ci
npm run test:unit
npm run test:m1
npm run test:e2e
```

真实本地端点示例：

```bash
export OPENAI_BASE_URL='http://127.0.0.1:8080/v1'
export OPENAI_MODEL='your-model-id'
export OPENAI_API_KEY='...'   # 不要写入日志或提交
node bin/wordspirit.mjs serve --llm-mode real
# 或：cd ../app && npm start -- --llm-mode real
```

配置详情见 `m1/README.md` §3.1 与 `m1/config/llm.example.json`。
