# 让别人用起来

这个项目有三种被调用的方式，**没有一个需要你先克隆仓库**：

| 方式 | 适合谁 | 一条命令 |
| --- | --- | --- |
| DSH 插件 | DeepSeek Harness 用户 | `dsh plugin --profile web add dsh-cursor-swarm`（再挂载，见 §1） |
| MCP | Claude Code / Cursor / TRAE / VS Code / Codex | `npx -y cursor-swarm-agent mcp`（写进配置） |
| CLI | 任何能跑终端命令的 agent、脚本、CI | `npx -y cursor-swarm-agent text --selector … --text …` |

顺序很重要：**CLI 是底座，MCP 是适配器，插件是分发壳**。三家都走同一套 payload
（`cli/ops.mjs`），所以同一个 op 不论从哪进来，落到页面上的 batch 完全一致。

---

## 0. 先起服务，并打开页面

不管用哪种方式，都得有一个浏览器页面在跑光标层。最省事的靶子是服务自带的 playground：

```bash
npx -y cursor-swarm-agent serve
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
npx -y cursor-swarm-agent doctor
```

`page` 那一行显示"未连接"，就说明页面没开——这时所有 op 都只会返回 `broadcast: false`。

---

## 1. DSH（DeepSeek Harness）

DSH 的插件分"装"和"挂"两步，`dsh plugin add` 只做第一步（转发给 pnpm），
不写插件树。少做第二步，包装上了但启动时根本不会加载。

```bash
# 第一步：装
dsh plugin --profile web add dsh-cursor-swarm
```

桌面端也可以在 **设置 → 插件 → 添加插件** 里粘贴 `dsh-cursor-swarm`。

```yaml
# 第二步：挂。追加到 ~/.dsh/profiles/web/cordis.patch.yml 的数组末尾
- insert:
    - id: cursor-swarm
      name: dsh-cursor-swarm
```

必须是 `insert` 形式——写成 `- id: swarm` 会被当成修改已有条目，
启动时报 `patch: entry "cursor-swarm" not found`。改完重启 DSH，用
`dsh --profile web --dump-config` 确认输出里有 `- id: cursor-swarm`。

插件会自动拉起服务（不需要你先跑 `serve`），并注册 9 个 `swarm_*` 工具。细节、权限、
环境变量见 [`packages/dsh-cursor-swarm/README.md`](../packages/dsh-cursor-swarm/README.md)。

---

## 2. MCP 客户端

先用 `init` 让它自己写配置（幂等，不动你文件里已有的条目）：

```bash
npx -y cursor-swarm-agent init          # 用绝对路径启动，本机最稳
npx -y cursor-swarm-agent init --npx    # 写 npx 命令，配置可以提交进仓库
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
command = "npx"
args = ["-y", "cursor-swarm-agent", "mcp"]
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
      "command": "npx",
      "args": ["-y", "cursor-swarm-agent", "mcp"],
      "env": { "SWARM_SERVER": "http://127.0.0.1:4587" }
    }
  }
}
```

装了 MCP 之后让 agent "改一下标题"，它应该先调 `swarm_health`，再调 `swarm_text`。

---

## 3. 没有 MCP 的 agent（CLI + 一段提示词）

Codex 之外的 TUI、自研 agent、脚本，只要它能执行命令就能用。把下面这段放进它的
`AGENTS.md` / 系统提示词里——这就是"没有插件生态时的插件"：

```md
## cursor-swarm
需要让用户在浏览器里"看见"改动过程（演示、教学、验收、录屏）时，用 CLI 投递，
不要直接改文件。先把页面打开：npx -y cursor-swarm-agent serve

  npx -y cursor-swarm-agent text  --selector "#hero-title" --text "新标题"
  npx -y cursor-swarm-agent style --selector "#swatch" --prop background --value "#f472b6"
  npx -y cursor-swarm-agent card  --parent "#grid" --title "标题" --body "正文"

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
npm i -D cursor-swarm-agent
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

**任何 HTML 页面**（一行脚本，不挑构建工具）

```html
<script>window.__CURSOR_SWARM_WS__ = 'ws://127.0.0.1:4587/ws';</script>
<script src="http://127.0.0.1:4587/overlay.js" defer></script>
```

---

## 5. 远程 / 容器 / 云 IDE

agent 跑在容器里、浏览器在你本机时，`127.0.0.1` 是不通的：

```bash
CURSOR_SWARM_HOST=0.0.0.0 CURSOR_SWARM_PORT=4587 npx -y cursor-swarm-agent serve
```

然后把 agent 侧的 `SWARM_SERVER` 和页面里的 ws 地址都换成那台机器的 IP。
**目前没有鉴权**，只在内网用，别映射到公网。

---

## 6. 排查顺序

1. `npx -y cursor-swarm-agent doctor` → 服务在不在、页面连没连、overlay 取不取得到
2. 页面里看右下角状态栏：显示"就绪"才说明 ws 通了
3. MCP 客户端里 `/mcp`（Claude Code）或插件面板确认状态 `connected`
4. 工具返回 `unknown tool` = 客户端缓存了旧工具表，重开会话
5. 端口冲突：`CURSOR_SWARM_PORT=4588`，同时改 `SWARM_SERVER`
