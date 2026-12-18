# WordSpirit 屏幕输入链路只读审计与视频化改造方案

- 审计日期：2026-12-18
- 基线：`integration-20261218-1` / `fcf538f56ab4a13a14cb37f7e5b7b9b6e3aa4201`
- 基线 tree：`6556541083ef1460ceda35f3fafde8c67101b0ea`
- 审计方式：只读源码审计、调用点追踪、协议/数据结构核对；未改 WordSpirit 业务代码，未启动其服务，未做实机性能或模型请求实测。
- 证据：本文 `[F… S…]` 是“证据编号 + 快照行号”，第 7 节可点击打开对应源码；完整哈希见 [manifest.json](evidence/manifest.json)。

> **标记约定**
>
> - **【事实】**：固定提交中的代码、配置、schema 或文档可以直接证明；“未发现”指在该提交全树检索并沿主要调用链核对后未发现，不等于所有运行形态或外部宿主都不存在。
> - **【推断】**：由代码事实推出的架构判断，或对外部 MCP 宿主行为的限定。
> - **【建议】**：目标设计、阶段划分、阈值与验收方案，不是现状。
> - **【待实测】**：需要 Windows/macOS/Wayland、真实模型供应商、真机权限或性能环境才能确认的事项。

---

## 0. 执行摘要

### 0.1 四个直接答案

| 问题 | 结论 | 性质 |
|---|---|---|
| 1. 现在是否已经是连续视频流？ | **主产品链路不是。** 已接通的屏幕能力是 MCP/JSON-RPC 工具按需读取的结构化 UI 上下文，没有周期性推帧。仓库另有常驻 ffmpeg 原始帧源与最新帧槽，但未发现它们接入桌面运行时、网络传输或模型。 | 【事实】 |
| 2. 是否只传变化像素/增量帧，还是每帧整图？ | **已接通链路两种像素都不传，因此不存在“每帧整图上传”。** 未接通的 ffmpeg 能力产生的是**每帧完整 raw RGB24/BGRA/RGBA**，没有变化区域检测、帧间 diff、视频编码器或增量码流；`ScreenStream` 只在内存中覆盖最新帧，并不做增量。 | 【事实】 |
| 3. 改成“视频流 + 变化像素 + 非截屏”要动什么？ | 需要新增平台采集与权限层、帧时钟/会话、变化检测与编码器、独立二进制传输、有界缓存、模型适配与隐私策略；同时扩展 `ScreenContext`、skl/2、MCP/OpenAI 消息和审计 schema。不是改一个截图函数即可完成。 | 【建议】 |
| 4. 主要风险？ | CPU/GPU 与内存带宽、时间戳和目标一致性、弱网背压、隐私遮罩与敏感文本、跨平台权限/坐标/DPI、模型并不接受连续视频或自定义增量、视频与动作安全闸门脱节。 | 【事实风险 + 建议】 |

### 0.2 最重要的架构判断

1. **【事实】当前“屏幕输入”的本质是 UI Automation/Accessibility 文本快照，不是视觉输入。** 返回前台应用、窗口标题、光标、焦点元素、光标下元素、受限控件树、可见文本、降级状态和上下文指纹；没有 PNG/JPEG/base64 截图字段。[F009 S239-345]
2. **【事实】完整 M1 语音规划与这条屏幕工具链没有自动闭环。** M1 runner 将 `final.text` 交给 `planReply` 和 `session.runTurn`；随包 M1 的工具表只有 11 个语音/队列/确认/审计工具，没有 `screen_context`。[F012 S656-681] [F014 S52-56] [F014 S291-319]
3. **【事实】独立 Node 桥提供完整 `screen_context` 工具，可由外部 MCP 宿主主动调用。** 工具结果是 `content:[{type:'text', text: JSON.stringify(payload)}]` 和 `structuredContent`。外部模型是否调用、是否把结果放入下一轮请求，由该宿主决定；本仓库不能证明“模型一定收到了屏幕上下文”。[F025 S16-21] [F025 S320-349]
4. **【事实】另有一套 `@mind2code/mcp-server` stdio 服务，也提供同名 `screen_context`，但实现不同。** Windows 走 PowerShell UIA，macOS 走 AppleScript；其他平台（含 Linux）返回 `unsupported platform`。它不是 M1 内嵌 Node 桥的同一份实现。[F018 S246-296] [F020 S374-388] [F019 S23-28]
5. **【事实】后端模型网关也不是视频入口。** `normalize_messages` 要求每条 `content` 都是字符串，最多 50 条、合计 32,000 字符；OpenAI 兼容请求体只发送 `role/content` 字符串。它没有把屏幕工具结果自动拼入提示词的代码。[F003 S324-353] [F003 S462-507]
6. **【事实】skl/2 尚未开放屏幕/视频帧。** `screen.pixels=false`、`vision.frames=false`，`screen.request` 与 `context.frame` 属预留帧；当前二进制帧也未实现，控制帧默认上限 64 KiB、二进制上限 5 KiB。[F036 S21-32] [F037 S13-33]
7. **【事实】既有产品规格明确选择了“不追实时视频流”。** 原文把“实时视频流输入”标为架构级差距，并写明“本层不做视觉推理，屏幕理解交给宿主模型（MCP `context.screen` 提供结构化摘要）”。因此本报告的视频化方案属于架构方向变更，不是修补既定截图实现。[F001 S1357-1367]

### 0.3 “非截屏”存在需求歧义，必须先定义

- **【建议】若“非截屏”指“完全不读取屏幕像素”**，则它与“视频流 + 变化像素”直接冲突；只能继续走 UI 树、无障碍文本等非像素上下文（OCR 也需要像素，同样不可用）。
- **【建议】若它指“不要逐张调用 scrot/单帧 ffmpeg、不要每次重新初始化采集”**，则可与“常驻视频流 + 区域变化检测”兼容。本报告按这个解释给出改造方案，并将目标进一步收敛为：
  - 不逐张落盘截图；
  - 不把整屏无差别持续上传；
  - 默认只采集用户授权的窗口/区域；
  - 无变化不发送；
  - 敏感区域在编码前遮罩；
  - 模型只在需要时获得关键帧、变化块或结构化摘要。

---

## 1. 基线核验、审计范围与证据口径

### 1.1 基线核验

