# WordSpirit Desktop 0.2.1 候选独立验收报告

日期：2026-12-18  
验收对象：`/trae/shared/agv2_0ec865dcba09807984760bf35f190ed474a0e9a3/skydive/desktop-0.2.1/`  
QA 目录：`/trae/shared/agv2_90b228b636408f3ec3487119dbfd7ece6289f3ba/skydive/desktop-0.2.1-qa/`  
方式：独立哈希、真实子进程与 stdio 探针、逐文件 SHA-256、Git 干净副本、Xvfb supervisor 重启、Playwright 和 Electron smoke。未修改候选包，未重打包。

## 1. 判定

**候选产物及已测功能：PASS（限定 Linux x64 / Xvfb / mock 链路）。**

没有发现产物身份、入口回退、MCP 协议、随包 M1 同步、run 状态路径、补丁可应用性或所测业务功能的候选阻断项。

**附加门禁“原始 smoke 在当前 QA 环境无干预、稳定复跑”：FAIL / 不稳定。**

原始 `smoke-controller.mjs` 的临时端口占用 blocker 存在连接关闭竞态。无注入解包 smoke 多轮在同一位置等待至 180 秒超时；AppImage 早期轮次也出现过，但最终一次无注入 AppImage 本体 smoke 完整通过。该问题应作为测试器稳定性缺陷处理，不应表述为“所有 smoke 均无干预复跑通过”。

- 候选产品阻断项：**无**。
- 附加测试稳定性阻断项：**1 项**，详见第 8 节。
- 结论边界：不等同于 Windows/macOS、FUSE 直跑、Wayland、系统安装升级回滚、自动更新或真实外部 MCP 宿主验收。

机器可读结论：`verdict.json`；计数汇总：`evidence/acceptance-summary.json`。

## 2. 产物身份：PASS

实测 AppImage：

- 大小：**117,232,715 bytes**。
- SHA-256：`cd5e4f26a0a0839c5be73daef3a60af08ec0c0deb647f61bbd3a0a7bf26aae48`。
- `sha256sum -c SHA256SUMS`：AppImage、`BUILD-INFO.txt`、`ARTIFACT.txt`、`ARTIFACT` **4/4 OK**，退出码 0。
- `ARTIFACT` 与 `ARTIFACT.txt` 字节相同。
- `BUILD-INFO.txt` 的文件名、版本、字节数、SHA-256、集成提交与候选状态均和实物一致。
- `ARTIFACT.txt` 的文件名、SHA-256、字节数一致。
- 全部测试结束后再次执行 `sha256sum -c SHA256SUMS`，仍为 **4/4 OK**。
- `source-changes.patch` SHA-256：`d7ff52a73f2bae95b2b48d5c2183a62e20359b6ee3e6272cde558d717c9e2aad`。

证据：

- `logs/02-artifact-checksums.log`
- `work/artifact-metadata-check.json`
- `logs/34-final-candidate-recheck.log`

## 3. 新名两轮、旧名回退两轮与 MCP：PASS

为直接对应交付物，以下四轮使用从指定 AppImage 解包的 `resources/vendor/m1`，并经真实 `M1Supervisor` 启动：

| 轮次 | 实际 CLI / MCP | `/health` | MCP serverInfo | 工具 | 退出清理 |
|---|---|---|---|---:|---|
| 新名 01 | `wordspirit` / `wordspirit-mcp` | 0.2.1 | `wordspirit-node-bridge` / `0.2.1` | 11/11 唯一 | PASS |
| 新名 02 | 同上 | 0.2.1 | 同上 | 11/11 唯一 | PASS |
| 旧名 01 | `skydive` / `skydive-mcp` | 0.2.1 | 同上 | 11/11 唯一 | PASS |
| 旧名 02 | 同上 | 0.2.1 | 同上 | 11/11 唯一 | PASS |

旧名轮次在 QA 专用副本中先删除 `bin/wordspirit.mjs` 与 `bin/wordspirit-mcp.mjs`，确认二者不存在且 `bin/` 仅剩旧名入口，再验证实际回退；不是仅凭文件名推断。

每轮均完成真实 `initialize`、`tools/list`、`session.list`、`session.close`。11 个工具为：

