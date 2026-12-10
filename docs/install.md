# 让别人用起来

三种被调用的方式，**没有一种要求对方有插件生态**：

| 方式 | 适合谁 | 入口 |
| --- | --- | --- |
| MCP（stdio） | Claude Code / Cursor / TRAE / VS Code / Codex，以及任何能起子进程的 agent | `node mcp/server.mjs`（源码）/ `cursor-swarm-mcp`（tarball 安装后） |
| CLI | 任何能跑终端命令的 agent、脚本、CI | `node bin/cursor-swarm.mjs text --selector … --text …`（源码）/ `cursor-swarm`（tarball 安装后） |
| HTTP | 连 Node 都不想要的调用方 | `POST /apply`、`GET /health` |

顺序很重要：**CLI 是底座，MCP 是适配器，插件只是分发壳**。三种入口都走同一套 payload
（`cli/ops.mjs`），同一个 op 不论从哪进来，落到页面上的 batch 完全一致。

> 本项目**没有发布到 npm registry**。当前最稳的是从 GitHub / Gitee clone 源码；
> `npx cursor-swarm-agent` 和 `npm i -g cursor-swarm-agent` 都**不可用**。
> 如果 Release 里附了 `cursor-swarm-agent-0.1.0.tgz`，也可以用 tarball 本地安装。

---

## 0. 装（二选一）

**A. 用源码（当前推荐，GitHub / Gitee 直接拉）**

```bash
git clone https://github.com/xlly001/cursor-swarm-agent.git
# 或
git clone https://gitee.com/xllyxx/cursor-swarm-publish.git

cd cursor-swarm-agent
npm install
npm run build:pkg        # 产出 dist/server.mjs、dist/overlay.js、dist/vite-plugin.mjs
```

之后把下文的 `cursor-swarm` 换成 `node bin/cursor-swarm.mjs`，MCP 入口换成
`node mcp/server.mjs`。

**B. 用 Release 里的 tarball（如果 Release 有附件）**

从 GitHub 或 Gitee 的 Releases 页下载 `cursor-swarm-agent-0.1.0.tgz`：

```bash
npm i -g ./cursor-swarm-agent-0.1.0.tgz
```

装上后有两个命令：`cursor-swarm`（服务 / CLI / init / doctor）和 `cursor-swarm-mcp`（stdio MCP
入口）。tarball 里已经带了构建产物 `dist/`，不需要再 `npm run build`。

---

## 1. 先起服务，并打开页面

不管用哪种方式，都得有一个浏览器页面在跑光标层。最省事的靶子是服务自带的 playground：

```bash
cursor-swarm serve
```

```
  cursor-swarm local service
  HTTP  http://127.0.0.1:4587
  WS    ws://127.0.0.1:4587/ws
  Page  http://127.0.0.1:4587/  (playground · open this in a browser)
```

打开那条 Page 地址，页面右下角出现「N 个 agent 就绪」，就可以让 agent 干活了。

自检：

```bash
cursor-swarm doctor
```

`page` 那一行显示"未连接"，就说明页面没开——这时所有 op 都只会返回 `broadcast: false`。

---

## 2. MCP 客户端（主要接入方式）

先用 `init` 让它自己写配置（幂等，不动你文件里已有的条目）：

```bash
cursor-swarm init              # 用本机绝对路径启动，最稳
cursor-swarm init --global     # 写 cursor-swarm-mcp 命令，配置可以提交进仓库
```

它会往当前目录写：

```
added      Claude Code   .mcp.json
added      Cursor        .cursor/mcp.json
added      TRAE          .trae/mcp.json
added      VS Code       .vscode/mcp.json
```

Codex 的配置是全局 TOML，`init` 不替你改，只打印这一块：

```toml
# ~/.codex/config.toml
[mcp_servers.cursor-swarm]
command = "cursor-swarm-mcp"
env = { SWARM_SERVER = "http://127.0.0.1:4587" }
```

手动配置的等价写法（各客户端的键名不一样，抄错是最常见的失败原因）：

| 客户端 | 文件 | 顶层键 |
| --- | --- | --- |
| Claude Code | `.mcp.json` | `mcpServers` |
| Cursor | `.cursor/mcp.json` | `mcpServers` |
| TRAE | `.trae/mcp.json` | `mcpServers` |
| VS Code（Copilot agent） | `.vscode/mcp.json` | **`servers`**（不是 `mcpServers`） |
| Codex CLI | `~/.codex/config.toml` | `[mcp_servers.<name>]`（TOML） |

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

