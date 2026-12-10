# 一条龙提示词：让 agent 自动注册并使用 cursor-swarm MCP

把下面「短版」直接粘给 TRAE / Codex / Claude Code / Cursor 等 agent。它会自己起服务、写 MCP 配置、打开 playground，并在之后每次网页设计时自动走光标层。

## 短版（直接复制）

```text
你是网页设计 agent。请把 cursor-swarm 注册成本地 MCP，并在之后每次设计网页时自动使用，不要等我提醒。

初始化：
1. 在项目根目录运行 `node bin/cursor-swarm.mjs init`，它会写 .trae/mcp.json、.cursor/mcp.json、.mcp.json、.vscode/mcp.json；Codex 按它打印的 TOML 手动加到 ~/.codex/config.toml。
2. 运行 `node bin/cursor-swarm.mjs serve --port 4587` 起本地服务，打开 http://127.0.0.1:4587/ 让页面连上。
3. 运行 `node bin/cursor-swarm.mjs doctor`，确认 service ok、page ok。

之后每次网页设计：
4. 先调 `swarm_page`，再按 `swarm_create`（建区块/卡片）→ `swarm_text`（逐字改文案）→ `swarm_style`（改 CSS 变量/颜色/间距）→ `swarm_move`/`swarm_delete` 的顺序完成页面。
5. 每批操作后检查 `broadcast` 和 `clients`；`broadcast:false` 时先打开页面再重试，不要假装成功。
6. MCP 不可用时才用 CLI（`node bin/cursor-swarm.mjs text ...`）或改源码，并说明原因。

边界：光标只改 DOM/CSS；3D/WebGL 需要页面做 DOM→Three.js 桥；iframe/Shadow DOM 内部不支持；本地服务只监听本机。
```

## 完整版（推荐给会自动执行命令的 agent）

### 0. 检查环境

```powershell
node -v
Test-Path bin/cursor-swarm.mjs
```

要求 Node.js ≥ 20。`bin/cursor-swarm.mjs` 存在说明在仓库里；否则用已安装的 `cursor-swarm` / `npx cursor-swarm-agent`。

### 1. 注册 MCP

```powershell
cd D:\Desktop\cursor-swarm-agent
node bin/cursor-swarm.mjs init
```

它会写入：

- `.trae/mcp.json`（TRAE）
- `.cursor/mcp.json`（Cursor）
- `.mcp.json`（Claude Code）
- `.vscode/mcp.json`（VS Code）

Codex CLI 需要把下面这段加到 `~/.codex/config.toml`：

```toml
[mcp_servers.cursor-swarm]
command = "C:\\Program Files\\nodejs\\node.exe"
args = ["D:\\Desktop\\cursor-swarm-agent\\bin\\cursor-swarm.mjs", "mcp"]
env = { SWARM_SERVER = "http://127.0.0.1:4587" }
```

> 路径换成你机器上的真实路径；`init` 会打印一份可直接复制的版本。

### 2. 起服务

```powershell
node bin/cursor-swarm.mjs serve --port 4587
```

看到：

```text
cursor-swarm local service
HTTP  http://127.0.0.1:4587
WS    ws://127.0.0.1:4587/ws
Page  http://127.0.0.1:4587/  (playground · open this in a browser)
```

打开 `http://127.0.0.1:4587/`。这一步必须做：没有页面连接时，所有操作都只会返回 `broadcast: false`。

### 3. 自检

```powershell
node bin/cursor-swarm.mjs doctor
```

期望：

```text
service   ok · http://127.0.0.1:4587 · port 4587
page      ok · 1 个页面已连接
```

如果 page 显示未连接，先打开 playground，再跑一次 doctor。

### 4. 网页设计工作流

每次用户说“做个页面 / 改个 UI / 调整布局”，按这个顺序：

1. `swarm_page`：拿页面 URL 和 `clients`。
2. `swarm_create`：新建 nav、hero、features、CTA、footer 等区块。
3. `swarm_text`：逐字改标题、副标题、按钮文案。
4. `swarm_style`：改 `--accent`、颜色、间距、圆角。
5. `swarm_move` / `swarm_delete` / `swarm_reorder`：调整结构。
6. 每批后检查返回的 `broadcast` / `clients`；`broadcast:false` 时打开页面重试，不要报告成功。

### 5. 常用 MCP 工具

| 工具 | 用途 |
| --- | --- |
| `swarm_page` | 拿 playground 地址、检查页面是否连上 |
| `swarm_text` | 逐字改文案 |
| `swarm_style` | 改 CSS 属性 / 变量 |
| `swarm_create` | 插入新节点 / 卡片 / 区块 |
| `swarm_delete` | 删除节点 |
| `swarm_move` | 跨父容器移动 |
| `swarm_reorder` | 重排子节点 |
| `swarm_file` | 把源码 before/after diff 成 op |
| `swarm_health` | 探活、看最近 batch |

### 6. 自动使用规则

把下面这段写进项目 `AGENTS.md`（本仓库已写）：

```text
当用户要求网页设计/改版时，默认使用 cursor-swarm：
1. 确保 `node bin/cursor-swarm.mjs serve --port 4587` 在跑；
2. 打开 http://127.0.0.1:4587/；
3. 先 swarm_page，再 swarm_create / swarm_text / swarm_style；
4. broadcast:false 时先修页面连接，不要假装成功；
5. 只有 MCP 不可用时才用 CLI 或改源码，并说明原因。
```

### 7. 边界

- 光标只编辑 DOM/CSS；3D/WebGL 需要页面暴露 DOM 场景图，由页面编译成 Three.js 网格。
- iframe 内部、Shadow DOM 内部不支持或降级。
- 本地服务没有鉴权，只监听 `127.0.0.1`；不要改成 `0.0.0.0` 暴露到局域网。
- 这是“让用户看见改动过程”的层，不是替代源码编辑；用户明确要改源码时，直接改源码并说明。