`bridge_status`、`voice_listen`、`voice_speak`、`action_enqueue`、`action_status`、`action_cancel`、`confirm_request`、`session_abort`、`session_close`、`turn_run`、`audit_query`。

MCP 子进程退出码均为 0；supervisor 停止后 M1 PID 消失、健康端口不可达。另有基于 QA 候选源码树的同样四轮，也全部通过。

证据：

- `rounds/appimage-m1-new-01/result.json`
- `rounds/appimage-m1-new-02/result.json`
- `rounds/appimage-m1-legacy-01/result.json`
- `rounds/appimage-m1-legacy-02/result.json`
- 各目录 `mcp-transcript.json`、`supervisor.log`
- `logs/33-appimage-m1-*.log`
- 补充：`rounds/new-01`、`rounds/new-02`、`rounds/legacy-01`、`rounds/legacy-02`

## 4. 随包 M1：PASS

比较基准为 `fcf538f56ab4a13a14cb37f7e5b7b9b6e3aa4201` 的集成 `m1/`。已确认 `source-changes.patch` **不修改 `m1/`**，因此应用补丁后的 `m1/` 仍是该集成副本。比较排除 `var/`、`node_modules/`、`logs/`、`results/`、`__pycache__/`，逐文件计算 SHA-256。

### 4.1 App `app/vendor/m1-src`

- **232/232 文件字节一致**。
- 0 缺失、0 额外、0 内容差异。
- RunStore、恢复审计、R-12 会话/确认相关源码与测试、ASR 配置和运行源码均在完整集成/App 副本中。

### 4.2 桌面 `desktop-shell/vendor/m1`

- 共 **170** 个文件。
- **163** 个与集成 `m1/` 字节一致。
- **70** 个差异项全部复现并匹配候选 `M1-FILE-DIFFS.json` 的路径、状态和 SHA-256：
  - **59** 个未随包测试文件；
  - **4** 个未随包离线评测脚本；
  - **7** 个品牌/版本/路径/发布辅助差异。
- 6 个内容不同、63 个集成有而桌面无、1 个桌面额外文件。

逐项审阅 7 项专属差异：

1. `README.md`：移除当前 MCP 旧服务名作为不变标识的表述。
2. `src/server.mjs`：仅 `/health` 版本 `0.1.0 → 0.2.1`。
3. `vendor/node-bridge/src/mcp.mjs`：仅 `serverInfo` 名称/版本及说明。
4. `vendor/node-bridge/README.md`：当前 MCP 名称/版本说明。
5. `vendor/node-bridge/docs/protocol.md`：示例名称/版本说明；线协议不变。
6. `vendor/node-bridge/docs/test-results.md`：脱敏示例绝对路径。
7. `scripts/check-release-paths.mjs`：桌面既有额外发布路径检查辅助脚本。

未发现这 7 项夹带 RunStore、R-12 或 ASR 运行逻辑分叉。

### 4.3 AppImage 实际随包副本

- `resources/vendor/m1` 的 **170/170** 文件与桌面候选副本逐字节一致。
- `vendor/voice-streaming/dist/` 共 **80** 个文件。
- `src/run-store.mjs`、`src/run-recovery-audit.mjs`、`src/serve-command.mjs`、`src/args.mjs`、ASR 配置、Paraformer/glossary 源码及 dist、Python sidecar 均存在于所需运行副本。
- 另抽取 `app.asar`：主进程、supervisor、MCP probe、入口解析、smoke controller 等与 QA 候选源码逐字节一致；18 个 HUD 文件与 `resources/vendor/app/web` 一致。`package.json` 的名称、0.2.1 版本和入口一致，描述仅存在 electron-builder 的标点裁剪差异。

证据：

- `work/m1-comparison.json`
- `logs/09-m1-file-comparison.log`（首版检查器误把裁剪测试算作运行时必需，保留为自查记录）
- `logs/09b-m1-comparison-corrected.log`（修正后通过）
- `logs/28-desktop-specific-diffs.diff`
- `logs/29b-asar-source-comparison-corrected.json`
- `logs/32-patch-scope-and-integrated-m1.log`

## 5. `runs.json` 与 Xvfb 下 supervisor 重启：PASS

真实 `M1Supervisor` 使用独立 QA `userData`，完成一次 WAV → mock ASR/LLM/执行并等待 `done`，停止后再次启动：

