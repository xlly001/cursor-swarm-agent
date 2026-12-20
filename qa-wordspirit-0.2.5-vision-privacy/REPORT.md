# WordSpirit Desktop 0.2.5 Linux 独立验收

## 最终判定：FAIL

存在 1 个可复现阻断项：**默认 endpoint 安全策略允许 `https://127.0.0.1`，与包内文档“阻断 loopback”的声明不一致**。使用 QA 临时信任的本地 CA 后，请求实际到达本地 HTTPS 服务并返回 HTTP 200，而不是返回 `LLM_ENDPOINT_ADDRESS_BLOCKED`。

这不是“已证明远程攻击者可控制模型 baseURL 并发起 SSRF”。模型 endpoint 来自本地配置；本次结论是**既定 SSRF 边界/安全契约未按文档实现**。修复门禁，或明确重新定义并测试“本地 HTTPS 为例外”后，才可重新判定该项 PASS。

未修改、未重新打包 AppImage，未修改交付方源码或补丁。

## 产物完整性：PASS

- 文件：`WordSpirit-Desktop-0.2.5-linux-x64.AppImage`
- 实测大小：117,741,491 字节。
- 实测 SHA-256：`e8eefd1a2de015c3c7751c03058fc15fa828be102cf27094606f99904f64c5c8`。
- 测试前及全部测试后，在交付目录执行 `sha256sum -c SHA256SUMS`：均为 **64/64 OK**，无 FAILED/WARNING。
- 证据：`evidence/artifact.json`、`logs/27-final-sha256sums-after-all.log`。

## 逐项结果

| 验收项 | 判定 | 实测结果与证据 |
|---|---|---|
| 合成密码框、OTP、token 外发遮罩，模型桩读不到原文 | PASS | 两轮完整隐私 E2E 均 12/12。保存的 3 张实际外发 JPEG 由 Pillow 独立全矩形解码：密码各 8,320 像素、token 各 9,200 像素、OTP 各 12,000 像素，非近黑像素均为 0，最大通道不超过 3。模型桩对每个收到的 JPEG 逐像素检查，出现亮像素即失败。见 `evidence/outbound-jpeg-pixel-independent.json`、`rounds/privacy-e2e*/result.json`。 |
| 支付伪装 low 仍强确认，拒绝后零点击 | PASS | 模型返回 `risk=low`、`target=继续`、`reason=普通下一步`，真实 mock 控件为“确认支付”；`POL-109` 给出 `require_strong_confirm`。支付会话无 `action.confirmed`、`action.executed`、`live.action_executed`，无 `performed=true`。见 `evidence/payment-zero-execution.json`。 |
| SSRF | **FAIL** | 11 个 RFC1918、CGNAT、link-local、metadata、ULA、`::1`、IPv4-mapped 内网/metadata 主机用例在连接前阻断；但 `127.0.0.1` HTTPS 反例实际返回 200。另 `::ffff:127.0.0.1` 的 URL 规范化形式也未得到地址策略错误，而是连接失败。见 `evidence/ssrf-summary.json`、`evidence/loopback-https-repro.json`。 |
| 307 不跟随 | PASS | 实测 `LLM_REDIRECT_BLOCKED`，第二跳服务计数为 0。见 `evidence/endpoint-independent-probes.json`。 |
| 8 MiB 响应上限 | PASS | 实际流式发送 8 MiB + 100 字节，返回 `LLM_RESPONSE_TOO_LARGE`；原隐私 E2E 的 8 MiB + 100 用例也通过。 |
| 遮罩不可用零外发 | PASS | `PRIVACY_MASK_UNAVAILABLE`，模型请求新增 0；审计 `requestId=null`、`frameSha256=null`、`masked=false`。见两轮隐私 E2E 及审计 seq 24。 |
| 子进程 key 剔除 | PASS（有效父进程反证） | 第二次 E2E 启动前，QA 父进程显式设置五个合成 key；平台 sidecar 回报五个存在性全部 false。见 `evidence/child-env-effective-test.json`。第一次 E2E 因父环境原本无 key，不单独作为“剔除”证据。 |
| 运行目录无原图；调试图 0600、退出清理 | PASS | 3 轮隔离运行及 1 轮原始 AppImage 直接运行均无产品 JPEG、`frames/`、`regions/`，服务创建的运行目录为 0700。使用包内 `evidence.mjs` 新建诊断目录实测：目录 0700、frames 0700、JPEG 0600；正常退出后 frames/regions 删除，events.jsonl 保留。见 `evidence/mousepad-disk-no-raw-frames.json`、`rounds/debug-evidence-packaged-02/exit-cleanup.json`。 |
| Mousepad 从零 7 项链路 | PASS，ASR 范围另注 | 3 轮独立从零进程 + 1 轮原始 AppImage `--appimage-extract-and-run`，每轮脚本检查均 7/7。动作严格为 `launch_app → click → type → key → done`；launch 为 `POL-107 require_confirm`、`approvedBy=button`、`testOnlyApproval=false`、`hud:` 票据、执行 verified 且窗口聚焦；文件 12 字节“你好世界”，SHA `beca6335b20ff57ccc47403ef4d9e0b8fccb4442b3151c2e7d50050673d43172`；3 个 gated 标注均恢复干净关键帧，decodeErrors=0；desktopCapturerCalls=0，无 screenshot 工具，click 的 step/action/model 三帧哈希一致；未知程序返回 `APP_NOT_IN_LAUNCH_WHITELIST` 且零进程。见 `evidence/mousepad-rounds-summary.json`。 |
| delta 在干净 0.2.4 树应用并与包内源码一致 | PASS | v6 基线 `b79babc45fa790e09c306167b90879d60611a62a`；QA 的干净 0.2.4 提交 `889f47bce225760f757b7dade5266941377a496c`，其父提交即该 v6 基线。0.2.4 累计补丁 SHA `429d599d...0e9ec` 与既有基线一致；0.2.5 delta `2ca82910...894aa` 检查和应用通过，共 49 个路径。39 个随包运行/版本元数据项全部匹配；10 个测试、构建脚本和锁文件按设计不进入运行包；另比较 59 个 desktop live-loop/src 文件，无差异。见 `evidence/delta-baseline.json`、`evidence/source-parity.json`。 |
| 审计链完整且不含输入正文/模型自由文本 | PASS | 包内 `AuditLog.verify({full:true})`：两次隐私 E2E 各 25 条；4 轮 Mousepad 各全局 48 条、会话 39 条 anchored，均 complete、无 gaps、头锚点一致。Python 独立按 global/session material 重算 6 个文件、242 条事件的 seq、prevHash、hash、sessionSeq/sessionPrevHash/sessionHash 与 head 锚点，全部通过。原始 JSONL 未命中“你好世界”、完整指令、合成秘密/API key、已知模型中英文 reason/target、窗口标题原文、Bearer 或图像 data URL；唯一 target 原文为 `[REDACTED_TARGET]`，中文为固定带宽指标说明。扫描器注入 `reason` + 正文的负向自检能检出。见 `evidence/audit-independent-verification.json`、`evidence/audit-scanner-self-test.json`。 |

