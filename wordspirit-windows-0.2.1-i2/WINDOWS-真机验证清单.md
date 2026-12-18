# WordSpirit 0.2.1 Windows x64 真机验证清单

适用候选：`integration-20261218-2`，基线提交 `9e425ff2852313910353e78a294db27f2ad70f0d`。

状态约定：

- `UNVERIFIED`：必须在真实 Windows 10/11 x64 上验收，Wine、Linux 单元测试和代码审查不能替代。
- `WINE-VERIFIED`：只在当前 Debian + WineHQ 11 环境验证过，不代表 Windows 真机通过。
- `BLOCKED`：当前环境无法执行，未取得成功证据。
- 本清单中的“通过”必须记录 Windows 版本、机器类型、操作人、日期、截图/日志和实际结果，不能仅勾选。

## 0. 构建与签名边界

- [ ] 核对两个 exe 的字节数和 SHA-256，与 `SHA256SUMS-WINDOWS.txt` 一致。
- [ ] 右键文件属性和数字签名：本候选 **unsigned / 未签名**，不得宣称已签名或绕过 SmartScreen 企业策略。
- [ ] 记录 Windows 版本（建议 Windows 11 23H2/24H2 与 Windows 10 22H2 各一台）、x64 架构、是否虚拟机、显示器缩放比例。
- [ ] 核对“关于”：言灵 WordSpirit、桌面版本 0.2.1、候选待独立验收、未签名补充构建。

## 1. NSIS 安装、升级、回滚与卸载

当前 Wine 状态：`BLOCKED`。NSIS `/S` 外壳在 WineHQ 11 下以 `ShellExecuteEx` 失败退出 1，未完成安装；以下均为 `UNVERIFIED`。