| 项 | 结果 |
|---|---|
| 当前 cursor-swarm 工作区 | 不是 WordSpirit；无 `integration-20261218-1`，也无 `fcf538f5` 对象 |
| 指定 bundle | 找到并可列出两个引用，但 `git bundle verify` 报告缺少前置提交 `8301be16…`，不能独立克隆 |
| 补充取证来源 | 共享 WordSpirit 集成仓库包含所需对象与 tag；另从指定 bundle fetch tag 交叉核验 |
| annotated tag 对象 | `56de33b759055673f0556170c08c20692110928b` |
| tag peeled commit | `fcf538f56ab4a13a14cb37f7e5b7b9b6e3aa4201`，与任务给定短哈希一致 |
| 提交信息 | `fix(desktop): merge upgrade-safe installer into bundled M1`，2026-12-18T18:21:02+08:00 |
| 审计树 | 该提交的干净 `git archive`，1,333 个文件；未使用共享工作区中的未提交修改 |
| 仓库 origin | 共享仓库无 origin；图中的 `local.invalid` 仅为 Archify 的本地证据占位身份，不代表真实远端 |

### 1.2 四种运行形态不能混为一谈

| 形态 | 屏幕能力与模型关系 | 证据 |
|---|---|---|
| **桌面补充壳 `desktop-shell` 0.2.x** | 打包 `vendor/m1` + HUD；未打包根 `node/`、`platform/` 或 `mind2code/`。因此不能仅凭根目录存在完整平台桥，就宣称该 AppImage 内有 `screen_context`。 | [F005 S37-52] [F006 S15-34] [F007 S17-34] |
| **根 M1 / `m1/`** | WAV/PCM → ASR final → 正则/mock LLM → 提案；其 vendor Node 桥没有平台工具，也没有 `PlatformBridge`。 | [F012 S640-681] [F014 S52-56] [F013 S41-89] |
| **独立 Node 桥 `node/` + Python `platform/`** | 有完整 `screen_context`、预览/确认/执行/中止工具，经 HTTP/WS/SSE/stdio MCP 暴露；LLM 仍是 mock，真实模型不在这条闭环内。 | [F026 S79-124] [F025 S320-349] [F027 S1-12] [F044 S1-30] |
| **`mind2code` 桌面/Agent 工作区与独立 MCP 包** | 有 acquisition、未接线的 ffmpeg 屏幕源、Agent HTTP 适配器和另一套 stdio MCP；这些模块不能自动视为桌面补充壳已启用。 | [F016 S76-160] [F018 S246-296] [F029 S252-299] |

**【推断】** 因此，“WordSpirit 当前是否给模型传屏幕”最准确的回答是：

- 产品主语音/M1 链路：**不传，连屏幕文本也没有自动传入。**
- 独立 MCP 工具链路：**模型宿主可以按需拉取结构化文本；不传图片或视频。**
- 后端通用模型 API：**可接收调用方提交的字符串消息，但仓库没有自动屏幕编排。**
- 外部 Agent/CLI 或 MCP 宿主：**是否将工具结果送入模型、保留多少轮，超出本仓库的可观察边界。**

---

## 2. 完整路径：谁采集、何时采集、传什么、存哪里

### 2.1 已接通的结构化屏幕链路

```text
外部 MCP 宿主 / JSON-RPC 调用方
  │ tools/call screen_context（或 screen.context）
  ▼
node/src/tools.mjs · node/src/service.mjs
  │ 会话校验、参数白名单、JSON 文本结果
  ▼
PlatformActionService.context()
  │ 清理本会话 abort 闩锁；记录开始时间
  ├──────────────► AuditLog：screen.captured / screen.unsupported
  ▼
PlatformBridge.context()
  │ JSON-RPC 行写入 child.stdin；默认请求超时 12s
  ▼
Python wordspirit_platform.bridge · PlatformRuntime.context()
  │ CaptureOptions(includeSubtree/includeValues/maxNodes/maxDepth)
  ▼
LinuxX11Provider.capture() / Win32Provider.capture() / DarwinProvider.capture()
  │ 同步、一次性读取；没有后台采集定时器
  ▼
ScreenContext + fingerprint + degraded + capturedAt
  │ JSON 行返回；Node 包装为 MCP text/structuredContent
  ▼
外部宿主（是否再交给模型由宿主决定）
```

【事实】调用点：[F025 S320-349]、[F026 S872-878]、[F023 S56-96]、[F021 S94-100]、[F030 S394-431]。

#### 采集频率

| 触发点 | 次数与含义 | 证据 |
|---|---|---|
| 显式 `screen_context` | 每次工具调用同步采集一次；无调用时不主动刷新 | [F030 S394-431] |
| `action_preview` | bridge 为预览再采集一次；若调用方给的指纹与当前不同，可判 `POL-020`；点击无指纹可拒 | [F030 S447-540] |
| `action_execute` | 执行前重新采集并比较指纹、目标；类型/提交动作读取 before value | [F031 S156-217] |
| 动作执行后 | 再采集一次用于复核与上下文变化说明 | [F031 S271-306] |
| `status()` | Node 缓存 1 秒；这只是 sidecar 状态缓存，**不是屏幕快照缓存** | [F021 S85-92] |
| `ScreenStream` | 仅独立像素库有“最新帧”缓存；未接入上述 UI context 链路 | [F017 S142-208] |

**结论：【事实】没有固定 Hz 的屏幕采样，也没有“每秒 N 帧送模型”。频率由 Agent 的工具调用和动作阶段决定。**

#### 各平台由谁采集

| 平台 | 当前实现与能力边界 | 证据 |
|---|---|---|
| Linux X11 | `xdotool getactivewindow/getwindowname/getwindowgeometry/getmouselocation`、`xprop`/`/proc`；可选 AT-SPI 读取焦点、控件树、可见文本和值。缺 AT-SPI 时只有窗口级信息并标 degraded。 | [F033 S113-176] |
| Linux Wayland | bridge 在 `session == wayland` 时回退 mock；AT-SPI 单独是否可用不能改变该动作模式。不要把它描述为已验证的原生 Wayland 屏幕/注入能力。 | [F030 S239-273] |
| Windows | PowerShell + UIAutomation；焦点、光标下元素、有限树、密码标记。代码级、未在目标 Windows 主机实测。 | [F034 S344-358] [F034 S386-492] |
| macOS | `osascript` + System Events/AX；窗口与浅层元素。需要辅助功能；代码级、未在目标 macOS 主机实测。ScreenCaptureKit 未接入。 | [F035 S188-225] [F035 S250-331] |
| 另一套 `@mind2code/mcp-server` | Windows UIA、macOS 应用/标题；Linux 直接 `unsupported platform`。与 Python 平台层不是同一实现。 | [F018 S246-296] |

#### 是否截图、编码与传输协议

