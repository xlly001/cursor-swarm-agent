# WordSpirit 0.2.1 Windows x64 候选重建报告

## 结论

已基于 `integration-20261218-2` 的提交 `9e425ff2852313910353e78a294db27f2ad70f0d` 生成 **NSIS 安装程序**和 **portable** 两个 Windows x64 exe，版本均为 `0.2.1`，**均未签名（unsigned）**。

本候选只能标记为：**构建成功；Wine 运行时部分验证；Windows 真机 UNVERIFIED**。

- 最终包内 Windows M1 已实测 `/health` 返回 `0.2.1`，MCP `tools/list` 为 **19 个工具**。
- 最终包内 Windows CLI 在 real LLM 缺 API key 时退出码 `2`，返回 `LLM_CONFIG_INVALID`，明确“不会回退 mock”。
- 最终 Setup 与 portable 中提取的 `app.asar` 字节完全一致。
- NSIS 与 portable 外壳在 Wine 下均因 `ShellExecuteEx` 失败退出 `1`，**安装、卸载、portable 自解压没有通过**。
- 最终包的桌面 GUI 复验被 Wine 系统初始化阻塞；此前中间构建曾完成 HUD、外部 XTest 热键、退出清理验证，但**不能作为最终哈希包的 GUI 通过证据**。
- 未修改 `release-0.2.0`。没有创建 Git commit；改动保留在 `skydive-i2` 工作树和 `build/wordspirit-0.2.1-windows-i2` 分支。

## 交付物

| 文件 | 字节数 | SHA-256 |
|---|---:|---|
| `WordSpirit-Setup-0.2.1-win-x64.exe` | 95,403,799 | `9a63d4515bb138437c088c9b9e044893e0865d23fe88dfec0f47eae41f48dcad` |
| `WordSpirit-Portable-0.2.1-win-x64.exe` | 87,058,731 | `9f6835cf32ebac270c35cda5058dd3c44c76ba86c45095cb093199ffc029b5dc` |

构建：Electron `38.2.0`（内置 Node `22.19.0`）、electron-builder `26.18.0`、Linux x64 交叉打包。未配置代码签名证书，日志明确记录 `signing is skipped`。没有自动更新配置。

NSIS 为当前用户安装、非一键模式、允许更改安装目录；`deleteAppDataOnUninstall=false`。这些是配置保证，实际安装升级、回滚和卸载保留数据仍需 Windows 真机验收。

## 源码与集成修复

输入 bundle 的 SHA-256 已复核：

```text
c944098c0957059bdd1fa5bcfa1ef3dd770475773ebc3f7b499f724489e705ff
```

在指定提交之上，桌面工作树补齐了以下内容：

1. 从同集成树的 App M1 副本同步 real LLM、runner、serve/server、会话与错误处理修复。
2. 补齐 `screen_windows` 的工具定义、`screen.windows` RPC、平台转发和审计。
3. 将桌面 MCP `serverInfo` 固定为 `wordspirit-node-bridge` / `0.2.1`，`/health` 版本修正为 `0.2.1`。
4. 增加 Windows x64 NSIS/portable 打包目标和 WordSpirit 图标。
5. 桌面网关输出脱敏的 `llm` 状态，不再在 real 模式下固定报告 `mock-llm-1`。
6. M1 supervisor 在 spawn 前复用 `resolveLlmConfig` 校验；real 缺 key/非法配置直接进入 `llm_config_invalid`，避免依赖 Wine 对过早子进程退出事件的分发，也不启动 mock。
7. 增加 19 工具清单、MCP 实测、real LLM 缺 key 和网关脱敏测试。

完整未提交改动导出为 `SOURCE-CHANGES.patch`（含新增图标与 real LLM 文件），已校验可反向应用于当前工作树；它不是 Git commit，也不包含 `app/vendor/m1-src/var/` 测试临时数据。

构建过程中使用 electron-builder 的纯 Node `UninstallerReader` 完成中间卸载器提取，仅绕过 Wine 的 `ShellExecuteEx` 构建障碍；最终 NSIS 和 portable 均由 electron-builder 成功产出。没有用旧包重命名或手工拼接代替安装包。

## 实测结果

### 1. 自动化回归（Linux，不等同 Windows 验收）

- `desktop-shell`：**38/38 通过**，0 失败。
- App 内置 M1：**245/245 通过**，0 失败。
- 上游 `test-counts.json` 另记录 LLM 专项 18/18、Windows 动作专项 41/41、X11 真实 E2E 31/31、X11 MCP 动作 18/18；这些是 Linux/代码级结果，不是 Windows 真机结论。

证据：`evidence/desktop-unit-final.log`、`evidence/app-embedded-m1-245.log`。

### 2. 最终包 `/health`

方式：从最终 Setup 提取 `$PLUGINSDIR/app-64.7z`，使用包内 `WordSpirit.exe` 的 `ELECTRON_RUN_AS_NODE=1` 模式直接启动 `resources/vendor/m1/bin/wordspirit.mjs serve`。这是 **Windows Node 模式 M1 进程**，不是桌面 GUI 监督器。

结果：

```json
{
  "ok": true,
  "version": "0.2.1",
  "mock": { "asr": "mock-asr/wav", "llm": "mock-llm-1", "actuator": "mock" },
  "llm": { "mode": "mock", "provider": "mock", "apiKeyConfigured": false, "ready": true }
}
```