- [ ] 运行 `WordSpirit-Setup-0.2.1-win-x64.exe`，确认无签名警告被误报为“已验证发布者”。
- [ ] 选择当前用户安装，允许更改安装目录；确认默认不请求不必要的机器级权限。
- [ ] 首启后确认 `%LOCALAPPDATA%\Programs\WordSpirit\WordSpirit.exe`（若选择其他目录，以实际路径为准）和开始菜单/桌面快捷方式。
- [ ] 从 `release-0.2.0` 或上一版 0.2.1 候选升级：记录原版本、安装目录、配置和用户数据是否保留。
- [ ] 回滚：卸载新版后安装上一已知可用版本，确认旧版能读取/恢复必要数据；若数据格式不兼容，必须记录，不得声称可回滚。
- [ ] 在“应用和功能”执行卸载；确认安装目录和快捷方式移除。
- [ ] **卸载保留用户数据**：确认 `%APPDATA%\WordSpirit\` 下的 runs、审计、导出、配置和日志未被删除。
- [ ] 再次安装并确认这些数据仍可查询；手动删除数据目录才表示用户主动清除。
- [ ] 检查卸载器是否能生成/执行；安装失败时不得删除既有用户数据。

## 2. Portable

当前 Wine 状态：`BLOCKED`。portable 外壳在 WineHQ 11 下同样 `ShellExecuteEx` 失败退出 1；以下为 `UNVERIFIED`。

- [ ] 运行 `WordSpirit-Portable-0.2.1-win-x64.exe`，记录自解压位置、启动耗时和是否请求管理员权限。
- [ ] 确认 portable 能在含中文和空格的路径启动。
- [ ] 关闭后确认临时解压目录按 portable 设计清理；若保留，记录位置与占用。
- [ ] 确认 portable 与安装版共用或区分 `%APPDATA%\WordSpirit` 的实际行为，避免误删安装版数据。

## 3. 首启、HUD、托盘、端口与退出

Wine 已验证解包负载：HUD 可见、M1 连接、健康检查 0.2.1、外部 XTest 热键、菜单退出和进程清理。Windows 原生行为仍为 `UNVERIFIED`。

- [ ] 首启不出现白屏、崩溃或无法加载 `127.0.0.1` 本地 HUD。
- [ ] 关闭窗口只隐藏 HUD，不退出常驻；托盘图标在资源管理器中可见，单击、右键菜单和 tooltip 正常。
- [ ] 托盘“停止 M1 / 启动 M1 / 重试 M1 / 显示 HUD / 打开数据日志目录 / 退出”逐项验证。
- [ ] 默认 M1 端口 4587、HUD 动态端口；设置 `WORDSPIRIT_M1_PORT`、`WORDSPIRIT_WEB_PORT` 后重启生效。
- [ ] 占用 4587 时明确报 `port_in_use`，不连接、不冒用已有 M1；释放后重试成功。
- [ ] 通过菜单“退出”后，WordSpirit、M1 Node 子进程、平台 sidecar 均退出；`4587` 不再监听。
- [ ] 注销/关机/任务管理器结束主进程后的子进程行为仅记录，不承诺强制清理。

## 4. 全局热键与麦克风

Wine/Xvfb 已用宿主机外部 XTest 验证 `Ctrl+Alt+Space`：隐藏窗口恢复显示，主进程记录 `globalShortcut activated; toggle-listen delivered`。Windows 原生热键和真实麦克风仍为 `UNVERIFIED`。

- [ ] 在其他应用前台时按 `Ctrl+Alt+Space`，HUD 显示并向 renderer 投递一次 toggle-listen；250 ms 内重复事件被去抖。
- [ ] 再次按下时的开始/停止聆听行为符合预期，不出现两个并发 run。
- [ ] 与输入法、截图工具、远程桌面和其他全局热键冲突时，有明确注册失败提示。
- [ ] 在 Windows 设置中允许桌面应用麦克风；拒绝权限时 HUD 显示可恢复错误，不崩溃。
- [ ] 使用真实麦克风验证 16 kHz 单声道 PCM 采集、静音/停止、设备拔出与切换。
- [ ] 分别验证 `WORDSPIRIT_ASR=streaming|paraformer|whisper|auto` 的实际可用项；缺失模型、二进制或依赖时必须明确报错，不能悄悄换成其他引擎。
- [ ] 核对转写只走用户明确选择的后端；模型、Key、音频是否上传必须与配置和隐私说明一致。
- [ ] 真实模型返回后，检查提案、确认、拒绝、超时、中止和重复确认防护。

## 5. LLM：real、缺 key 与禁止静默回退

Windows CLI 已在 Wine 下实测：`WORDSPIRIT_LLM_MODE=real` 且缺 API key 时，`wordspirit.mjs serve` 退出码 2，输出 `LLM_CONFIG_INVALID` 和“不会回退 mock”，未监听端口。最终桌面宿主新增 spawn 前校验，仍需在 Windows 真机复测。

支持的配置优先级：CLI > `WORDSPIRIT_LLM_*` > 旧 `SKYDIVE_LLM_*` 回退 > JSON > 默认值。OpenAI 兼容变量 `OPENAI_BASE_URL`、`OPENAI_MODEL`、`OPENAI_API_KEY` 也可作为补充。

示例（PowerShell，仅当前进程；不要把真实 Key 写进截图或报告）：

```powershell
$env:WORDSPIRIT_LLM_MODE = "real"
$env:WORDSPIRIT_LLM_BASE_URL = "https://your-openai-compatible-endpoint/v1"
$env:WORDSPIRIT_LLM_MODEL = "your-model"
$env:WORDSPIRIT_LLM_API_KEY = "<set-in-your-session>"
& "C:\path\to\WordSpirit.exe"
```

- [ ] 缺 `baseUrl`、`model`、`apiKey` 分别启动，确认桌面显示 `llm_config_invalid` / `LLM_CONFIG_INVALID`，M1 不启动，健康端口无服务。
- [ ] 确认没有静默回退 mock，HUD 配置中 `llm.mode=real`、`ready=false`，且不出现 `mock-llm-1` 冒充当前模型。
- [ ] 非法 URL、带用户名密码/查询串的 URL、越界超时/重试/输出 token 均被拒绝。
- [ ] 配置文件不可读、JSON 非法时给出可操作错误；配置文件路径通过 `WORDSPIRIT_LLM_CONFIG` 指定。
- [ ] 使用本地或经批准的 OpenAI 兼容测试端点验证真实请求、超时、429/5xx 重试上限和错误脱敏；不要默认使用公网真实账号。
- [ ] `/health`、`/wordspirit-config.json`、日志、审计和崩溃报告均不含 API key；只允许出现 `apiKeyConfigured=true`。
- [ ] 修改环境变量后完全退出并重启；确认旧进程不会继续使用旧配置。

## 6. MCP：initialize、tools/list 与实际调用

Windows Wine 实测 `tools/list` 返回 **19 个工具**，`serverInfo={name:"wordspirit-node-bridge",version:"0.2.1"}`，协议版本 `2025-06-18`。准确清单：

1. `bridge_status`
2. `voice_listen`
3. `voice_speak`
4. `action_enqueue`
5. `x11_click`
6. `x11_type_text`
7. `action_status`
8. `action_cancel`
9. `confirm_request`
10. `session_abort`
11. `session_close`
12. `turn_run`
13. `screen_context`
14. `screen_windows`
15. `action_preview`
16. `action_confirm`
17. `action_execute`
18. `action_abort`
19. `audit_query`

Windows 客户端配置必须让 Electron 以 Node 模式运行 MCP 入口。示例：

```json
{
  "mcpServers": {
    "wordspirit": {
      "command": "C:\\path\\to\\WordSpirit.exe",
      "args": [
        "C:\\Users\\<you>\\AppData\\Roaming\\WordSpirit\\runtime\\m1\\bin\\wordspirit-mcp.mjs",
        "--url",
        "http://127.0.0.1:4587",
        "--no-stream"
      ],
      "env": {
        "ELECTRON_RUN_AS_NODE": "1"
      }
    }
  }
}
```

- [ ] 在真实 Windows MCP 客户端完成 initialize、`tools/list`，记录实际数量；预期 19，若不同必须保存完整名称列表。
- [ ] 验证 `session.list`、`session.close`，确认结束后无遗留 stdio 子进程。
- [ ] 未运行桌面/M1 时，MCP 探针明确连接失败，不自行冒充健康服务。
- [ ] `bridge_status`、`audit_query`、`screen_context` 只读调用符合权限与脱敏要求。
- [ ] `x11_click`、`x11_type_text` 在 Windows 上不应被当成 Win32 工具滥用；确认平台拒绝或明确不可用，不产生意外 X11 依赖。
- [ ] `screen_windows` 实测返回可见顶层窗口的 hwnd、pid、标题、矩形、DPI、显示器、前台标志；最多 200 个，不读取控件值。
- [ ] 在多显示器、高 DPI、最小化窗口、UAC/管理员窗口、中文标题和锁屏场景验证枚举结果与错误码。
- [ ] 其他平台对 `screen.windows` 返回 `UNSUPPORTED_ACTION`；Windows 原生后端失败必须给结构化错误和空数组，不得伪造成功。

## 7. Windows 动作层、确认票据与目标漂移

代码级 41 项专项测试通过不等于真机动作安全验收。以下全部 `UNVERIFIED`。

- [ ] 在记事本、Word/浏览器测试窗口建立 `screen_context`，记录 hwnd/pid/窗口矩形/DPI 和控件信息。
- [ ] 动作必须先 `action_preview`，再 `action_confirm`，最后 `action_execute`；无有效票据、过期、重复、跨会话或错配 proposalId 的请求均零副作用。
- [ ] 切换前台窗口、移动/缩放目标、改变 DPI、替换同标题窗口后执行，必须触发目标漂移拒绝，不向新窗口输入。
- [ ] 验证点击坐标命中目标控件、遮挡/盲点拒绝、`SendInput` 文本和快捷键、中文粘贴、提交白名单与短文本提交拦截。
- [ ] 验证密码框/敏感控件不读取、不输入、不绕过策略；UAC、锁屏、管理员权限边界不通过提权规避。
- [ ] `action_abort` 和语音叫停能停止后续步骤；已完成的不可逆步骤必须如实报告，不宣称全部撤销。
- [ ] 审计序号、哈希链、run 恢复和导出在异常退出后可复核；确认票据 ID 在未授权视图中脱敏。

## 8. X11 动作、RSS 与其他集成

- [ ] Windows 上的 X11 工具仅用于明确配置的 X11 后端；没有 X11 环境时返回可诊断错误，不影响 Win32 后端启动。
- [ ] Linux X11 真实 E2E 的 31/31 与 MCP 动作 18/18 是 Linux 证据，不得填写为 Windows 通过。
- [ ] 配置允许的 RSS 源，验证抓取、解析、超时、限流/错误展示和不执行 Feed 中脚本。
- [ ] hotkey/mic、LLM、RSS、MCP 与动作同时运行时无端口、会话或审计交叉污染。

## 9. 日志、证据与回传

默认 Windows 用户数据目录：

```text
%APPDATA%\WordSpirit\
```

常见文件：

```text
%APPDATA%\WordSpirit\logs\
%APPDATA%\WordSpirit\runs\<runId>\m1.log
%APPDATA%\WordSpirit\runs\<runId>\audit.jsonl
%APPDATA%\WordSpirit\runs\runs.json
%APPDATA%\WordSpirit\runtime\m1\
```

- [ ] 每次问题记录 runId、时间、端口、M1 状态、Windows 事件查看器中的应用崩溃记录。
- [ ] 回传前移除 API key、Bearer token、真实确认票据、聊天内容、音频、截图中的个人信息和完整用户名。
- [ ] 保留 `/health`、MCP 工具清单、HUD 截图、热键日志、退出后进程/端口检查、安装与卸载结果。
- [ ] 真机结论分别标记 PASS / FAIL / BLOCKED / NOT TESTED；不要把 Wine、代码测试或“未发现问题”写成真机通过。

## 10. 本候选已知未测/阻塞

- 真实 Windows 10/11 安装、运行、热键、托盘、麦克风、LLM 网络请求、Win32 窗口枚举与动作、卸载/回滚均未测。
- Wine 下 NSIS 与 portable 外壳均 `ShellExecuteEx` 失败；只完成了安装包内 `app-64.7z` 负载验证。
- Wine 不是受支持的 Windows 替代品；Wine 下 GPU/音频/ALSA 错误和输入差异不能直接作为 Windows 缺陷结论。
- 未做代码签名、EV 证书、SmartScreen 信誉、自动更新和真机安装包签名验证。