- 状态文件实际位于 **`<userData>/runs/runs.json`**。
- 文件权限 **0600**，JSON 可解析。
- 两次启动使用不同的 `<userData>/runs/<startRunId>/` 审计目录；`runs.json` 固定在其上一级，不随启动目录隔离。
- 重启后按原 `runId` 查询：HTTP 200、`status=done`、`recovered=true`、`runId` 相同、`result.exactlyOneFinal=true`。
- `/health` 的 `persistence.enabled=true`、`durable=true`、`degraded=false`。
- 该用例在 **Xvfb `:131`** 下再次执行通过，runId 为 `run_U9XxhinkQdOn`。

范围说明：这是 **Xvfb 下真实 M1Supervisor 停止/启动**，不是完整 Electron 应用退出再启动，也不是 kill-9 后遗留 `running` 的 `interrupted` 恢复或跨启动审计链续接。

证据：

- `rounds/run-restart-xvfb/result.json`
- `rounds/run-restart-xvfb/user-data/runs/runs.json`
- `logs/37-run-restart-xvfb.log`
- `rounds/run-restart/result.json`
- `logs/13-run-restart.log`
- Electron `app.getPath('userData')` 到 supervisor `userDataDir` 的接线见候选 `desktop-shell/src/main.mjs` 第 11–13、292–306 行。

## 6. `source-changes.patch`：PASS

- 从 `fcf538f56ab4a13a14cb37f7e5b7b9b6e3aa4201` 执行 `git archive` 到空目录，形成无旧工作树改动的干净副本。
- 初始化仅用于 `git apply --check` 的本地 Git 基线并提交该原始树。
- `git apply --check --verbose source-changes.patch`：**退出码 0**。
- 随后实际 `git apply` 也成功，用于上述源码和测试核对。
- 补丁共 156 个 `diff --git` 文件段；顶层范围为 `app/`、`desktop-shell/`、`.gitignore`，未改 `m1/`。

证据：

- `logs/04-patch-apply-check.log`
- `logs/04-git-apply-check.stdout`
- `logs/04-git-apply-check.stderr`
- `logs/07-patched-source-versions-runstate.log`

## 7. 测试计数与证据等级

| 套件 | 独立实测 / 抽查结果 | 退出码 | 证据 |
|---|---|---:|---|
| 桌面 unit + skl2 map | **26/26**，0 fail/cancelled/skipped/todo | 0 | `logs/11-desktop-unit.tap` |
| App Playwright | **31 expected / 0 unexpected / 0 skipped / 0 flaky** | 0 | `logs/16-app-playwright.log`、`evidence/app-playwright-e2e.json` |
| AppImage 本体 smoke，无注入 | **23/23**；Electron 0、未超时、残留 M1 0、X11 快捷键 true、MCP 11 tools | 0 | `rounds/unmodified-appimage/result.json`、`exit-cleanup.json` |
| Xvfb 解包 smoke，QA 运行时修正补充 | **23/23**；同样退出与清理通过 | 0 | `rounds/instrumented/xvfb-unpacked/` |
| AppImage 本体 smoke，QA 运行时修正补充 | **23/23** | 0 | `rounds/instrumented/appimage-body/` |
| 构建方 Xvfb 最终证据抽查 | **23/23**；Electron 0、未超时、4 个观察 PID 均消失 | 0（构建方记录） | 原候选 `evidence/xvfb-smoke-final/` |
| 构建方 AppImage 最终证据抽查 | **23/23**；退出与清理通过 | 0（构建方记录） | 原候选 `evidence/appimage-smoke-final/` |
| 直接使用 AppImage M1 的入口/MCP | 新名 2 轮 + 旧名 2 轮全部通过 | 均 0 | `rounds/appimage-m1-*` |

Playwright 为 `hud` 20 + `live` 6 + `manual-fix` 5，单 worker。smoke 覆盖 HUD/品牌、安全 preload、生产 devtools、健康/MCP、X11 快捷键、WAV→审批→mock 执行、审计、剪贴板、崩溃重试、端口占用提示、托盘动作、停止/启动和退出清理。Xvfb 无真实托盘外壳，托盘 MenuItem 来自动作调用，不宣称真实托盘图标驻留或点击。

