# Linux 0.2.4 独立验收：PASS

阻断项：无。Windows：UNVERIFIED。真实外部视觉模型：UNVERIFIED（无 key）。

- AppImage 117,683,901 B，SHA-256 `91e40933fc2ce748c22e533d5e97869c17e555125a1e1850646ceb70ec10653b`；SHA256SUMS 前后均 79/79。
- 3 轮均从 `pgrep -x mousepad` 为空开始；动作均为 `launch_app → click → type → ctrl+s → done`。launch 经 POL-107、HUD 按钮、摘要绑定票据，`testOnlyApproval=false`，新窗口聚焦且执行 `verified`。
- 每轮文件均为 12 字节“你好世界”，SHA-256 `beca6335b20ff57ccc47403ef4d9e0b8fccb4442b3151c2e7d50050673d43172`；3 条 click/type/key 标注全部恢复干净关键帧，解码错误 0。
- 每轮未知程序均返回 `APP_NOT_IN_LAUNCH_WHITELIST`，进程搜索为空。另 10 个白名单/参数探针通过，解析期 Popen=0；实际 spawn 使用固定 argv、`shell=False`。
- 每轮 `desktopCapturerCalls=0`、无 screenshot 工具；click 的 step/action/model 帧哈希一致。
- 每轮全局审计链 42/42 通过；会话链 33 条 anchored、连续完整，无缺口。
- 累计 delta 在干净 v6 `b79babc4` 应用成功；26 个随包运行变更项及 56 个桌面 live-loop/src 文件与包内一致。

范围：ASR 转写使用显式 mock；HUD 确认、真实进程启动、审批票据、X11 输入、保存、视频与审计均为实测。证据见 `rounds/`、`evidence/rounds-summary.json`、`evidence/source-package-parity.json`、`evidence/launch-argument-probes.json`。