| 维度 | 现状 |
|---|---|
| 屏幕截图 | 【事实】上述主平台 provider 不抓取像素；能力矩阵把 `screen.screenshot` 标为各平台不支持/未验证。[F038 S19-35] [F038 S69-73] |
| 图像编码 | 【事实】没有截图 PNG/JPEG 编码，也没有视频编码。Windows 的 `-EncodedCommand` 是 PowerShell 脚本的 UTF-16LE Base64，**不是图像编码**。[F018 S249-255] [F018 S298-316] |
| 平台→Node | 【事实】sidecar 的 stdin/stdout 上一行一个 JSON-RPC 2.0；stdout 是 UTF-8 JSON 文本，日志走 stderr。不是 HTTP，也不是二进制视频流。[F030 S1-16] [F030 S958-971] |
| Node→MCP 宿主 | 【事实】独立 Node 桥支持 HTTP `/rpc`、`/mcp`、SSE `/events`、WS `/ws`，另有 stdio MCP 桥；`screen_context` 最终是 JSON 文本/structuredContent。[F027 S1-12] [F044 S1-30] [F025 S16-21] |
| 大小限制 | 【事实】Node HTTP JSON body 默认 4 MiB、WS payload 默认 8 MiB；M1 HTTP body 为 2 MiB。这些限制面向 JSON/音频等既有流量，不代表允许连续视频。[F027 S31-33] [F027 S517-524] [F013 S37] |
| 鉴权/本机边界 | 【事实】默认监听 `127.0.0.1`；可配置 token、Host/Origin 校验。桌面网关也将 `/m1` 代理到回环服务。未实现 TLS，跨机部署需额外代理与证书。[F027 S167-226] [F027 S630-636] [F041 S26-47] |

#### 缓存、审计与持久化

| 数据 | 现状 | 证据 |
|---|---|---|
| 屏幕快照 | 【事实】Python `ScreenContext` 是单次请求返回的内存对象；没有发现周期性上下文缓存或截图库。Node 不保存最近一次 context 供后续自动复用。 | [F030 S406-431] [F023 S56-96] |
| 预览/票据 | 【事实】Node `pending` Map 最多 64 项，预览默认 15 秒；Python 也有最多 64 个 preview 与 TTL。票据 30 秒、一次性并绑定动作摘要/指纹/会话。它们是动作安全状态，不是屏幕历史。 | [F023 S666-674] [F025 S393-408] [F030 S542-556] |
| 审计事件 | 【事实】`screen.captured` 记录 ok、mode、level、platform、backend、app、windowTitle、fingerprint、degraded、durationMs 等；不是整个控件树或像素。审计在构建事件时统一脱敏。 | [F023 S69-87] [F022 S671-680] [F022 S751-761] |
| 审计落盘 | 【事实】独立 Node 桥的 `auditFile` 默认 null，即只在内存；显式配置后才写 JSONL，文件/锚点/锁会收紧为 0600。桌面 M1 运行时会把审计复制到可写用户目录，并在重置时以 0600 清空；这与独立 Node 的默认值不同。旧轮转段不自动删除的保留策略见 README。 | [F022 S287-293] [F022 S425-434] [F024 S192-203] [F007 S23-39] |
| 会话事件 | 【事实】语音会话通知历史最多 1,000 条，超出后移位；保存的是 JSON 事件，不是帧。 | [F011 S120-128] |
| 后端模型记录 | 【事实】默认 `TRANSCRIPT_STORE=hash_only`，completion 保存 prompt SHA-256、字符数、响应哈希和用量；只有 `full` 才保存响应 content。代码没有在此保存 prompt 原文或图像。 | [F004 S162-166] [F003 S578-615] [F003 S632-685] |
| 导出 | 【事实】M1 的会话导出将 JSON 以 0600 写入导出目录；视频帧没有对应导出结构。 | [F043 S13-48] |

### 2.2 未接入的像素通道：真实存在什么

【事实】`FfmpegScreenFrameSource` 会常驻 spawn ffmpeg：

- Linux：`x11grab`；Windows：`gdigrab`；macOS：`avfoundation`（`1:none`）。
- 默认请求 `1280×720`、`60 fps`、`rgb24`，可选 `bgra/rgba`。
- 输出 `-f rawvideo -pix_fmt … -`，Node 按 `width × height × bytesPerPixel` 切帧。
- 4 个 Buffer 循环复用；源码明确要求调用方在约 4 帧内消费或自行拷贝。
- 每帧时间戳是 **Node 收满一帧时的 `Date.now()`**，不是采集设备原始展示时间，也没有 monotonic 时钟、seq 与系统时钟的映射。
- `ScreenStream` 保存一个 `latestFrame`；新帧覆盖未消费旧帧并计数 `superseded`，`grab()` 可等待下一帧。
- 没有 H.264/HEVC/VP9/AV1/JPEG/PNG 编码，没有区域 diff、运动估计、关键帧序列、FEC、拥塞控制、音频对齐或网络发送。
- 全树检索只发现该类自身、`ScreenStream` 与测试；**未发现 `new FfmpegScreenFrameSource`、`new ScreenStream` 的生产调用点**。桌面 `package.json` 还把 acquisition 放在 `devDependencies`，不能据此认定它被打包进运行时。[F016 S1-160] [F017 S78-208] [F039 S22-35]

**【推断】** 它更像“降低重复启动 ffmpeg 开销的最新帧基础设施”，不是已完成的视频输入产品能力。即使将来接入，它也首先是**未压缩 raw 全帧通道**，与“只传变化像素”仍有本质距离。

### 2.3 模型输入：文本、字符串与工具结果

#### M1/mock 路径

【事实】`runSession` 从 ASR 得到唯一 final，先 `planReply({prompt: final.text})` 生成提案，再 `session.runTurn({text: final.text})`。`VoiceSession` 使用 `mockStream({prompt})`；没有把 `ScreenContext` 加入 prompt、messages 或 tool arguments。[F012 S656-681] [F011 S344-400] [F010 S88-108]

#### 独立 Node/MCP 路径

【事实】模型不在该进程内。MCP 工具返回 JSON 文本；`turn_run` 仍只接收 `text`。`llm.stream` 等方法也不是真实视觉模型适配器。[F025 S292-318] [F010 S1-8]

#### `mind2code` Agent 适配路径

【事实】OpenAI 兼容适配器的 `ChatMessage.content` 是 `string`，请求体为 `{model,messages,temperature,stream}`；没有 content parts、`image_url`、视频或工具结果自动注入。[F029 S252-299]

#### 后端通用模型网关

【事实】只接受字符串 content；HTTP 端点为会话下的 completions，不是屏幕采集端点。它可被外部调用者用来发送文本，但不存在“屏幕帧→messages”的内置转换。[F002 S382-408] [F003 S324-353]

---

## 3. 隐私与权限边界

### 3.1 当前权限模型