## 8. 测试器稳定性发现（附加门禁）

### 最小现象

1. smoke 在崩溃重试后正常停止 M1。
2. 创建临时 `net.Server` 占用 M1 端口，验证 `port_in_use`，HUD 显示端口错误。
3. 执行：

   ```js
   await new Promise((resolve) => blocker.close(resolve));
   ```

4. HUD 重连产生的 TCP/WebSocket 连接被 blocker 接受并保持 `ESTABLISHED`；Node `server.close()` 等待这些连接结束，回调不触发。
5. 控制台停在 `port error visible; continuing without extra capture`，没有后续 `retry after releasing port succeeds`、托盘断言或 `result.json`。
6. 外部启动器 180 秒后终止，因此该轮不能计为 23/23。

`ss` 曾直接观察到同一 M1 端口两侧的已建立连接。该现象在共享盘和本地 `/tmp` 用户数据下均出现，故不能仅归因于共享盘文件复制速度。

### QA 补充处理

仅在 QA Electron 主进程运行时包装测试 server：`close()` 开始时销毁该 server 自己接受的连接。未修改 AppImage、随包 M1、产品 `src/` 或磁盘上的 smoke controller。注入表达式、目标和返回值保存在：

- `logs/xvfb-unpacked-inspect-injection.json`
- `logs/appimage-body-inspect-injection.json`
- `work/qa-inspect-inject.mjs`

该处理只解除测试 blocker 的 close 等待；后续 23 项断言仍由原控制器执行。补充轮结果不得与“原始无干预复跑”混称。

原始失败和连接证据：

- `evidence/failures/unpacked-unmodified-race/electron-main.log`
- `evidence/failures/early-blocker-rounds/`
- `evidence/failures/20-smoke-stall-connections.log`
- `work/harness-errors/`（QA 驱动与早期失败记录）

建议后续仅修测试夹具：跟踪 blocker 接受的 socket，并在 `close` 前销毁，或使用带超时的 `closeAllConnections()`；同时给 smoke 控制器的等待和结果落盘增加失败收口。此建议不属于本次候选包改动。

## 9. 未测项 / 沿用边界

1. Windows、macOS 安装包、平台行为、签名、公证及系统集成。
2. AppImage 直接 FUSE 运行：环境无 `/dev/fuse`，且缺少 `libfuse.so.2`；只覆盖 `APPIMAGE_EXTRACT_AND_RUN=1` 和解包执行。
3. Wayland、GNOME/KDE 完整桌面、真实托盘驻留/点击、全局快捷键冲突。
4. 系统级桌面安装、覆盖升级、卸载、回滚；M1 临时前缀安装测试不等同于桌面系统安装。
5. 自动更新、更新源、差分升级、强制升级、更新回滚和包签名信任链。
6. 真实 Claude/Cursor 等外部 MCP 宿主；本验收只覆盖独立 stdio JSON-RPC 探针。
7. 完整 Electron 退出再启动的历史 run 查询、kill-9 后遗留 running 的宿主级恢复、跨启动审计连续性、多窗口/多实例/并发会话。
8. 真实麦克风、ASR/Paraformer/Whisper 质量、真实 LLM、真实桌面动作、屏幕采集；WAV 链路使用确定性 mock。
9. 磁盘写满、审计损坏、权限不足、休眠唤醒、长稳/内存泄漏、大量历史 run、多用户隔离和恶意本机进程。
10. Android/iOS 及无关全仓后端/platform/node 套件；未复跑主 M1 224 项等非本轮指定套件。

## 10. 候选完整性与清理

- 候选 AppImage、交付元数据和补丁均未修改、未重打包；最终 SHA256SUMS 4/4 OK。
- 测试结束后未发现本次 QA 的 Electron/M1 smoke 进程或 Xvfb `:121`–`:131` 残留 socket。
- 一次误在共享旧 `app/` 快照执行的 `npm ci` 仅产生 `node_modules`；该目录已完整移入 QA 工作树，共享 `app/node_modules` 已移除，未改其源码或 lockfile。
- 可重建的 patch 工作树、依赖和解包大目录已移至本机 `/tmp/wordspirit-qa-large-work-20261218/`；共享 QA 目录保留结果、日志、脚本、关键运行数据与截图。
