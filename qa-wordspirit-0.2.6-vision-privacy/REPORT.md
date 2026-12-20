# WordSpirit Desktop 0.2.6 Linux 独立验收

## 最终判定：PASS

无阻断项。0.2.5 的 loopback HTTPS 放行问题已按新契约修复，并有本地 CA 零命中与显式开关后 HTTP 200 的双向实测。

真实 GUI 密码框/OTP/token、Windows、真实外部 VLM 仍为 **UNVERIFIED**。ASR 使用显式 mock，不能记为真实 Paraformer 中文识别通过。

## 产物完整性：PASS

- 文件：`WordSpirit-Desktop-0.2.6-linux-x64.AppImage`
- 大小：117,745,443 字节。
- SHA-256：`cbf27c348b9523799fa56a9368dbafd9a8623ef9188040aaa53ffda3b99b5296`。
- 测试前及全部测试后，交付目录 `SHA256SUMS` 均为 **38/38 OK**。
- 未修改、未重新打包 AppImage，未修改交付方源码或补丁。

## 重点结果

| 项目 | 判定 | 实测证据 |
|---|---|---|
| 默认 loopback 全部阻断 | PASS | `https://127.0.0.1`、`http://127.0.0.1`、`127.42.0.1`、`https://[::1]`、完整 IPv6 `::1`、`localhost`、`localhost.`、HTTP localhost 共 8 项均为 `LLM_ENDPOINT_ADDRESS_BLOCKED`。 |
| 本地 CA 零命中 | PASS | 默认可信 CA 的 HTTPS 服务返回 `LLM_ENDPOINT_ADDRESS_BLOCKED`，**serverHits=0**，证明连接前拒绝。 |
| DNS loopback | PASS | 受控 lookup 返回 `127.0.0.1` 时为 `LLM_ENDPOINT_ADDRESS_BLOCKED`；公网+loopback 混合记录同样拒绝；显式开关后允许；RFC1918 DNS 记录即使开开关仍为 `LLM_ENDPOINT_DNS_BLOCKED`。 |
| `WORDSPIRIT_LLM_ALLOW_LOOPBACK=1` | PASS | 同一本地 HTTPS 服务在开关后返回 **200**、serverHits=1；loopback HTTP 也放行。旧的 `WORDSPIRIT_LLM_ALLOW_LOOPBACK_HTTP` 与 `WORDSPIRIT_TEST_ALLOW_LOOPBACK_HTTP` 单独设置均仍被阻断。 |
| RFC1918、metadata、ULA 等 | PASS | RFC1918、CGNAT、link-local、ULA、IPv4-mapped 内网及 metadata 主机名均阻断；开启 loopback 开关不扩大这些范围。 |
| 307 与 8 MiB | PASS | 307 为 `LLM_REDIRECT_BLOCKED`，第二跳计数 0；实际发送 8 MiB+100 字节返回 `LLM_RESPONSE_TOO_LARGE`。 |
| 隐私 E2E | PASS | 包内入口 **12/12**。支付 `POL-109 strong_confirm`，无确认、执行或 `performed=true`；遮罩不可用时 `PRIVACY_MASK_UNAVAILABLE`、新增请求 0。父进程预置五个假 key，平台子进程存在性全部 false。 |
| 外发 JPEG 黑像素 | PASS | 3 张实际外发 JPEG 独立用 Pillow 全区域解码：密码各 8,320 像素、token 各 9,200、OTP 各 12,000；非近黑像素均为 0，最大通道不超过 3。 |
| 无原图与调试生命周期 | PASS | 3 轮正式 Mousepad 的运行目录均无产品 JPEG、`frames/`、`regions/`，目录为 0700。包内 `EvidenceStore` 新建调试目录 0700、frames 0700、JPEG 0600；正常退出删除 frames/regions 并保留 events.jsonl。 |
| Mousepad 从零 7 项链路 | PASS | `mousepad-formal-01/02/03` 每轮开始和结束均无 Mousepad，均 7/7。动作 `launch_app → click → type → key → done`；POL-107 HUD 按钮确认、非 test-only、`hud:` 票据、执行 verified 且窗口聚焦。文件 12 字节“你好世界”，SHA `beca6335b20ff57ccc47403ef4d9e0b8fccb4442b3151c2e7d50050673d43172`。3 个 gated 标注均恢复干净关键帧，decodeErrors=0；desktopCapturerCalls=0、无 screenshot 工具；click 的 step/action/model 帧哈希一致；未知程序 `APP_NOT_IN_LAUNCH_WHITELIST` 且零进程。 |
| delta 与包内源码一致 | PASS | delta SHA `5b26e9a60af6b8249157b7bb638ca3bef10efd6d4d6519fd6a36ea329725455d`、31,425 字节。从交付方 git 对象取得干净 0.2.5 tree `7f1ceac67e9d586ef59dde70239fa6bca02a2e5e`，`git apply --check`、实际应用、`git diff --check` 均通过。14 个路径中 8 个随包运行/元数据项全部一致，另 59 个 live-loop/src 文件无差异；6 个文档、锁文件、构建与测试项按设计不打入运行包。 |
| 审计链与最小化 | PASS | 产品校验器：隐私 E2E 25 条，三轮 Mousepad 各全局 48 条、会话 39 条 anchored，complete、无 gaps、头锚点一致。Python 独立重算 4 个文件、169 条事件的全局/会话哈希链通过。未检出“你好世界”、完整指令、合成秘密/key、已知模型中英文 reason/target、窗口标题原文、Bearer 或图像 data URL。 |