| 平台 | 结构读取/动作权限 | 若增加像素采集 |
|---|---|---|
| macOS | 【事实】System Events/辅助功能；源码明确 ScreenCaptureKit 未接入，能力矩阵称结构链路无需屏幕录制。 | 【建议】新增屏幕录制授权、系统隐私提示、窗口/屏幕选择和可撤销会话指示；不能沿用“无需屏幕录制”的旧文案。 |
| Windows | 【事实】UIA 受 UIPI/权限完整性和目标应用限制；无需单独的系统“屏幕录制”开关是当前结构链路的结论。 | 【建议】Windows Graphics Capture/DXGI 等需处理系统采集提示、受保护桌面、安全桌面、DRM/受保护内容与多显示器 DPI。 |
| Linux X11 | 【事实】xdotool 读取通常无 macOS 式授权；AT-SPI 依赖 a11y 总线。X11 本身缺乏应用级屏幕授权。 | 【建议】新增明显的采集中指示与停止控制；X11 不能提供强隔离，Wayland 应走桌面门户/PipeWire，而不是假设 x11grab 可用。 |
| Android | 【事实】`android-hud` 的 Manifest 仅声明网络、录音、通知、麦克风前台服务等权限，未声明屏幕采集所需的 MediaProjection 前台服务；全树检索也未发现 MediaProjection/MediaCodec/VirtualDisplay 实现。它主要是麦克风/HUD 端。[F042 S4-14] [F042 S51-55] | 【建议】若纳入手机，需 MediaProjection 用户同意、前台服务、通知、单应用/全屏选择及 Android 版本差异；不能把手机端当作已有屏幕源。 |

### 3.2 “不截屏”不等于“无隐私风险”

【事实】当前上下文仍可能包含：

- 窗口标题、应用名、进程名；
- 控件 `name`、`description`、`value`；
- Linux AT-SPI 路径的 `visibleTexts` 最多 60 条，每条文本可截断至 500 字符；
- 焦点/光标元素的矩形与鼠标位置；
- 控件树与窗口矩形。

AT-SPI 会读取非密码的文本类控件值，Windows/macOS 也有相应 value 字段。[F032 S202-264] [F034 S401-434] [F035 S267-283]

**【建议】** 这些文本进入 MCP 后可能被外部模型供应商处理；不能沿用“不上传截图，所以屏幕内容不外发”的宽泛承诺。另一套 MCP 工具描述中的 “nothing leaves the machine” 只能理解为该采集函数不主动发送图像，不能覆盖外部宿主随后把 JSON 文本发给模型的行为。[F020 S374-388] 应分别披露：

1. 本机读取了哪些字段；
2. 哪些返回给 MCP 宿主；
3. 哪些由宿主发送给模型；
4. 哪些进入审计、日志、导出或后端数据库；
5. 保留时长与删除方式。

### 3.3 已发现的具体隐私缺陷：`includeValues=false` 在 Linux 未完整生效

【事实】

- `CaptureOptions.include_values` 默认 true，Node 工具允许调用方传 `includeValues=false`。[F009 S231-237] [F025 S325-343]
- bridge 将 camelCase `includeValues` 转为 `include_values`。[F030 S795-809]
- Windows 与 macOS 解析时会按 `options.include_values` 清空 focused/节点 value。[F034 S418-420] [F035 S276-282]
- Linux `LinuxX11Provider.capture()` 虽接收 `opts`，但调用 `atspi.snapshot(cursor, max_nodes=..., max_depth=...)` 时没有传 `include_values`。[F033 S137-146]
- `AtspiReader.snapshot()` 没有该参数，`_convert()` 对所有非密码文本角色直接读取 value，并追加到 `visible_texts`。[F032 S75-81] [F032 S221-263]
- `ScreenContext.to_dict()` 又无条件输出 `visibleTexts`，并以 `include_value=True` 序列化整棵树。[F009 S319-340]

**【推断】** 在 Linux AT-SPI 可用时，仅设置 `includeValues=false` 很可能仍会在 `tree[*].value` 和 `visibleTexts` 中得到非密码控件文本。该结论是静态调用链推断，建议用真实 AT-SPI 应用做一次定向实测后修复；不能把这个开关当作已经验证的隐私保证。

**【建议】** 视频化之前先修该问题并增加跨平台契约测试：`includeValues=false` 必须同时覆盖 `tree.value`、focused/underCursor、`visibleTexts`、执行后 observed 字段、错误详情和审计。隐私档应分成 `metadata-only`、`no-values`、`full-tree`、`pixels-off`，且默认最小化。

### 3.4 审计脱敏不是完整的语义脱敏

【事实】Node/后端脱敏主要覆盖密钥、绝对路径和超长文本；它不能识别所有窗口标题、聊天内容、文档正文、邮箱、人名、验证码或业务敏感数据。[F045 S30-54] [F040 S38-85]

【建议】新增帧事件时不要把原始 title/text/value、base64、图像 OCR 文本或帧差内容塞进审计。审计只记录 `sessionId`、`streamId`、`frameSeq`、时间戳、字节数、区域数量、遮罩版本、哈希和丢弃原因；原文是否保留由独立、显式的数据策略决定。

---

## 4. 目标方案：视频流、变化像素与“非逐张截图”

### 4.1 先确定模型可消费的目标，而不是先选编码器

【建议】按模型能力分三档，不要假设存在通用的“连续视频直接进 LLM”：

| 档位 | 模型输入 | 适用与代价 |
|---|---|---|
| **A. 结构化优先（推荐默认）** | UI 树/可见文本 + 按需关键帧或局部截图 | 与现有 MCP 最兼容、token/隐私成本最低；适合按钮、表单、代码编辑器。 |
| **B. 事件驱动视觉** | 语义变化时发送关键帧、变化区域拼图或短 WebM/MP4 片段 | 适合图标、画布、视频、游戏等 UI 树缺失场景；仍是“观察事件”，不是无限视频流。 |
| **C. 连续视频** | 按供应商支持的视频编码/帧率/时长上传，或 WebRTC/实时流式视觉 API | 仅在模型明确支持时采用；需要单独的流会话、时间戳和成本控制。 |

**【建议】** “变化像素”在本地采集/传输层可用区域 diff 或视频 P 帧，但在模型边缘不能直接发送无参考帧的矩形。每个视觉事件必须能独立解码，或携带模型/解码器所需的参考链；否则丢一帧后后续全部不可用。

### 4.2 建议的目标数据面与控制面

```text
平台采集器（ScreenCaptureKit / Graphics Capture / PipeWire / X11 兜底）
  │ 原生帧 + captureTime + monotonicClock + display/windowId + DPI/坐标变换
  ▼
隐私过滤器（窗口/区域允许列表、安全桌面阻断、遮罩、光标策略）
  │ 遮罩后的帧；任何 OCR/diff 都只用过滤后数据
  ▼
帧分析器（场景切换、 tile diff、显著性、空闲检测、关键帧请求）
  ├────────────► UI 结构快照继续走现有 ScreenContext
  ▼
编码器/打包器（关键帧 + 变化 tile / 视频帧 / 局部 JPEG/WebP）
  ▼
有界队列与拥塞控制（latest-only、丢弃策略、关键帧优先、背压）
  ▼
独立二进制通道（WebSocket/WebRTC；控制仍走 JSON-RPC/MCP）
  ▼
会话时间轴与上下文快照（streamId、frameSeq、keyFrame、时钟映射）
  ▼
模型适配器（按供应商转 content parts、视频片段或抽帧；不支持则降级）
  ▼
模型/宿主规划 → 现有 action.preview/confirm/execute 安全闸门
```

