# WordSpirit Desktop 0.2.1 增量独立复核（port blocker 重建包）

日期：2026-12-18  
适用产物：**SHA-256 `a38faf523d7f4a0b183568889fad13253a1e8e87e3a82c1e4eda2f803b6700d9`**  
上一版 `cd5e4f26…aae48` 的验收结论不沿用到本包。本次未改包、未重打包。

## 1. 签发结论

**PASS。阻断项：无。**

新哈希、`SHA256SUMS`、`BUILD-INFO.txt`、`ARTIFACT` / `ARTIFACT.txt` 全部一致；无运行时注入的正式连续序列中：

- Xvfb 解包 smoke：**连续 5/5 轮，每轮 24/24、托盘 6/6**。
- AppImage 本体 smoke：**连续 5/5 轮，每轮 24/24、托盘 6/6**。
- 每轮 blocker 关闭 **0–1 ms**，`closeEvent=true`、`listening=false`、`closeError=null`、`timedOut=false`。
- 每轮 Electron/launcher 退出码 0、外部 `timedOut=false`、观察到的 M1 PID 全部消失。
- 新名/旧名入口、MCP 身份与 11 个唯一工具、一次 run 持久化恢复均通过。
- 新补丁在 `fcf538f5` 干净副本 `git apply --check` 通过；桌面 unit **28/28**。

本轮未重跑 22/22 全矩阵；由于产物变化，以上结果构成对**当前新包**的重新签发，而不是沿用旧包签发。

机器可读结论：`verdict-r2.json`；逐轮汇总：`r2-port-blocker/evidence/acceptance-summary-r2.json`。

## 2. 新产物身份：PASS

| 文件 | 实测 |
|---|---|
| AppImage 大小 | **117,236,840 B** |
| AppImage SHA-256 | `a38faf523d7f4a0b183568889fad13253a1e8e87e3a82c1e4eda2f803b6700d9` |
| BUILD-INFO SHA-256 | `93e0358df761f1b71f0586042d855e75cbb150d1817dc67f332808934a809cdf` |
| ARTIFACT.txt / ARTIFACT SHA-256 | `83ebc0feb821b5769b8b7725b4e91ebe0ca54b971ccbc93c5b7ffa6cd2e2a3c3` |
| source-changes.patch | **711,531 B**；`c6b85b73dcbdb7b5b8209335b92f5e81dd5df8117522d2e5032695ac368426d4` |

- `sha256sum -c SHA256SUMS`：测试前、测试后均为 **4/4 OK**，退出码 0。
- `ARTIFACT` 与 `ARTIFACT.txt` 字节相同。
- `BUILD-INFO.txt` 的文件名、0.2.1、117,236,840 B 和 AppImage 哈希一致。
- `ARTIFACT.txt` 的文件名、哈希、字节数一致。

证据：

- `r2-port-blocker/logs/01-new-artifact-hashes.log`
- `r2-port-blocker/evidence/artifact-check.json`
- `r2-port-blocker/logs/18-final-hash-recheck.log`

## 3. 修复进入实际产物：PASS

从新 AppImage 抽取 `app.asar`，确认：

- `test/port-blocker.mjs` 存在，大小 2,550 B；
- `test/smoke-controller.mjs` 导入并调用 `createPortBlocker` / `closePortBlocker`；
- 新检查项为 `port collision blocker releases its listener and probe sockets`，总检查数由 23 增至 **24**；
- helper 跟踪并销毁探测连接、调用 `closeAllConnections()`，并有 1 秒强制返回兜底；
- asar 中 smoke controller 与 helper 的 SHA-256 与新补丁后的 QA 源码一致；
- `src/m1-supervisor.mjs`、`src/mcp-probe.mjs`、`src/main.mjs` 与上一版一致；
- 新包 `resources/vendor/m1` 仍为 **170 个文件**，与上一版独立核对过的随包 M1 **逐文件哈希完全一致**。因此本次变化范围限于桌面 smoke/打包内容，未见 M1 运行内容变化。

证据：

- `r2-port-blocker/logs/07-asar-blocker-fix-source.log`
- `r2-port-blocker/evidence/asar-and-m1-scope.json`

## 4. 连续 10 轮 smoke：PASS

每轮使用独立输出目录和全新用户数据、随机 M1/Web 端口。正式序列没有 Inspector、`NODE_OPTIONS`、运行时 blocker 注入或失败自动重试。

| 类型 | 轮次 | checks | 托盘 | blocker durationMs | Electron exit | timedOut | 存活观察 M1 PID |
|---|---:|---:|---:|---:|---:|---|---:|
| Xvfb 解包 | 01 | 24/24 | 6/6 | 0 | 0 | false | 0 |
| Xvfb 解包 | 02 | 24/24 | 6/6 | 0 | 0 | false | 0 |
| Xvfb 解包 | 03 | 24/24 | 6/6 | 0 | 0 | false | 0 |
| Xvfb 解包 | 04 | 24/24 | 6/6 | 0 | 0 | false | 0 |
| Xvfb 解包 | 05 | 24/24 | 6/6 | 1 | 0 | false | 0 |
| AppImage | 01 | 24/24 | 6/6 | 0 | 0 | false | 0 |
| AppImage | 02 | 24/24 | 6/6 | 0 | 0 | false | 0 |
| AppImage | 03 | 24/24 | 6/6 | 1 | 0 | false | 0 |
| AppImage | 04 | 24/24 | 6/6 | 1 | 0 | false | 0 |
| AppImage | 05 | 24/24 | 6/6 | 0 | 0 | false | 0 |