## 验证边界与说明

- **ASR：** 使用 `WORDSPIRIT_ASR_MODE=mock` 并显式允许，转写原文为 `mock`。WAV PCM 经 renderer/preload/IPC 的路径有执行，但真实中文 Paraformer 识别、降噪和纠错未验收。
- **DNS：** 解析后分支使用受控 `lookupImpl`，覆盖 loopback、公网+loopback 混合及 RFC1918 记录；直接 `localhost` URL 阻断另经实际 `secureFetch` 验证。DNS 重绑定持续竞态不在本次范围。
- **QA 基础设施失败：** 两次早期尝试因 QA 驱动脚本仍指向已失效的 `:111`，在 Electron 初始化前报 `Missing X server or $DISPLAY`。原始日志和 `mousepad-round-01/infra-failure.json` 保留，未计入正式三轮。正式结果只来自持久 `:113` 上的 `mousepad-formal-01..03`。
- 未独立重跑 platform/node/desktop 全量测试套件；结论仅覆盖本次目标验收、独立探针、补丁一致性和审计。
- 真实 GUI 密码/OTP/token、Windows、真实外部 VLM：**UNVERIFIED**。
- 企业代理、真实 metadata 可达性、DNS 重绑定完整攻防、多显示器/负坐标/分数 DPI、FUSE 直接运行、安装更新与回滚：未验证。
- SIGKILL、崩溃、断电时的调试图像清理未验证；预先存在且权限宽松的顶层证据目录不会被 `EvidenceStore` 主动收紧，部署时应自行设为 0700。

## 证据与独立复核

- `verdict.json`：机器可读总判、逐项结果和边界。
- `evidence/endpoint-independent.json`：endpoint、DNS、307、8 MiB 与本地 CA 结果。
- `evidence/endpoint-verifier/`：可脱离解包树运行的探针及 0.2.6 endpoint 模块副本。
- `evidence/mousepad-rounds-summary.json`：三轮审批、文件、标注、帧绑定、进程和审计摘要。
- `evidence/delta-source-parity.json`：14 个 delta 路径及 59 个 broader 文件比对。
- `evidence/audit-independent.json`：169 条事件的独立哈希链和内容扫描。
- `evidence/audit-verifier/`：产品审计校验器与独立 Python 复核脚本。
- `rounds/`：各轮原始结果、qa-verdict、审计链结果、编辑器文件和调试生命周期证据。
- `logs/`：产物清单、E2E、Mousepad、delta、审计及最终复查日志。
