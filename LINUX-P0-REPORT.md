# Linux P0 修复交付：全局热键与 App 麦克风

## 结论

在给定 Linux 0.2.1 验收基线（`source-changes.patch`，711,531 B，SHA-256 `c6b85b73…426d4`，基于 `fcf538f5`）上完成修复。最终代码的真实 X11 + PulseAudio + Electron + Paraformer 连续 20 轮通过：

- 20/20 成功；20 个新 run、20 个唯一且与 run 匹配的 session。
- 20/20 `asr.listening`、真实 renderer getUserMedia PCM 增长、M1 收到 PCM。
- 20/20 恰好 1 个 final，均为 `paraformer-local`，`fallback=false`。
- 20/20 UI 收到 final 并回到 idle/可开始下一轮；无 DOM 二次热键 toggle。
- 最终审计 180 条，M1 `/audit/verify` 与独立 Python 校验均通过，0 错误。

本轮没有把 mock 20 轮算作 Paraformer 结果。另有真实 PCM + deterministic streaming mock 的 20/20 稳定性结果。

## 补丁

文件：`linux-p0-hotkey-mic.patch`

- 大小：137,841 B。
- SHA-256：`955753c7be8de1e48d12c755428661b9797e2eeaf78eff046db629b0e0cdfa8c`。
- 30 个文件；是相对“原 `source-changes.patch` 已应用结果”的增量，不重复 711 KB 基线。
- 已在干净基线克隆上通过 `git apply --check` 和实际应用；应用后的 JS 全部通过 `node --check`。
- 不包含 package.json/锁文件变更，不包含 Windows 构建脚本，未创建提交、未移动分支或标签。

应用方式：先在 `fcf538f5` 工作树应用原始 `source-changes.patch`，再应用本补丁：

```bash
git apply source-changes.patch
git apply linux-p0-hotkey-mic.patch
```

## 修复内容

1. 主进程全局热键在显示/聚焦 HUD 后发送 `wordspirit:hotkey`，不再只显示窗口。
2. 主进程 250 ms 重复事件去重；Electron renderer 不再本地二次处理同一组合键，保留 `preventDefault`。
3. 热键开始/停止复用同一状态机：录音中再次按热键走 `audio.finish`，flush VAD 并正常出 final；取消、失败或退出才 abort。
4. 权限只允许可信 HUD 的 `media` 纯音频请求和音频检查；摄像头、屏幕及其他权限继续拒绝。
5. renderer 枚举并选择默认 `audioinput`，通过 `getUserMedia`、AudioWorklet（含 ScriptProcessor 回退）采集 16 kHz/mono/PCM16LE，经同一 WS 发送。
6. M1 新增 `PcmAudioSource` 和有界 pre-roll；二进制 PCM 只接受同连接、同活动 run；`audio.finish` 校验 session/runId，不能跨会话注入或结束。
7. 保留 WAV：`source:'wav'`/原 input 路径不变；HTTP `/listen` 不接受实时 PCM。
8. 增加 runId 归属校验、采集请求代次和 `x.run.complete` 终态收口，修复迟到 result、迟到 getUserMedia 和无工具调用后 HUD 停在 understanding 的竞态。
9. 桌面 supervisor 默认仍为 `streaming`；真实 Paraformer 验收通过 `WORDSPIRIT_ASR=paraformer`、模型目录和 Python 环境显式启用。

## 测试计数

| 套件 | 结果 |
|---|---:|
| 最终真实 X11/Pulse/Electron/Paraformer | 20/20 |
| 真实 X11/Pulse/Electron/PCM + streaming mock | 20/20 |
| 桌面 unit + skl2 map + 新增 P0 | 35/35 |
| 主 M1 核心 | 224/224 |
| 主 M1 node-bridge | 44/44 |
| App 内嵌 M1 核心 | 224/224 |
| 独立 App unit/map | 6/6 |
| App Playwright（hud 20 + live 6 + manual-fix 5） | 31/31 |
| 桌面 WAV/托盘/MCP/恢复/退出 smoke | 23/23 checks，PASS，残留 M1 0 |
| 独立审计器最终 20 轮 | 180/180，ok=true，0 error |

Paraformer 模型两个文件的 SHA-256 与此前 ASR 验收一致：

- `model.int8.onnx`：`f36a0433bcf096bd6d6f11b80a3ac8bed110bdca632fe0d731df8d1a84475945`
- `tokens.txt`：`59aba8873a2ed1e122c25fee421e25f283b63290efbde85c1f01a853d83cb6e6`

## 过程中失败的轮次（未删除）

这些不是最终代码的通过记录，单独保留：

- 初次 Paraformer 序列暴露“无工具调用 run done 后 HUD 不收口”，修复后增加 `x.run.complete`。
- 第二次序列出现迟到 result、旧 getUserMedia 与测试失败清理额外按热键的竞态，修复 runId 归属、请求代次和清理条件。
- 第三次 3/5 是 750 ms 去重误吞合法下一轮启动；恢复 250 ms，并在测试轮次间保留至少 300 ms 间隔。
- WAV smoke 初次失败是测试仍假设热键只显示窗口；改为先结束热键麦克风 run，再执行独立 WAV 场景，最终 23/23。

## 未测项 / 不能推断

1. Windows、macOS 全部未测：全局热键、麦克风权限、设备选择、安装/卸载/回滚、签名和自动更新均为 UNVERIFIED。
2. 未测真实物理麦克风和 ALSA 硬件；本次是 Pulse null sink → remapped source → Chromium 的可重复虚拟设备链路。
3. 未测 Wayland、GNOME/KDE 其他版本、真实托盘点击和热键冲突覆盖。
4. 未重建/签发 AppImage，未测 FUSE 直接运行、系统安装、覆盖升级、卸载保留数据或自动更新。
5. 未测真实 LLM 和真实桌面动作执行；自动拒绝仅用于结束每轮高风险 mock 动作，不代表动作成功。
6. 20 轮重复播放同一条已验证真人 WAV，不是 20 条不同指令或 ASR 准确率/噪声/远场评测。
7. 未做长稳、内存泄漏、kill-9 恢复、多实例/并发会话、休眠唤醒测试。

## 证据索引

- `test-summary.json`：机器可读汇总。
- `mic20-paraformer-final2/summary.json`、`iterations.jsonl`：最终 20 轮逐轮 run/session/PCM/final/audit。
- `mic20-mock/`：真实 PCM + mock final 20 轮。
- `smoke-wav-final4/result.json`、`checks.json`、`exit-cleanup.json`：桌面 WAV smoke。
- `desktop-unit-final.log`、`m1-core-p0.log`、`m1-bridge-p0.log`、`app-m1-final.log`、`app-hud-playwright.log`、`app-live-playwright2.log`。
- `independent-audit-final20.json`：独立审计校验。
- 失败中间目录与日志保留在本次任务的临时证据目录，未作为成功证据归档；交付包只收最终证据。

测试使用独立 Pulse/ALSA 配置和临时用户数据；模型、venv、Electron、node_modules、WAV 与密钥均未打入补丁或证据包。