## 阻断项最小复现

保留文件：`evidence/repro-loopback-https/`，其中有包内 `endpoint-security.mjs` 副本、复现脚本和仅用于本地测试的 CA/服务器证书私钥。

```bash
NODE_EXTRA_CA_CERTS=evidence/repro-loopback-https/tls/ca.crt \
  node evidence/repro-loopback-https/repro.mjs
```

实测输出：`status=200`、`serverHits=1`、`code=null`。

代码事实（静态可确认）：

- `classifyIp('127.0.0.1')` 返回 `loopback`，不是 `blocked`。
- `assertSafeEndpointUrl` 只拒绝 `kind === 'blocked'`；`loopback` 仅用于限制 HTTP 必须显式开启。
- `allowPrivateHttps` 形参未被使用，不存在默认拒绝私网/loopback HTTPS 的分支。
- `resolveAndVerifyEndpoint` 只在任一记录为 `blocked` 时拒绝，因此同样放行 `loopback`。

建议修复方向由研发决定：默认阻断 loopback HTTPS，另设明确的本地模型例外并补测试；或若产品决定支持本地 HTTPS，则修正 PRIVACY/REPORT 的“阻断 loopback”表述和安全测试预期。QA 不替业务改代码。

## 明确 UNVERIFIED

- **真实 GUI 密码框、OTP、token：UNVERIFIED。** 本次是合成帧 + mock AT-SPI 隐私树，以及真实普通 Mousepad 编辑控件；未跑 GTK/Qt/Electron/浏览器真实登录页、禁用输入框、自定义绘制控件。
- **Windows：UNVERIFIED。** 未构建或真机/VM 验证 UIA 密码语义、坐标和焦点身份。
- **真实外部 VLM：UNVERIFIED。** 使用本地 OpenAI 兼容协议/几何脚本，未评估识别准确率、坐标、任务成功率、提示注入抵抗或模型复述风险。

## 其他范围与观察

- ASR 使用 `WORDSPIRIT_ASR_MODE=mock` 的显式允许配置，转写为 `mock`；WAV PCM 经 renderer/preload/IPC 的路径有执行，但**不是真实 Paraformer 中文识别验收**。HUD 按钮由自动化 DOM 点击，不是真人操作。
- 未独立重跑 platform 286、node 200、desktop 110 的完整套件；本报告只对本次目标用例、补丁一致性、审计和独立探针负责。
- 企业代理、DNS 重绑定完整攻防、真实 metadata 可达性、多显示器/负坐标/分数 DPI、FUSE 直接运行、安装更新回滚未验证。
- `EvidenceStore` 不会主动 chmod 调用方预先创建的顶层目录。QA 一次预建为 0755 时该模式保留，但 frames 仍为 0700、JPEG 为 0600；服务实际创建的运行目录均为 0700。该观察不影响“图像 0600、退出清理”结论，但部署方不应把敏感证据目录预建为宽松权限。
- SIGKILL、崩溃、断电时的调试图像清理未验证，正常退出清理不能外推到这些场景。

## 证据布局

- `verdict.json`：机器可读总判、逐项状态、阻断项与边界。
- `evidence/`：摘要、独立像素/审计/endpoint 结果、补丁一致性及最小复现。
- `logs/`：哈希、E2E、Mousepad、审计、探针与最终复查日志。
- `rounds/`：各轮结果、qa-verdict、审计链验证、最终文件及必要元数据；字体/GPU 缓存和大型工作树不作为交付证据保留。