【建议】控制面与数据面分离：

- 控制面：`screen.stream.start/stop/configure`、`screen.subscribe`、`screen.requestKeyframe`、`screen.context`、能力协商、权限状态。
- 数据面：二进制帧/分片、seq、关键帧标志、时间戳、区域、编码参数；不要把 base64 视频塞进现有 MCP 文本工具结果。
- 动作面：继续复用 `action.preview/confirm/execute/abort`，并把动作绑定到 `contextEpoch + frameSeq + fingerprint`，而不是只绑定窗口标题。

### 4.3 数据结构与协议改造清单

以下均为 **【建议】**，字段名可调整，语义必须保留。

#### A. 扩展 `ScreenFrame`

现状只有 `seq/capturedAt/width/height/bytesPerPixel/data`。[F017 S29-39]

```ts
interface ScreenFrameV2 {
  streamId: string;
  frameSeq: number;
  sourceId: string;             // display/window/monitor stable identity
  capturedAtMonotonicNs: bigint;
  capturedAtWallMs: number;     // 仅用于展示/关联，不用于排序
  width: number;
  height: number;
  pixelFormat: 'rgb24' | 'bgra' | 'nv12' | 'p010';
  colorSpace?: string;
  dpiScale: number;
  transform: { x: number; y: number; rotation: 0 | 90 | 180 | 270 };
  privacy: {
    policyVersion: string;
    maskedRegions: Rect[];      // 只传区域元数据；不传输被遮罩原像素
    captureScope: 'window' | 'region' | 'display';
  };
  keyFrame: boolean;
  epoch: number;                // 分辨率/显示器/权限/编码器重置时递增
}
```

#### B. 新增变化区域与编码单元

```ts
interface ScreenDelta {
  streamId: string;
  frameSeq: number;
  baseFrameSeq: number;
  kind: 'key' | 'tiles' | 'video';
  tiles: Array<{ x: number; y: number; width: number; height: number; hash: string }>;
  encoding: 'raw' | 'jpeg' | 'webp' | 'h264' | 'hevc' | 'vp9' | 'av1';
  payloadRef: string;           // 二进制帧 ID，不把大 payload 放 JSON
  payloadBytes: number;
  capturedAtMonotonicNs: bigint;
}
```

要求：

- tile hash 只用于变化检测，不能代替隐私遮罩；
- 关键帧可独立解码，P 帧丢失后显式请求 IDR；
- `baseFrameSeq` 必须属于同一 `epoch` 和分辨率；
- 分辨率/DPI/窗口变化时强制关键帧并使旧目标引用失效。

#### C. 扩展 `ScreenContext`

在现有 `capturedAt/fingerprint/degraded` 基础上增加：

```text
streamId?, frameSeq?, frameEpoch?, capturedAtMonotonicNs?,
captureScope?, displayId?, windowStableId?, coordinateSpace?,
privacyPolicyVersion?, maskedRegions?, visualEvidenceRef?,
uiTreeComplete?, valuesIncluded, permissions
```

`fingerprint()` 当前只哈希 app/window/focused/windowRect，不能发现同窗口内按钮、图标、画布或文本变化。[F009 S293-313] 建议保留旧指纹用于兼容，另增：

- `structureFingerprint`：现有语义；
- `visualEpoch`：关键帧/场景版本；
- `targetFingerprint`：目标 role/name/rect/enabled + frameSeq + epoch；
- `contextSetHash`：树版本与隐私策略版本。

#### D. skl/2 协议

【事实】新增现有保留帧属于协议扩展点，但主版本内“只做加法”；若改变安全关键帧语义或字段封闭规则，需要升版。[F036 S5-23]

建议：

1. `welcome.caps.screen` 增加 `windows/regions/maskedFrames/deltaTiles`，`vision` 增加 `codecs/maxFps/maxWidth/inputModes`。
2. 实现并登记 `screen.request`、`context.frame`，新增 `screen.stream.state`、`screen.keyframe.request`、`screen.privacy.changed`。
3. 二进制帧使用独立头部或独立端点；提高视频连接的 `maxBinaryFrameBytes`，不要沿用 5 KiB。
4. 控制消息仍保持小而有界；未知帧继续返回 `unsupported_frame`。
5. 手机/远端链路必须明确它只是转发编码后的屏幕，还是自己采集；不能把 `hello.caps` 自报当成真实能力，需以 `welcome` 交集和实际首帧验证。

#### E. MCP 与模型消息

【建议】

- 保留 `screen_context` 的文本兼容性，新增 `screen_frame_get`、`screen_region_get`、`screen_stream_status` 等显式工具；工具注解必须标为只读，但 `openWorldHint` 不能误判为“数据不出本机”。
- MCP 图像内容按规范使用 image content block（如 `type:'image', data:<base64>, mimeType:'image/png'`）时，也应限制为**单张关键帧/局部图**，并设置像素、字节、频率和宿主支持上限。
- 连续视频不要包装成多个巨大的 MCP 文本 JSON。若宿主只支持工具调用，采用“工具返回短证据引用/缩略图，模型按需取关键帧”的拉模式；引用必须有短时 TTL、会话绑定和访问审计。
- 后端 `normalize_messages` 需从 `content:string` 扩展为受支持的 content parts，并分别校验文本、图像、视频/帧引用；现有 32,000 字符限制不能用于限制图片字节。需增加独立的 `maxImageBytes/maxFrames/maxVideoSeconds`。
- OpenAI/Anthropic/本地模型适配器分别声明 `vision`、`video`、`maxImagePixels`、`maxVideoDuration` 能力；不支持时降级为 OCR/UI 树或明确报错，不能静默丢图后声称模型已看见。

### 4.4 分阶段实施清单、测试与回滚

以下排期以“先止血隐私与契约，再做按需视觉，最后才做连续视频”为原则。

#### 阶段 0：基线冻结与隐私前置（建议 0.5–1 个迭代）

**改动模块**

- `platform/wordspirit_platform/contracts.py`
- `platform/.../linux_x11.py`、`linux_atspi.py`、`win32.py`、`darwin.py`
- `node/src/tools.mjs`、`platform-service.mjs`、`security.mjs`、`audit.mjs`
- `mind2code/packages/mcp-server/src/context.ts`（若该包继续维护）
- 桌面发行清单：明确是否随包 Python platform；若不随包，不应暴露不可用工具。