直接 M1 收到 SIGTERM 后退出，健康端口停止响应。证据：`evidence/wine/final-health.json`、`final-m1-direct.log`。

### 3. MCP `tools/list` 准确数量

最终包实测 **19 个工具**：

```text
bridge_status
voice_listen
voice_speak
action_enqueue
x11_click
x11_type_text
action_status
action_cancel
confirm_request
session_abort
session_close
turn_run
screen_context
screen_windows
action_preview
action_confirm
action_execute
action_abort
audit_query
```

`serverInfo`：`wordspirit-node-bridge` / `0.2.1`；协议版本 `2025-06-18`。证据：`evidence/wine/final-mcp-tools-list.json`。

`screen_windows` 出现在列表中只证明工具注册成功。Windows 原生窗口枚举、返回字段和错误处理仍未在真机执行；当前其他平台的 mock 后端按设计返回 `UNSUPPORTED_ACTION`。

### 4. real LLM 缺 key

最终包 Windows Node 模式实测：

```text
EXIT_CODE=2
LLM_CONFIG_INVALID: 真实 LLM 配置无效，已拒绝启动，不会回退 mock。缺少 API key：设置 OPENAI_API_KEY 或 WORDSPIRIT_LLM_API_KEY
```

未监听健康端口，未回退 mock。随后用 Windows Node 模式导入最终 `app.asar` 中的 `M1Supervisor` 实测：缺 key 时 `1 ms` 内返回 `state=error`、`code=llm_config_invalid`、`pid=null`，没有创建子进程；正常 mock 启动后 `/health=0.2.1`，停止后 `state=stopped`，无残留 M1 进程。该结果仍不是 Electron GUI 验收。证据：`evidence/wine/final-real-llm-missing-key-cli.log`、`evidence/wine/final-supervisor-win.json`。

### 5. HUD、外部 XTest 热键与退出（仅中间构建）

在加入网关 LLM 元数据和 spawn 前校验之前的构建中，WineHQ 11 + Xvfb `:100` 曾观察到：

- HUD 实际渲染，显示“M1 已连接”。
- 外部 XTest `Ctrl+Alt+Space` 记录 `globalShortcut activated; toggle-listen delivered #1/#2/#3`。
- 窗口关闭后 `IsUnMapped`，热键后恢复 `IsViewable`。
- 应用菜单退出记录 `quit requested`、M1 `stopped`。
- 退出后无 WordSpirit/M1 进程，健康端口拒绝连接。

当时的 MCP 也是 19 工具。该构建与最终包的差别仅为后续桌面 LLM 状态/预检及相应测试，但**没有对最终 SHA-256 的 exe 重做 GUI 验证**，所以单独标为 `WINE-VERIFIED-NOT-FINAL-HASH`。

在后续尝试中，最终包以及系统 `notepad` 都无法在可接受时间内完成 Wine 前缀/系统服务初始化；全新 Xvfb `:101` 也一样。因此没有把“Wine 环境异常”推断为 Windows 应用缺陷，也没有声称最终 GUI 通过。

### 6. 安装与 portable 外壳

最终两个 exe 在 Wine 下分别执行：

```text
NSIS /S  -> exit 1, ShellExecuteEx 失败
portable -> exit 1, ShellExecuteEx 失败
```

因此不能报告“NSIS 安装成功”或“portable 启动成功”。已验证的是 Setup/portable 文件本身、可提取的 `app-64.7z`、最终 `app.asar` 一致性，以及包内 Windows Node 运行时。

## 未测项与真机要求

必须在真实 Windows 10/11 x64 上完成：

1. NSIS 安装、快捷方式、升级、回滚、卸载和 `%APPDATA%\WordSpirit` 用户数据保留。
2. portable 自解压、中文/空格路径、退出后临时目录行为。
3. 原生托盘、Windows 全局热键、真实麦克风、ASR 模型与设备切换。
4. real LLM 的真实网络请求、超时/重试和 Key 脱敏。
5. `screen_windows` 的真实 hwnd/pid/DPI/显示器/前台枚举。
6. Win32 点击、输入、提交、确认票据、目标漂移、遮挡/盲点和审计。
7. RSS、真实 X11 后端边界、多显示器/高 DPI/UAC 场景。
8. 代码签名、SmartScreen、自动更新（本候选未签名且无自动更新）。

详细步骤、MCP 配置和日志位置见 [WINDOWS-真机验证清单.md](WINDOWS-真机验证清单.md)。

## 校验

- `SHA256SUMS-WINDOWS.txt`：仅覆盖两个交付 exe，适合复制到 Windows 后核对。
- `SHA256SUMS-DELIVERY.txt`：覆盖 exe、报告、BUILD-INFO、验证摘要、清单及主要证据文件。
- `WINDOWS-BUILD-INFO.json` / `BUILD-INFO.txt`：机器可读和纯文本构建信息。
- `VERIFICATION-SUMMARY.json`：逐项 PASS / BLOCKED / UNVERIFIED 状态。

在 PowerShell 中可核对：

```powershell
Get-FileHash .\WordSpirit-Setup-0.2.1-win-x64.exe -Algorithm SHA256
Get-FileHash .\WordSpirit-Portable-0.2.1-win-x64.exe -Algorithm SHA256
```
