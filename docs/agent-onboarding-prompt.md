# 一条龙提示词：别人从 GitHub / Gitee 拉源码，注册本地 MCP

> 如果你要的是“让 agent 从远程仓库直接部署到当前 AI 工具的 MCP”，看
> [`deploy-to-mcp-prompt.md`](deploy-to-mcp-prompt.md)。

> 项目现在在 GitHub 和 Gitee；**npm 还没发布**，所以不要用 `npx` / `npm i -g cursor-swarm-agent`。
> 下面所有命令都来自 clone 后的源码。

仓库地址：

- GitHub：`https://github.com/xlly001/cursor-swarm-agent`
- Gitee：`https://gitee.com/xllyxx/cursor-swarm-publish`

## 短版（直接复制给 agent）

```text
你是网页设计 agent。请从 GitHub/Gitee 拉取 cursor-swarm，注册成本地 MCP，并在之后每次设计网页时自动使用，不要等我提醒。

初始化：
1. `git clone https://github.com/xlly001/cursor-swarm-agent.git`
   或 `git clone https://gitee.com/xllyxx/cursor-swarm-publish.git`
2. `cd cursor-swarm-agent && npm install && npm run build:pkg`
3. `node bin/cursor-swarm.mjs init`
4. `node bin/cursor-swarm.mjs serve --port 4587`
5. `node bin/cursor-swarm.mjs doctor`

打开 http://127.0.0.1:4587/，确认页面已连接。

之后每次网页设计：
1. 先调 `swarm_health`，再按 `swarm_create`（建区块/卡片）→ `swarm_text`（逐字改文案）→ `swarm_style`（改 CSS 变量/颜色/间距）→ `swarm_move`/`swarm_delete` 的顺序完成页面。
2. 每批操作后检查 `broadcast` 和 `clients`；`broadcast:false` 时先打开页面再重试，不要假装成功。
3. MCP 不可用时才用 CLI 或改源码，并说明原因。

边界：光标只改 DOM/CSS；3D/WebGL 需要页面做 DOM→Three.js 桥；iframe/Shadow DOM 内部不支持；本地服务只监听本机。
```

## 完整步骤

### 1. 拉源码

```bash
git clone https://github.com/xlly001/cursor-swarm-agent.git
# 或
git clone https://gitee.com/xllyxx/cursor-swarm-publish.git

cd cursor-swarm-agent
npm install
npm run build:pkg        # serve 需要 dist/server.mjs
```

### 2. 注册 MCP

```bash
node bin/cursor-swarm.mjs init
```

它会在**对方自己的机器**上生成：

- `.trae/mcp.json`（TRAE）
- `.cursor/mcp.json`（Cursor）
- `.mcp.json`（Claude Code）
- `.vscode/mcp.json`（VS Code）

并打印一份 Codex 的 `~/.codex/config.toml` 片段。这个片段里是对方机器的真实路径，是正常的；**不要把你的 `.trae/mcp.json` 发给别人**。

如果不想用绝对路径，可以让客户端从仓库根目录启动，并手写：

```json
{
  "mcpServers": {
    "cursor-swarm": {
      "command": "node",
      "args": ["mcp/server.mjs"],
      "env": {
        "SWARM_SERVER": "http://127.0.0.1:4587"
      }
    }
  }
}
```

Codex 用相对路径不方便时，把 `<REPO>` 换成对方自己的 clone 目录：

```toml
[mcp_servers.cursor-swarm]
command = "node"
args = ["<REPO>/mcp/server.mjs"]
env = { SWARM_SERVER = "http://127.0.0.1:4587" }
```

### 3. 起服务

```bash
node bin/cursor-swarm.mjs serve --port 4587
```

打开 `http://127.0.0.1:4587/`，状态栏出现“N 个 agent 就绪”。

### 4. 自检

```bash
node bin/cursor-swarm.mjs doctor
```

期望：

```text
service   ok · http://127.0.0.1:4587 · port 4587
page      ok · 1 个页面已连接
```

### 5. 之后每次网页设计

1. `swarm_health`：确认服务就绪，拿端口和 `clients`（页面地址固定是 http://127.0.0.1:4587/，`cursor-swarm serve` 启动时会打印）
2. `swarm_create`：建区块 / 卡片
3. `swarm_text`：逐字改文案
4. `swarm_style`：改 CSS 变量 / 颜色 / 间距
5. `swarm_move` / `swarm_delete` / `swarm_reorder`：改结构

每批后检查 `broadcast` / `clients`；`broadcast:false` 时先打开页面再重试，不要报告成功。

## 可选：Release tarball

如果 GitHub/Gitee 的 Releases 里有 `cursor-swarm-agent-0.1.0.tgz`，对方也可以不 clone：

```bash
npm i -g ./cursor-swarm-agent-0.1.0.tgz
cursor-swarm serve --port 4587
cursor-swarm init
cursor-swarm doctor
```

这仍然不是 npm registry 发布，只是本地 tarball 安装。

## 自动使用规则

把这段写进项目的 `AGENTS.md`（本仓库已有 [AGENTS.md](../AGENTS.md)）：

```text
当用户要求网页设计/改版时，默认使用 cursor-swarm：
1. 在仓库根目录运行 `node bin/cursor-swarm.mjs serve --port 4587`；
2. 打开 http://127.0.0.1:4587/；
3. 先 swarm_health，再 swarm_create / swarm_text / swarm_style；
4. broadcast:false 时先修页面连接，不要假装成功；
5. 只有 MCP 不可用时才用 CLI 或改源码，并说明原因。
```

TRAE 的项目规则可以再放一份 `.trae/rules/cursor-swarm.md`；内容同上。

## 边界

- 光标只编辑 DOM/CSS；3D/WebGL 需要页面暴露 DOM 场景图，由页面编译成 Three.js 网格。
- iframe 内部、Shadow DOM 内部不支持或降级。
- 本地服务没有鉴权，只监听 `127.0.0.1`；不要改成 `0.0.0.0` 暴露到局域网。
- 这是“让用户看见改动过程”的层，不是替代源码编辑；用户明确要改源码时，直接改源码并说明。
