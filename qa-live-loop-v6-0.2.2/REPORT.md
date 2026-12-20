# Live Loop v6 / Desktop 0.2.2 独立验收

**PASS。阻断项：无。**

仅适用于 SHA-256 `fe9dafc44d269728a0b3111ea4902cf9772df68fb54bbe7bfb3c17b577ba510a` 的 Linux x64 AppImage。未改包、未重打包，未沿用旧版本结论。

## 实测通过

- AppImage 117,655,254 B，指定 SHA-256 一致；交付目录完整 `SHA256SUMS` 测试前后均通过。
- **语音打断 3 轮**：每轮 16/16；第一代 `superseded / voice_barge_in`，`type/key=0`；HUD 显示新目标确认并经 `replace-instruction` 启动第二代；第二代均 `done`。
- **接管恢复 2 轮**：每轮 9/9；RFB 非 XTEST 事件触发 `paused / user_input_takeover`，第一代 `type/key=0`；HUD 显示“确认并继续原任务”、隐藏新目标面板，确认后经 resume IPC 启动第二代并完成。
- 5 轮第二代均实际执行 type、Ctrl+S、done；文件均为 **21 B**，实测 SHA-256 `a100961a2123e17df26762808a8debb569ff1a8ebfbe171e27bce26961baa39a`，精确等于 `第二段精确落盘`，无第一段文本。
- 每轮第二代均为 **4 标注 shown/faded/cleanKeyframes=4/4/4，failed=0，decodeErrors=0**，采集模式 `persistent-dirty-jpeg-stream`。
- 5 轮均未见 `VIDEO_OVERLAY_CLEAN_KEYFRAME_TIMEOUT`、`CONTEXT_FINGERPRINT_MISMATCH`、`CLICK_OUTSIDE_WINDOW`、`TARGET_WINDOW_CHANGED` 或未处理 rejection；审计中 `live.frame` / `live.video_frame` 显式 `frame/frameId=0` 记录为 0，IPC 旧 `frames` 字段为 `undefined`。Linux 实际路径使用常驻视频流，未观察到 `desktopCapturer` 回退；Windows 非 Linux 路径明确禁止该回退。
- delta `a7647ff8…f328` 在干净 `b79babc4…a62a` v6 树 `git apply --check` 通过。25 个变更文件中，随包 Node/Python 运行文件及 55 个桌面 live-loop/src 文件与补丁后源码一致；测试、构建脚本和文档属 source-only。`package.json` 仅 electron-builder 描述标点归一化差异，名称、0.2.2 版本和入口一致。
- `xprop` 已在 `REBUILD.md` 明确声明为必需运行时工具；平台探测要求 `xdotool+xprop`，缺失返回 `missing:xprop`，包内实现使用 `WM_CLASS/WM_STATE` 校验真实客户端。

## 非阻断验证限制

- 语音轮使用包内显式启用的 **mock ASR** 产生转写；真实 WAV PCM 注入、VAD 打断、HUD 原文/新目标确认与执行链均为实测。本机没有可用 Paraformer 模型及运行时，因此**真实 Paraformer 转写未独立复跑**；真人语音/麦克风也未测。
- 隔离 Xvnc `:107` 无 AT-SPI，实测的是 X11 几何上下文降级路径；AT-SPI 增强上下文未独立复跑。
- HUD 为 DOM 自动点击，决策为真实窗口几何脚本而非视觉模型；RFB 不覆盖所有物理/远程输入。
- FUSE 直跑、Wayland、Windows/macOS、系统安装升级回滚、自动更新和长稳仍未测。

## 证据

- 总结：`evidence/rounds-summary.json`
- 总体机器判定：`verdict.json`
- 逐轮：`rounds/barge-01..03/`、`rounds/takeover-01..02/` 中 `qa-round-verdict.json`、原始 result、审计、截图与文件证据。
- 补丁/包内比对：`evidence/source-package-comparison.json`、`logs/13-delta-apply.log`。
- 哈希与 xprop：`logs/01-release-sums.log`、`logs/26-final-hash-recheck.log`、`logs/19-xprop-dependency.log`。
- QA 预检和校验器修正记录保留在 `work/preflight-*`、`work/qa-validator-errors/`，不计入正式 5 轮。
