
# cursor-swarm-agent

[![M8ven Score](https://m8ven.ai/badge/mcp/xlly001-cursor-swarm-agent-u3gfuy?v=70b393c5656cf8927734c2b2fd65d5b5)](https://m8ven.ai/mcp/xlly001-cursor-swarm-agent-u3gfuy?s=readme)

**让 AI 在网页上"亲手"打字、画框、改样式。** 本地优先的原型：外部脚本 / CLI / AI 代理把一组编辑操作投递给本地服务，页面里的一群虚拟光标在**真实 DOM** 上逐字重放——不是录屏，也不是视频回放。

![demo](docs/assets/demo.gif)<img width="380" height="676" alt="demo" src="https://github.com/user-attachments/assets/5700f202-c0a7-45b1-a9df-28e82ec43247" />

> 演示：12 只光标**同时**改写页面的每一层——大标题、副标题、工具条、四张卡片的内外节点，连 3D 立方体也由一只光标按住旋转、改色。每一波正好 12 个编辑单位、对 12 只光标，一轮换一轮；每个字都是光标逐字敲进去的，每条样式都是 900ms 补间，没有一次性替换（20s，5.4MB）。录制命令：`npm run demo:layers`。

## 给其他人用

**没有发到 npm registry**（发布要求 2FA，本账号满足不了），所以分发走 Release 里的 tarball：
[**Releases → v0.1.0 → cursor-swarm-agent-0.1.0.tgz**](https://github.com/xlly001/cursor-swarm-agent/releases/latest)。
下载后：

```bash
npm i -g ./cursor-swarm-agent-0.1.0.tgz    # 装上得到 cursor-swarm / cursor-swarm-mcp 两个命令
cursor-swarm serve                          # 起服务 + 自带 playground，打印页面地址
```

不想装全局，从源码目录直接跑也行（GitHub 和 Gitee 两份镜像都可以）：

```bash
git clone https://github.com/xlly001/cursor-swarm-agent.git   # 或 https://gitee.com/xllyxx/cursor-swarm-publish.git
cd cursor-swarm-agent && npm ci && npm run build:pkg
node bin/cursor-swarm.mjs serve
```

`serve` 会打印一个页面地址（默认 `http://127.0.0.1:4587/`）。**页面打开后光标才有地方落脚**——
没连页面时每个 op 都老实返回 `broadcast: false`，不会假装成功。

### 接进 agent：只用 stdio MCP

支持 MCP 的客户端（Claude Code / Cursor / TRAE / VS Code / Codex，以及任何能起子进程的
agent）都走同一条路：把 `cursor-swarm-mcp` 配成 stdio server。

```bash
cursor-swarm init              # 自动写 .mcp.json / .cursor / .trae / .vscode（幂等，不动已有条目）
cursor-swarm init --global     # 写 cursor-swarm-mcp 命令，配置可以提交进仓库
```

手写的等价配置：

```json
{
  "mcpServers": {
    "cursor-swarm": {
      "type": "stdio",
      "command": "cursor-swarm-mcp",
      "env": { "SWARM_SERVER": "http://127.0.0.1:4587" }
    }
  }
}
```

VS Code 的顶层键是 `servers` 而不是 `mcpServers`；Codex 写在 `~/.codex/config.toml` 的
`[mcp_servers.cursor-swarm]`。逐家写法见 [`docs/install.md`](docs/install.md)。

自检：`cursor-swarm doctor`（服务在不在、页面连没连）。

> **关于 DSH**：DeepSeek Harness 的插件必须从 npm 安装，而 npm 这条路目前走不通，所以本项目
> 不做 DSH 插件接入。插件源码保留在 [`packages/dsh-cursor-swarm`](packages/dsh-cursor-swarm/README.md)，
> 谁的环境能发 npm 可以直接接着用；现阶段所有 agent 一律走上面的 stdio MCP 或 CLI。

## 核心能力

- **实时编辑**：`text` / `style` / `create` / `delete` / `move` / `reorder` 六种操作，覆盖改写、重排、增删与样式；文字按字符逐个键入，结构变化带描边、FLIP 补位和邻居位移补偿。
- **群体光标**：光标池按积压与滚动速度在 8–48 之间伸缩；调度器按"最小评分 + 结构锁 + 依赖"派活，同一父节点的结构性编辑不会互相踩踏。每个光标有名字、颜色、七种形状和动作副标签。
- **48 光标性能**：`test/polish.e2e.mjs` 实测峰值 64 光标 / 20 并发、160/160 任务完成；空闲帧均值约 15.95ms、末值 14.61ms（把亚像素落位改为整像素后 48 光标帧回到 ~11.5ms）。
- **Vue + React**：`test/fixtures/vue-app`、`test/fixtures/react-app` 两套真实夹具；Vite 插件在 HMR 前等待光标播完同一批编辑（`batch:done` 门闩），避免"先闪一下，再重放"。
- **DOM → 运行时桥**：Three.js 相机、网格旋转、WebGL 材质、canvas 图表这些不在 DOM 里的东西也能被光标驱动。页面注册一次 `window.cursorSwarmBridge.register({ 目标: { element, set, get?, call? } })`，之后 `swarm_bridge` / `cursor-swarm bridge` 就让光标飞过去按住、数值逐帧补间；渲染器仍然只被页面代码触碰。契约见 [`docs/bridge.md`](docs/bridge.md)。
- **多种接入**：HTTP `POST /apply`（最简）、CLI（`cursor-swarm …`）、stdio MCP（9 个工具，每个都带 `readOnly` / `destructive` / `idempotent` / `openWorld` 四个注解，宿主可在调用前据此提示）、流式 SDK（`sdk/stream-producer.ts`，manifest/block/commit + 背压）、Vite 插件。

## 30 秒快速开始

前置：Node.js ≥ 20、已 `npm install`。以下命令都在本仓库根目录执行，端口用 4588（服务）/ 5188（页面），与根演示页错开。

```powershell
npm install

# 终端 A：本地服务
$env:SWARM_PORT = "4588"; npm run server

# 终端 B：最小示例页（含光标层与 HUD）
node node_modules/vite/bin/vite.js --config examples/basic/vite.config.ts

# 终端 C：投递 text / style / create 三个操作
$env:SWARM_SERVER = "http://127.0.0.1:4588"; node examples/basic/run.mjs
```

打开 <http://127.0.0.1:5188>，再跑终端 C：标题被逐字改写、徽章变色、网格前插入一张新卡片，脚本打印 3 个 `batchId`。细节与常见问题见 [`examples/basic/README.md`](examples/basic/README.md)。

**完整演示页**（更丰富的工作面、标尺、参考线、HUD）：

```powershell
npm run dev          # 一个进程同时起本地服务 + 演示页，终端会打印两条 URL
npm run swarm -- demo   # 另开终端，投递一组演示操作
```

**Three.js 3D 演示**（光标飞进画布，直接拧 Three.js 的属性）：

![threejs demo](docs/assets/threejs-demo.gif)

```powershell
node scripts/threejs-demo.mjs
```

脚本会起独立服务（4592）与页面（5192），执行约 6 秒编辑时间线并录成 GIF（800×500 / 6fps / 2.1MB）。四批任务、每批三四只光标同时在动：前两批是 DOM 打字与**内置 bridge** 并行——光标飞到画布上按住，环形结旋转 540°、相机环绕 48°、材质换成粉色，再 `call reset()` 交还场景，最后改回绿色。数值在页面自己的 `set()` 回调里逐帧写入，**渲染器始终只被页面代码触碰**——契约见 [`docs/bridge.md`](docs/bridge.md)。

**鹈鹕骑自行车**（真实骑行场景的压力测试）：

```powershell
npm run demo:pelican     # 服务 4593 / 页面 5193，投递 8 步编辑
npm run test:pelican     # 无头自检 7 项 + 截图到 demo/pelican-bike/shots/
```

一只用基础几何体拼出来的鹈鹕真的在蹬车：曲柄相位同时驱动车轮转速、左右踏板位置、双腿的两段 IK 与地面滚动。光标改 `--speed` 它就加速，改 `--accent` 车架换色，改 `--plume` 换羽毛——但它依然碰不到任何 mesh。细节见 [`demo/pelican-bike/README.md`](demo/pelican-bike/README.md)。

**3D 建模：光标数由代码量决定**

![modeler demo](docs/assets/threejs-modeler-demo.gif)

光标在右侧场景图里逐行写“场景代码”（每行算 8 行代码量），页面把每一行编译成一个 Three.js 网格；代码量 8 → 48 → 96 行时，光标池从 9 → 16 → 24。光标改 `--x / --scale / --rot / --color`，网格会平滑移动、缩放、旋转、换色；删除一行，网格消失。运行：

```powershell
npm run demo:modeler
```

**实时网站建设录屏**（35 秒 / 1280×720 / MP4）：

[▶ 看录屏](docs/assets/site-builder-demo.mp4)

![site builder poster](docs/assets/site-builder-poster.png)

从空画板开始，光标逐段创建 nav / hero / logos / features / CTA / footer；右侧代码量 81 行，光标 21 个。运行：

```powershell
npm run demo:site
```

## 给别人用 / 接入其他 AI 工具

- **MCP（通用）**：`node mcp/server.mjs`，9 个工具；Claude Code / Cursor / TRAE / Codex 的配置见 [`docs/distribution.md`](docs/distribution.md)。
- **没有 MCP**：CLI `npm run swarm -- ...`，或直接 `POST /apply`；函数调用 schema 在 [`examples/function-schema.json`](examples/function-schema.json)。
- **有插件生态**：插件只做“启动服务 + 注册 MCP + 工具说明”的薄包装，不重写动画逻辑。
- **让 agent 自动用**：把 [`AGENTS.md`](AGENTS.md) 和 [`docs/agent-onboarding-prompt.md`](docs/agent-onboarding-prompt.md) 给它；`cursor-swarm init` 写 TRAE / Cursor / Claude Code / VS Code 的 MCP 配置，`cursor-swarm serve` 起 playground，之后每次网页设计自动走光标层。
- **分发**：源码 [`GitHub / xlly001`](https://github.com/xlly001/cursor-swarm-agent) 或 [`Gitee / xllyxx`](https://gitee.com/xllyxx/cursor-swarm-publish)（`git clone` + `npm install` + `npm run dev`）；npm 尚未发布，当前用源码或 Release tarball，源码命令 `node bin/cursor-swarm.mjs serve | mcp | init | doctor`。

社区投稿（TRAE 原帖 / 小红书 / 抖音）的规则、真实素材和草稿在 [`docs/community/`](docs/community/)。

## 架构

```
 源码 (HTML / Vue / TSX / JSX)
        │  Vite 插件：watch → 注入 data-sw-id → 计算 diff → POST /vite-ops
        ▼
 ┌───────────────────────────────┐
 │  本地服务 (Node http + ws)     │  /health  /apply  /vite-ops
 │  normalize → batch → 广播      │  WS /ws（页面 + Vite 插件）
 │  流式服务（manifest/commit）    │  WS /stream（生产者，带背压）
 └───────────────────────────────┘
        │  batch 消息
        ▼
 页面 overlay：调度器 → 光标池 → text/style/structure 动画 → HUD / 音效
        ▲
        └── 外部写入：CLI · 脚本 · StreamProducer · （可封装的 MCP 工具）
```

一次编辑的生命周期：插件把源码前后版本差成 `ops` → 服务补 `id/order/deps` 并广播 → 页面按依赖与结构锁排队 → 光标飞向目标、选中、执行 → 每个任务 `done` 后页面回报 `client:batch-done` → 插件才放行 HMR。

## 命令

| 命令 | 作用 |
| --- | --- |
| `npm run dev` | 同时启动本地服务与演示页（已占用则复用服务） |
| `npm run server` | 只启动本地服务（端口由 `SWARM_PORT` 决定，默认值见根 `vite.config.ts` 的注入地址；`SWARM_HOST` 默认 127.0.0.1） |
| `npm run swarm -- health` | 查询服务状态（`SWARM_SERVER` 指定地址） |
| `npm run swarm -- text --selector "#hero-title" --text "..."` | 逐字改写 |
| `npm run swarm -- style --selector "#swatch" --prop background --value "#f472b6"` | 改样式 |
| `npm run swarm -- card --parent "#grid" --title "..." --body "..."` | 插入卡片 |
| `npm run swarm -- delete / move / reorder ...` | 删除 / 移动 / 重排 |
| `npm run swarm -- demo` | 投递一组演示操作 |
| `npm run swarm -- file --file index.html --before-file old.html --after-file new.html` | 用源码 diff 生成 ops |
| `npm run build` | `tsc --noEmit` + 演示页构建 + 发布产物（`vite build` 会清空 `dist/`，所以收尾必须再跑一次 `build:pkg`，否则打出来的包里没有 `dist/server.mjs`） |
| `npm run build:pkg` | 只构建发布产物（`dist/server.mjs`、`dist/overlay.js`、`dist/vite-plugin.mjs`） |
| `npm run test:pkg` | 发布产物冒烟（无 Vite，真实浏览器）；`CURSOR_SWARM_SKIP_BROWSER=1` 只跑 HTTP 半边 |
| `npm run test:dsh` | 打包核心包 → 装进 DSH 插件 → 真实 Cordis 内核跑 16 项断言 |
| `npm run test:source` | 源码 diff / 操作生成单测（无需服务） |
| `npm run test:mcp` | MCP 契约探针：真实 stdio 服务，校验 9 个工具与四个布尔注解、`swarm_text` 的批次进了 `/health`（端口 4587，不需要浏览器） |
| `npm run test:e2e` | 浏览器端到端（需服务 + 页面已启动） |
| `npm run test:swarm` | 48 光标规模与调度 |
| `npm run test:vue` / `npm run test:react` | 两套框架夹具的端到端 |
| `npm run test:polish` | 帧预算、标尺、音量、64 光标压力 |
| `npm run stream:demo` | 流式协议演示（`test:stream` 为对应测试） |

端口都可用环境变量覆盖：服务 `SWARM_PORT`，CLI `SWARM_SERVER`，示例页 `EXAMPLE_PORT` / `SWARM_SERVER_URL` / `SWARM_WS_URL`。

## 截图

| 48 光标调度 | 参考线与选区信息卡 |
| --- | --- |
| ![swarm](docs/assets/screenshots/swarm-48.png) | ![guides](docs/assets/screenshots/guides-selection.png) |

| 手感与文字细节 | 收尾（标尺 / 音量 / 帧预算） |
| --- | --- |
| ![feel](docs/assets/screenshots/feel-text.png) | ![polish](docs/assets/screenshots/polish-budget.png) |

以上都来自真实运行的验收套件截图；`npm run test:swarm`、`npm run test:polish` 会在本地重新生成同样的画面。

## 已知限制

- **iframe / object / embed 内部不支持**：目标在另一个文档里，光标无法进入；页面显示"不支持的目标"并继续后续任务。
- **Shadow DOM 不遍历**：只按 `querySelector` 在主文档树里找目标；组件库把内容封在 `shadowRoot` 时选不中。
- **只编辑 DOM**：canvas、视频画面、图片像素内容不在能力范围内；跨域 iframe 同样不可达。
- **监听范围有限**：Vite 插件只监听 `.html/.vue/.tsx/.jsx`；其他文件用 `file` 命令或 HTTP 投递。
- **单机、无持久化**：服务只监听 127.0.0.1、批次在内存里，无鉴权、无历史存储、无多用户隔离；刷新页面即丢失回放状态。
- **MCP / CLI 都只是投递层**：`cursor-swarm-mcp`（stdio，9 个工具）和 `cursor-swarm …`
  命令最终都走同一套 payload 投给本地服务；真正的动画仍在浏览器里。各客户端配置见
  `docs/install.md`。
- **动画即状态**：暂停/隐藏只保证"整段动画"边界安全，不能在任意帧中断；极端拥挤时（>33 光标同屏）仍会有重叠。
- **演示 GIF**：380×676、8fps、20s，12 只光标、每波 12 个编辑单位（含 `#scene` 的 CSS 3D 立方体），为控制体积做过缩放，细节以实际运行为准。
- **演示循环**：`cursor-swarm demo --loop` 会一波接一波地投递任务（每波正好覆盖一小批层，单位数=光标数），
  下一波在上一波尾巴还在落地时补进来，所以没有光标闲着；页面加 `?agents=12` 可把光标数量钉死在这一页能并行的层数上。

## 目录结构

```
cursor-swarm-agent/
├── bin/              # cursor-swarm 可执行入口（serve / mcp / init / doctor / ops）
├── cli/              # swarm.ts 命令行；ops.mjs 是唯一知道 op 线上格式的地方
├── client/           # 页面内 overlay：光标、调度、文字/结构/样式动画、HUD、音效
├── server/           # 本地 HTTP + WS 服务、规范化、流式协议、playground 托管
├── static/           # 服务自带的 playground 页面（不依赖 Vite）
├── shared/           # 线上协议类型、源码 diff、节点 id
├── plugin/           # Vite 插件：watch、注入 data-sw-id、HMR 门闩
├── sdk/              # StreamProducer（流式提交 + 背压）
├── mcp/              # stdio MCP server（零依赖手写 JSON-RPC）
├── packages/         # dsh-cursor-swarm：DeepSeek Harness 插件
├── src/              # 演示页应用（i18n、样式、入口）
├── examples/basic/   # 最小接入示例（页面 + Vite 配置 + 投递脚本）
├── test/             # e2e、性能、Vue/React 夹具、package-smoke；artifacts/ 存截图
├── docs/             # 接入、上线、参赛说明、开发提示词记录
├── demo/             # 演示录制原始素材与 GIF 生成说明
├── scripts/          # dev.mjs、build-pkg.mjs、test-dsh-plugin.mjs、with-lock.mjs
└── dist/             # 构建输出（生成物，不进 git，进 npm 包）
```

## 文档

- 给其他人用（CLI / MCP / DSH / 自己的页面 / 远程容器）：[`docs/install.md`](docs/install.md)
- 为什么分三层（CLI / MCP / 插件）：[`docs/distribution.md`](docs/distribution.md)
- DSH 插件：[`packages/dsh-cursor-swarm/README.md`](packages/dsh-cursor-swarm/README.md)
- 上线到 GitHub、npm 与插件市场：[`docs/publish-github.md`](docs/publish-github.md)
- 参赛说明：[`docs/contest/说明.md`](docs/contest/说明.md)
- 示例接入：[`examples/basic/README.md`](examples/basic/README.md)
- 演示素材与 GIF 复现：[`demo/README.md`](demo/README.md)

## License

[MIT](LICENSE) © 2026 cursor-swarm-agent contributors