**工作项**

1. 修复并实测 `includeValues=false`，统一 `visibleTexts` 与 tree value 的语义。
2. 为窗口标题、控件名/值、可见文本增加隐私级别；提供 `metadata-only/no-values/full-tree`。
3. 明确 M1、独立 Node、mind2code MCP、桌面壳四者的打包和默认能力，消除“代码存在即产品可用”的误判。
4. 审计事件只记字段数量/哈希/降级原因；增加敏感样本不进日志的回归测试。
5. 对外部 MCP 宿主文档明确：工具结果可能离开本机进入模型供应商。

**验收**

- 三平台 fixture + Linux 真实 AT-SPI 应用验证：`includeValues=false` 时所有返回路径无 value/visibleValues。
- 密码框、黑名单应用、敏感窗口、长标题、恶意 `<untrusted>` 文本用例通过。
- 审计/导出不包含测试明文 secret；失败时 fail-closed。
- 桌面安装包实际 tools/list 与声明一致。

**回滚判据**

- 任何敏感字段仍可通过组合参数泄露；或合法 UI 自动化因过度裁剪大面积失效且无法通过配置恢复。先回滚默认档位到 `metadata-only`，再回滚单个 provider。

#### 阶段 1：统一时钟、能力协商与按需关键帧（建议 1–2 个迭代）

**改动模块**

- `mind2code/packages/acquisition/src/video/*`
- `mind2code/apps/desktop/src/main/platform/ScreenFrameCapture.ts`
- `platform/wordspirit_platform/contracts.py` 与各平台 provider
- `node/src/platform.mjs`、`tools.mjs`、`service.mjs`
- `skl2/src/caps.mjs`、`SPEC.md`、schema/registry
- 新增平台采集实现：优先原生 API，而非继续依赖通用 ffmpeg 桌面采集。

**工作项**

1. 将 raw source 与 `ScreenStream` 接入一个明确的宿主运行时，但只开放 `grabKeyFrame()`，不默认连续上传。
2. 统一 monotonic/wall clock、frameSeq、epoch、display/window、DPI 和坐标变换；替换“收满 Buffer 才 `Date.now()`”作为采集时间的做法。
3. 采集后立即做隐私遮罩，再进入 diff/OCR/编码/缓存；未遮罩帧不得落盘或出进程。
4. 先输出 JPEG/WebP/PNG 局部关键帧；默认 1–2 fps、按需触发，限制最长边、字节数和队列深度。
5. 增加 `screen.getVisualContext`，把同一时刻的 UI 树、frameSeq、坐标空间和关键帧绑定返回。
6. 模型不支持视觉时只允许 UI 文本/OCR 摘要，并显式标注“未发送像素”。

**验收**

- 时间戳误差、丢帧、分辨率变化、显示器热插拔、DPI 变化、窗口移动均有测试。
- 关键帧可独立解码；隐私区域在编码产物中不可恢复（不是只在 JSON 中隐藏坐标）。
- 空闲桌面平均上传接近 0；单次关键帧有明确字节上限。
- 动作前复核能识别“同标题但画面/控件已变”的场景。

**回滚判据**

- 出现未遮罩像素离开采集进程、坐标错位导致误点、内存持续增长、或采集导致前台应用明显卡顿；立即关闭视觉 feature flag，保留 UI 树链路。

#### 阶段 2：变化区域、增量编码与背压（建议 1–2 个迭代）

**改动模块**

- 新增 `privacy/`、`diff/`、`encoder/`、`transport/`、`timeline/` 模块。
- `node/src/ws.mjs` 或新增独立数据面服务；不把二进制视频混入现有 JSON RPC 文本帧。
- `skl2` 二进制帧/能力位与 `maxBinaryFrameBytes`。
- 模型适配器与后端 content-part schema。

**工作项**

1. 先做 **tile 级变化检测 + 局部 JPEG/WebP**，再考虑视频 P 帧；对光标闪烁、动画、视频播放设置不同策略。
2. 采用“关键帧周期上限 + 场景切换 IDR + 丢帧请求关键帧”，限制参考链长度。
3. 有界队列采用 latest-frame/关键帧优先，禁止无界排队；设置高水位、编码超时、最大延迟和断流重连。
4. 上传统计：采集 fps、编码 fps、发送 fps、丢弃原因、端到端延迟、关键帧字节、码率、CPU/GPU/内存。
5. 时间戳与 ASR/动作事件进入同一会话时间轴；以 monotonic clock 对齐，不用 wall time 直接排序。
6. 视觉证据与 action preview 绑定；过期帧不能用于证明“当前屏幕”。

**验收**

- 静态屏幕只发关键帧/心跳；局部变化只发变化 tile；全屏滚动/视频有码率与延迟上限。
- 人为丢包、断网、慢消费者、编码器崩溃、分辨率切换后能恢复，且不会让旧 P 帧污染新 epoch。
- 1 小时 soak 无内存/FD/子进程泄漏；动作确认仍在原 TTL 内，过期视觉证据不能放行执行。
- 弱网下优先保证停止/确认/中止控制消息，视频数据面不得阻塞控制面。

**回滚判据**

- P 帧花屏无法在限定时间恢复、端到端延迟持续超过动作 TTL、CPU/内存超预算、或控制消息被视频饿死。退回阶段 1 的按需关键帧。

#### 阶段 3：连续视频与模型原生流（仅在模型能力明确后）

**改动模块**

- 模型供应商适配、实时传输（WebRTC 或供应商要求的流式协议）、会话计费/配额。
- 平台 GPU 编码、硬件辅助采集、多显示器与音频同步。
- 策略引擎：连续观察中的敏感事件、自动暂停、用户遮挡/切屏、紧急停止。

**工作项**

1. 先做供应商兼容性矩阵：是否接受图片序列、视频容器、实时 RTP/WebRTC；最大分辨率/fps/时长；是否支持工具调用与视频同轮。
2. 采用短会话、显式开始/停止、默认空闲降帧；不要让屏幕流在后台永久运行。
3. 建立“流事件→模型上下文→动作提议”的可追溯时间线；模型看到的帧必须能映射到具体 `frameSeq`。
4. 连续视频期间仍逐动作预览/确认；高风险动作不因“模型一直在看”而自动获批。
5. 增加费用上限、token/帧预算、云端保留披露与区域/供应商限制。

**验收**

- 真实模型端到端验证：引用某帧中的按钮/文字时，能正确对应 frameSeq 和屏幕坐标。
- 模型断流、限流、拒绝视频、上下文超限、供应商不支持时自动降级且 UI 明确提示。
- 隐私遮罩、停止采集、切换窗口、锁屏、安全桌面在 1 个帧间隔内生效；云端是否缓存由供应商合同/配置核实。