九个工具：`swarm_text` / `swarm_style` / `swarm_create` / `swarm_delete` / `swarm_move` /
`swarm_reorder` / `swarm_file` / `swarm_bridge` / `swarm_health`。

`swarm_bridge` 走的是页面自己注册的 DOM → 运行时通道（Three.js 相机 / 网格旋转 / 材质颜色 /
canvas 图表），页面侧只需调用一次 `window.cursorSwarmBridge.register({...})`，契约见
[`bridge.md`](bridge.md)。纯 DOM 页面不用管它，其他八个工具照旧。

接了 MCP 之后让 agent "改一下标题"，它应该先调 `swarm_health`，再调 `swarm_text`。

---

## 3. 没有 MCP 的 agent（CLI + 一段提示词）

TUI、自研 agent、脚本，只要它能执行命令就能用。把下面这段放进它的 `AGENTS.md` / 系统提示词里
——这就是"没有插件生态时的插件"：

```md
## cursor-swarm
需要让用户在浏览器里"看见"改动过程（演示、教学、验收、录屏）时，用 CLI 投递，
不要直接改文件。先把页面打开：cursor-swarm serve

  cursor-swarm text  --selector "#hero-title" --text "新标题"
  cursor-swarm style --selector "#swatch" --prop background --value "#f472b6"
  cursor-swarm card  --parent "#grid" --title "标题" --body "正文"

返回里的 broadcast 必须是 true；false 表示页面没连上，先跑 doctor 再看。
```

CLI 全部命令：

```
serve mcp init doctor health
text style card delete move reorder file demo
```

---

## 4. 在你自己的页面上跑

playground 只是靶子三选一，另外两条：

**Vite 项目**（唯一支持"保存源码 → 回放 diff"的路径）

```bash
npm i -D ./cursor-swarm-agent-0.1.0.tgz    # 用 Release 里的 tarball 当依赖
```

```ts
// vite.config.ts
import cursorSwarm from 'cursor-swarm-agent/vite';

export default {
  plugins: [
    cursorSwarm({ serverUrl: 'http://127.0.0.1:4587', wsUrl: 'ws://127.0.0.1:4587/ws' }),
  ],
};
```

在仓库里开发时直接写 `../dist/vite-plugin.mjs` 也行，`exports` 里的 `./vite` 指向同一份产物。

**任何 HTML 页面**（一行脚本，不挑构建工具）

```html
<script>window.__CURSOR_SWARM_WS__ = 'ws://127.0.0.1:4587/ws';</script>
<script src="http://127.0.0.1:4587/overlay.js" defer></script>
```

---

## 5. 远程 / 容器 / 云 IDE

agent 跑在容器里、浏览器在你本机时，`127.0.0.1` 是不通的：

```bash
CURSOR_SWARM_HOST=0.0.0.0 CURSOR_SWARM_PORT=4587 cursor-swarm serve
```

Windows PowerShell 里等价写法：

```powershell
$env:CURSOR_SWARM_HOST="0.0.0.0"; $env:CURSOR_SWARM_PORT="4587"; cursor-swarm serve
```

然后把 agent 侧的 `SWARM_SERVER` 和页面里的 ws 地址都换成那台机器的 IP。
**目前没有鉴权**，只在内网用，别映射到公网。

---

## 6. 排查顺序

1. `cursor-swarm doctor` → 服务在不在、页面连没连、overlay 取不取得到
2. 页面里看右下角状态栏：显示"就绪"才说明 ws 通了
3. MCP 客户端里 `/mcp`（Claude Code）或插件面板确认状态 `connected`
4. 工具返回 `unknown tool` = 客户端缓存了旧工具表，重开会话
5. 端口冲突：`CURSOR_SWARM_PORT=4588`，同时改 `SWARM_SERVER`

---

## 7. 关于 DSH

DSH 的插件是 npm 包，`dsh plugin add` 只负责把它装进 profile 的 `node_modules`，所以它**必须**
能从一个 registry（或一个现成的 tarball 路径）取到包。本项目不往 npm 发版，因此不提供 DSH
接入。

插件源码仍然在 [`packages/dsh-cursor-swarm`](../packages/dsh-cursor-swarm/README.md)，包含实测过的
内核契约（`name` / `inject` / `apply(ctx)`）和 `insert` 补丁写法。等哪天这个包能发到 npm，
把它挂上即可，代码不需要改。