“托盘 6/6”按以下六项实际检查计数：托盘提示与菜单、停止、停止后菜单、启动/重启、显示 HUD、X11 桌面与托盘菜单截图。Xvfb 下仍直接调用 MenuItem 动作并弹出菜单，不宣称真实托盘图标驻留或指针点击。

### 关于 `trackedSockets` 瞬时值

解包组部分轮次在 server `close` 事件返回时记录 `trackedSockets=1`。这是 socket 的 `close` 事件尚未从 helper 集合移除的时序快照；同一轮 `listening=false`、`closeError=null`，retry 成功。额外最小诊断中，两个已建立探测连接被关闭后，同一端口可立即重新绑定。故它不是监听残留、进程残留或 close 超时，也不是本轮额外门禁。

证据：

- `r2-port-blocker/rounds/xvfb-unpacked/run-01..05/qa-round-verdict.json`
- `r2-port-blocker/rounds/appimage-body/run-01..05/qa-round-verdict.json`
- 各轮 `result.json`、`checks.json`、`exit-cleanup.json`、`smoke.log`
- `r2-port-blocker/logs/20-socket-close-diagnostic.json`

## 5. 入口、MCP 与持久化抽查：PASS

### 新名

直接使用新 AppImage 解包的 `resources/vendor/m1`：

- CLI/MCP：`wordspirit` / `wordspirit-mcp`；
- `/health`：0.2.1；
- `serverInfo`：`wordspirit-node-bridge` / `0.2.1`；
- `tools/list`：11 个、11 个唯一名称；
- `session.close.closed=true`；MCP 子进程退出码 0；停止后 M1 PID 消失、端口不可达。

### 旧名回退

在 QA 副本删除 `wordspirit.mjs`、`wordspirit-mcp.mjs`，确认新入口不存在且 bin 仅剩旧名后：

- 实际选择 `skydive` / `skydive-mcp`；
- `/health=0.2.1`；
- MCP 名称/版本、11 个唯一工具、会话关闭和退出清理同样通过。

### 持久化恢复

真实 supervisor 完成一次 WAV run 后停止并重启：

- 状态文件：`<userData>/runs/runs.json`，权限 0600；
- 两次启动使用不同审计目录，状态文件固定在其上一级；
- 原 runId 重启后 `status=done`、`recovered=true`、`result.exactlyOneFinal=true`；
- `/health` 持久化启用且未降级。

证据：

- `r2-port-blocker/rounds/entry-new/result.json`
- `r2-port-blocker/rounds/entry-legacy/result.json`
- `r2-port-blocker/rounds/run-restart/result.json`
- `r2-port-blocker/rounds/run-restart/user-data/runs/runs.json`
- `r2-port-blocker/logs/15-entry-*.log`、`16-run-restart.log`

## 6. 补丁与 unit：PASS

- 从 `fcf538f56ab4a13a14cb37f7e5b7b9b6e3aa4201` 归档建立干净 Git 基线；新 `source-changes.patch` 的 `git apply --check --verbose` 退出码 0，实际应用也成功。
- 桌面 unit：**28/28**，0 fail/cancelled/skipped/todo，退出码 0。
- 其中 blocker 专项 **2/2**：已有空闲探测连接时快速释放并允许同端口重绑；server close 永不发出事件时超时兜底返回。

证据：

- `r2-port-blocker/logs/05-patch-apply.log`、`05-patch-check.stderr`
- `r2-port-blocker/logs/21-desktop-unit.tap`
- `r2-port-blocker/logs/17-port-blocker-unit.tap`

## 7. QA 预检与偏差披露

以下均发生在正式产品计数前，已归档且不计入 5 轮；没有把失败轮次删除后冒充“产品连续 5 轮”：

1. 首版 QA 校验器额外要求 server close 时 `trackedSockets=0`。产品实际 24/24、1 ms；确认 socket close 事件异步后移除该额外断言。
2. AppImage 早期尝试因本机 FUSE 环境/启动变量问题未进入应用；随后一次 QA 包装器缺少执行权限导致 spawn `EACCES`。修正为可执行包装器并使用官方 `--appimage-extract-and-run` 后，正式 5 轮全部通过。
3. 正式序列没有产品断言失败后的自动重试。

相关记录：`r2-port-blocker/work/preflight-*`、`r2-port-blocker/logs/series/appimage-body-run-01-*`（正式序列日志以各轮目录为准）。

## 8. 未测边界

沿用：Windows/macOS；AppImage 直接 FUSE；Wayland 与真实托盘驻留/点击；系统安装、升级、卸载、回滚；自动更新；真实外部 MCP 宿主；完整 Electron 退出再启动的历史 run 查询、kill-9 遗留 running 恢复与跨启动审计连续性；真实 ASR/LLM/桌面动作。另未重跑本轮范围外的 22/22 全矩阵和 App Playwright。

## 9. 证据位置

全部新证据位于同一 QA 目录：

`/trae/shared/agv2_90b228b636408f3ec3487119dbfd7ece6289f3ba/skydive/desktop-0.2.1-qa/r2-port-blocker/`

工作区交付副本：

- `qa-desktop-0.2.1/REPORT-R2.md`
- `qa-desktop-0.2.1/verdict-r2.json`
- `qa-desktop-0.2.1/evidence/acceptance-summary-r2.json`