**回滚判据**

- 模型不支持或成本不可控；视频带来的收益不高于关键帧 + UI 树；时间戳错配导致误操作；供应商数据保留不满足隐私要求。关闭连续流，回到事件驱动视觉。

### 4.5 风险登记与控制

| 风险 | 触发原因 | 影响 | 控制/验收 |
|---|---|---|---|
| **CPU/GPU 与内存带宽** | raw 720p60 RGB24 约 165.9 MB/s；1080p60 RGB24 约 298.6 MB/s；4K 更高。复制、diff、遮罩和编码会再放大。 | 风扇、耗电、卡顿、GC、延迟；ffmpeg/Node 缓冲堆积。 | 采集后零拷贝/GPU 转换；默认 5–10 fps 或事件触发；硬编/缩放；有界 Buffer 池；实测 CPU/RSS/端到端延迟。以上带宽为按格式计算，不是 benchmark。 |
| **带宽与弱网** | 全屏变化、高 fps、P 帧参考链、base64 膨胀约 33%。 | 队列积压、控制消息延迟、费用上升。 | 不直接发 raw/base64；区域 tile、关键帧优先、码率上限、降分辨率/fps、独立控制通道、断流请求 IDR。 |
| **时间戳对齐** | 当前 `Date.now()` 在收满帧后生成；音频、ASR、窗口事件和动作各有自己的时钟。 | 模型把旧画面当当前状态；点击漂移、误确认。 | monotonic 采集时钟 + wall clock 映射；统一 session timeline；frameSeq/epoch；动作前重新取帧并校验新鲜度、指纹和目标。 |
| **隐私遮罩遗漏** | 遮罩只在 UI 层或只遮挡 JSON；安全桌面/通知/其他显示器/剪贴板/标题/OCR 未覆盖。 | 密码、聊天、文档、验证码泄露。 | 在像素进入任何编码/OCR/缓存/网络前遮罩；默认单窗口/区域；锁屏/安全桌面停采；对最终编码帧做自动化反向检测与人工抽查。 |
| **文本隐私被低估** | 不截图但采集 value/visibleTexts/title；`includeValues=false` 又未在 Linux 完整生效。 | 结构化敏感信息外发。 | 先修阶段 0；隐私分档、字段级 allowlist、敏感应用/密码框/黑名单、最小节点数；审计不存原文。 |
| **跨平台坐标/DPI/权限** | X11/Wayland、Windows UIPI/DPI、macOS AX/SCK、窗口旋转与多屏坐标不同。 | 模型指错控件；点击到错误窗口；权限误判。 | 统一逻辑/物理坐标与 display transform；每平台黄金样本；权限状态机；Wayland 用 Portal/PipeWire；不支持时显式降级。 |
| **增量帧状态损坏** | 丢包、乱序、分辨率切换、编码器重置、参考帧丢失。 | 花屏、后续帧不可解码、模型误判。 | epoch + baseFrameSeq + IDR；关键帧周期；NACK/关键帧请求；新分辨率强制关键帧；禁止跨 epoch 引用。 |
| **模型能力错配** | 模型只收字符串或图片，不收视频；content part schema 不兼容；视频与工具调用不能同轮。 | 静默丢图、请求 400、成本上升或错误规划。 | capability negotiation；供应商矩阵；不支持就降级；错误显式化；用真实请求验证，而非只验证 HTTP 200。 |
| **安全确认被削弱** | 视频使 Agent “持续观察”，但预览/票据仍基于旧指纹；旧帧被复用。 | 批准 A 屏幕后在 B 屏幕执行。 | 动作绑定最新 frameSeq/contextEpoch/target；TTL 与新鲜度双门槛；执行前复核；abort 优先；视频权限不等于动作权限。 |
| **审计与数据保留失控** | 把 base64、OCR 文本、帧哈希以外的证据写入日志；云端/浏览器缓存视频。 | 二次泄露、磁盘膨胀、无法删除。 | 帧不进哈希链正文；短期内存 TTL；引用授权；日志白名单；保留/删除策略；供应商保留核查。 |
| **范围与部署碎片化** | 桌面壳未打包 Python platform；M1、独立 Node、mind2code 三套实现。 | 修改了错误副本；版本行为不一致。 | 先确定唯一屏幕契约与打包边界；共享类型/schema；vendor 副本同步检查；安装包 tools/list 与端到端验收。 |

### 4.6 建议的默认预算（【建议】，需实测调整）

| 参数 | 初始建议 | 理由 |
|---|---:|---|
| 闲置时上传 fps | 0（仅关键帧/心跳） | 无变化不消耗模型与带宽 |
| 活跃观察 fps | 2–5 | 足够捕捉大多数菜单/表单变化，不等于 60 fps 视频 |
| 连续视频上限 | 仅用户显式开始，5–10 fps、短时会话 | 兼顾成本、隐私与模型限制 |
| 单关键帧最长边 | 1280 px 或按模型限制更低 | 控制 token 与上传字节；局部区域优先原分辨率 |
| 单帧字节 | 256–512 KiB 关键帧上限，超出再降质/切 tile | 避免绕过现有 JSON/WS 限制；最终由实测与模型限制决定 |
| 最大端到端帧龄 | 动作决策前 ≤300–500 ms；超过则重新取帧 | 必须短于预览/确认 TTL，但不能替代执行前复核 |
| 队列 | 仅保留最新关键帧 + 少量待发 tile；有界字节数 | 防止弱网积压；控制流优先 |
| 预览 TTL | 保持 15 s 或缩短，不因为视频化延长 | 视频不证明目标未变化 |

---

## 5. 建议先做与不建议做的事

### 5.1 先做

1. **修 `includeValues=false` 与文本隐私分档**；这是当前已可定位的问题。
2. **统一三套屏幕实现的边界与发行打包**，明确哪个产品到底提供哪些工具。
3. **把“屏幕文本进入模型”的宿主编排画清并补齐 trace**：至少记录 `toolCallId/contextHash/sessionId`，但不记录敏感原文。
4. **做按需关键帧 + UI 树的融合**，优先解决“这个按钮/图标在哪”，而不是直接上连续视频。
5. **定义统一帧时钟、epoch、坐标空间和视觉证据引用**，为以后视频化留下正确接口。

### 5.2 暂不建议

- 直接把 `FfmpegScreenFrameSource` 的 raw Buffer 接到 WebSocket/MCP；
- 用 base64 将全屏帧塞入现有 `screen_context` JSON；
- 在没有隐私遮罩和模型能力矩阵前做 60 fps 全屏连续上传；
- 用画面变化替代现有动作指纹、预览和确认；
- 把“有 ScreenStream 类”“skl/2 有 vision 能力位”写成“已支持视频输入”。

---

## 6. 待实机与外部确认清单

