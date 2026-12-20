# Linux 0.2.3 独立验收：PASS

**阻断项：无。真实外部多模态端点：UNVERIFIED（无 API key）。**

- AppImage 117,667,605 B，SHA-256 `ec9334c59041eae491e4269e33ecd2c3f8abc83ce9023411a504e8eb2edb84a7`；`SHA256SUMS` 测试前后均 28/28。未改包、未重打包。
- **视觉 mock 闭环 3/3**：每轮 24/24；每轮第二代 4 次模型决策均发出非空 JPEG（>1000 B、magic 正确、SHA-256 与帧指纹一致），变化轮带脏区图；第一代 type/key=0，第二代 done，文件均 21 B 且哈希为 `a100961a2123e17df26762808a8debb569ff1a8ebfbe171e27bce26961baa39a`。
- **HUD/key 3/3**：真实点击保存和测试连接成功；`llm.json` 0600；测试 key 在控制台、事件、审计、结果及其他文本证据中零泄露，`getInfo` 不返回明文。保存后 HUD 清空输入。
- **abort/503 3/3**：语音 VAD 落在挂起的首代 HTTP 请求期间，服务器均观察到 abort/连接关闭，`cancelledFirstRequest=true`，无迟到 type/key；额外 503 均为 `error / LLM_UPSTREAM_ERROR / modelMode=openai / steps=0`，无 MOCK/local 回退。ASR 转写为显式 mock，不是真实 Paraformer。
- **采集/指纹 3/3**：`desktopCapturerCalls=0`、无 screenshot 工具、持久脏区 JPEG 流；每个 click 的 step、action、modelEvidence 三处帧哈希一致。`screen.captured` 审计是 xdotool 窗口上下文/指纹事件，不是屏幕图像截图。
- **delta/源码 PASS**：`453b41b2…f091` 在干净 `b79babc4…a62a` v6 树检查并应用成功；34 个变更文件中，23 个随包运行变更项及 56 个 live-loop/src 文件与包内一致。

预检说明：首轮原始 WAV 到达时 click 请求已完成、尚无挂起请求，`abort=false` 属于前置条件未建立，不作为产品失败；增加 6 秒前置静音后，正式 3 轮均满足挂起请求 abort 条件。

证据：`evidence/rounds-summary.json`、`evidence/source-package-parity.json`、`rounds/vision-01..03/qa-verdict.json` 及各轮原始 result、审计、日志、截图和 `llm.json`。