1. **【待实测】Linux AT-SPI**：`includeValues=false` 时 tree/visibleTexts 的实际返回；不同 GTK/Qt/Electron 应用的密码标记完整性。
2. **【待实测】Windows/macOS**：UIA/AX 的字段、权限、DPI、安全桌面与目标变化检测；当前仅有代码级证据。
3. **【待实测】Wayland**：Portal/PipeWire 可用性与 XWayland 限制；不能沿用 X11 结论。
4. **【待实测】桌面安装包**：目标 AppImage/安装包是否包含 Python、平台 sidecar、ffmpeg 与 acquisition；本报告只证明 git 基线和打包清单，不证明所有外部候选产物。
5. **【待确认】MCP 宿主**：是否自动把工具结果发给模型、是否保存会话、是否支持 image/video content blocks、是否会把工具结果发送到云端。
6. **【待实测】模型供应商**：视觉/视频输入格式、限制、计费、数据保留与工具调用兼容性。
7. **【待实测】性能**：真实采集/ diff /编码/上传的 CPU、GPU、RSS、带宽、端到端延迟和热损耗；本报告没有运行这些基准。

---

## 7. 证据索引

### 7.1 报告内源码快照

| 编号 | 文件 |
|---|---|
| F001 | [.trae/specs/spec.md](evidence/.trae/specs/spec.md) |
| F002 | [backend/app/api.py](evidence/backend/app/api.py) |
| F003 | [backend/app/model_gateway.py](evidence/backend/app/model_gateway.py) |
| F004 | [backend/app/config.py](evidence/backend/app/config.py) |
| F005 | [desktop-shell/package.json](evidence/desktop-shell/package.json) |
| F006 | [desktop-shell/src/paths.mjs](evidence/desktop-shell/src/paths.mjs) |
| F007 | [desktop-shell/src/runtime-prepare.mjs](evidence/desktop-shell/src/runtime-prepare.mjs) |
| F008 | [m1/package.json](evidence/m1/package.json) |
| F009 | [platform/wordspirit_platform/contracts.py](evidence/platform/wordspirit_platform/contracts.py) |
| F010 | [node/src/llm-mock.mjs](evidence/node/src/llm-mock.mjs) |
| F011 | [node/src/session.mjs](evidence/node/src/session.mjs) |
| F012 | [m1/src/runner.mjs](evidence/m1/src/runner.mjs) |
| F013 | [m1/src/server.mjs](evidence/m1/src/server.mjs) |
| F014 | [m1/vendor/node-bridge/src/tools.mjs](evidence/m1/vendor/node-bridge/src/tools.mjs) |
| F015 | [m1/vendor/node-bridge/src/service.mjs](evidence/m1/vendor/node-bridge/src/service.mjs) |
| F016 | [mind2code/apps/desktop/src/main/platform/ScreenFrameCapture.ts](evidence/mind2code/apps/desktop/src/main/platform/ScreenFrameCapture.ts) |
| F017 | [mind2code/packages/acquisition/src/video/screen-stream.ts](evidence/mind2code/packages/acquisition/src/video/screen-stream.ts) |
| F018 | [mind2code/packages/mcp-server/src/context.ts](evidence/mind2code/packages/mcp-server/src/context.ts) |
| F019 | [mind2code/packages/mcp-server/src/index.ts](evidence/mind2code/packages/mcp-server/src/index.ts) |
| F020 | [mind2code/packages/mcp-server/src/server.ts](evidence/mind2code/packages/mcp-server/src/server.ts) |
| F021 | [node/src/platform.mjs](evidence/node/src/platform.mjs) |
| F022 | [node/src/audit.mjs](evidence/node/src/audit.mjs) |
| F023 | [node/src/platform-service.mjs](evidence/node/src/platform-service.mjs) |
| F024 | [node/README.md](evidence/node/README.md)（说明性文档，辅助证据） |
| F025 | [node/src/tools.mjs](evidence/node/src/tools.mjs) |
| F026 | [node/src/service.mjs](evidence/node/src/service.mjs) |
| F027 | [node/src/server.mjs](evidence/node/src/server.mjs) |
| F028 | [node/src/ws.mjs](evidence/node/src/ws.mjs) |
| F029 | [mind2code/packages/agent-adapters/src/adapters/openai.ts](evidence/mind2code/packages/agent-adapters/src/adapters/openai.ts) |
| F030 | [platform/wordspirit_platform/bridge.py](evidence/platform/wordspirit_platform/bridge.py) |
| F031 | [platform/wordspirit_platform/execution.py](evidence/platform/wordspirit_platform/execution.py) |
| F032 | [platform/wordspirit_platform/platforms/linux_atspi.py](evidence/platform/wordspirit_platform/platforms/linux_atspi.py) |
| F033 | [platform/wordspirit_platform/platforms/linux_x11.py](evidence/platform/wordspirit_platform/platforms/linux_x11.py) |
| F034 | [platform/wordspirit_platform/platforms/win32.py](evidence/platform/wordspirit_platform/platforms/win32.py) |
| F035 | [platform/wordspirit_platform/platforms/darwin.py](evidence/platform/wordspirit_platform/platforms/darwin.py) |
| F036 | [skl2/SPEC.md](evidence/skl2/SPEC.md) |
| F037 | [skl2/src/caps.mjs](evidence/skl2/src/caps.mjs) |
| F038 | [platform/docs/CAPABILITY-MATRIX.md](evidence/platform/docs/CAPABILITY-MATRIX.md) |
| F039 | [mind2code/apps/desktop/package.json](evidence/mind2code/apps/desktop/package.json) |
| F040 | [backend/app/redact.py](evidence/backend/app/redact.py) |
| F041 | [desktop-shell/src/gateway.mjs](evidence/desktop-shell/src/gateway.mjs) |
| F042 | [android-hud/app/src/main/AndroidManifest.xml](evidence/android-hud/app/src/main/AndroidManifest.xml) |
| F043 | [m1/src/exporter.mjs](evidence/m1/src/exporter.mjs) |
| F044 | [node/bin/mcp-stdio.mjs](evidence/node/bin/mcp-stdio.mjs) |
| F045 | [node/src/security.mjs](evidence/node/src/security.mjs) |

> 每个编号对应一个固定提交中的文件；行号针对该快照。完整文件哈希以 [manifest.json](evidence/manifest.json) 为准。

### 7.2 链路图

- 可交互 HTML：[WordSpirit 屏幕输入现状架构图](wordspirit-screen-input.html)
- 图中每个主要节点带固定提交的源码引用；自动校验（schema、布局、source provenance、真实浏览器检查）已通过，并完成桌面首屏截图人工抽查；未逐屏检查所有交互状态。
- 图聚焦屏幕输入与未接通的像素模块，不展开 ASR、动作执行器和后端数据库的全部细节。
