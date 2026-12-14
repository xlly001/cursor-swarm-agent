# 接入 Claude Code

> 给别人用的话：装上 Release 里的 tarball，`cursor-swarm init` 会直接写好 `.mcp.json`，
> 一篇说明见 [`../install.md`](../install.md)。本篇保留的是"在仓库里开发时"的完整调试路径。

Cursor Swarm 的 MCP server 走 **stdio**、不占端口，用的是现有 HTTP 服务（`POST /apply`、`POST /vite-ops`）。
Claude Code 只负责调度工具，真正的动画仍由浏览器里的光标播放。

目录约定：下文所有命令都在仓库根目录 `cursor-swarm-agent/` 执行。

---

## 1. 先启动服务（必须先做）

MCP 本身没有页面，它只是把 op 投给服务。服务不在，所有工具都会返回 `error: fetch failed`。

```bash
node scripts/serve.mjs
```

它会同时拉起两样东西，并打印两条 URL：

```
SWARM service  http://127.0.0.1:4587
Demo page      http://127.0.0.1:5187/?swarmWs=ws://127.0.0.1:4587/ws
```

把 **Demo page** 那条 URL 在浏览器里打开，页面左侧状态栏出现「N 个 agent 就绪」即表示光标已连上 :4587。

> 也可以用 `npm run dev`（服务 :4571 / 页面 :5173）。两者选其一，端口要和你写进 MCP 配置里的 `SWARM_SERVER` 一致。

---

## 2. 再注册 MCP server

### 方式 A：项目级 `.mcp.json`（推荐，可随仓库提交）

在仓库根目录新建 `.mcp.json`：

```json
{
  "mcpServers": {
    "cursor-swarm": {
      "type": "stdio",
      "command": "node",
      "args": ["mcp/server.mjs"],
      "env": {
        "SWARM_SERVER": "http://127.0.0.1:4587"
      }
    }
  }
}
```

### 方式 B：命令行注册

```bash
claude mcp add cursor-swarm --scope project --transport stdio \
  --env SWARM_SERVER=http://127.0.0.1:4587 \
  -- node mcp/server.mjs
```

注册完在会话里用 `/mcp` 确认 `cursor-swarm` 状态为 `connected`，或：

```bash
claude mcp list
```

> 服务名要写在最前面：`--env` 后面紧跟的名字会被当成又一对 `KEY=value` 而报错。
> 若 Claude Code 不在仓库根目录启动，把 `args` 改成绝对路径，例如
> `"args": ["D:/path/to/cursor-swarm-agent/mcp/server.mjs"]`（换成你自己的克隆目录）；Windows 路径用正斜杠或在 JSON 里转义反斜杠。

---

## 3. 工具参数示例

共 9 个工具。除 `swarm_health` 外，每个工具都会返回：

```json
{ "ok": true, "tool": "swarm_text", "server": "http://127.0.0.1:4587", "batchId": "batch-7", "ops": 1, "clients": 1, "broadcast": true }
```

`clients: 0` 表示没有页面连着——先打开 Demo page 再重试。

### 工具注解（tool.annotations）

`tools/list` 给每个工具都带上了 MCP 的四个提示，都是显式布尔值（不是缺失、也不是字符串）。
宿主据此决定要不要先问用户、失败能不能重试、是否越出本机会话。

| 工具 | readOnly | destructive | idempotent | openWorld | 依据 |
| --- | --- | --- | --- | --- | --- |
| `swarm_health` | true | false | true | false | 只发 `GET /health`，不投递批次 |
| `swarm_text` | false | true | true | false | 覆盖元素原有文字，页面没有撤销 |
| `swarm_style` | false | true | true | false | 覆盖原有样式值 |
| `swarm_create` | false | false | false | false | 纯增量；重复调用会再插一张卡片 |
| `swarm_delete` | false | true | true | false | 移除节点，节点本身回不来 |
| `swarm_move` | false | true | true | false | 改变节点所在容器与次序 |
| `swarm_reorder` | false | true | true | false | 重排会改写兄弟节点次序 |
| `swarm_file` | false | true | true | false | 整份源码 diff 回放，可能删行删结构 |
| `swarm_bridge` | false | true | false | false | 可写页面任意属性；`action:"call"` 能跑任意页面方法（含 reset） |

`openWorldHint` 全为 false：所有工具只跟 `127.0.0.1` 上的本地服务和它连着的那个页面打交道。
新增工具时 `mcp/server.mjs` 的 `defineTool()` 会强制要求这四个字段，缺一个就直接启动报错。

### swarm_text — 逐字改写文字

```json
{ "selector": "#hero-title", "text": "让 AI 在页面上亲手打字" }
```

可选：`beforeText`（当前文字，留空由页面临场推导）、`mode`（`direct` 默认 / `deep` 穿透 `<strong>` 等行内标签）、`page`（只发给某个 page token，走 `/vite-ops`）。

### swarm_style — 改一处样式

```json
{ "selector": "#swatch", "prop": "background", "value": "#f472b6" }
```

### swarm_create — 插入卡片

```json
{ "parent": "#grid", "title": "Claude 插入的卡片", "body": "从 MCP 投递。", "id": "card-from-claude", "index": 0 }
```

可选：`accent`（默认 `#7dd3fc`）、`lang`（`zh`/`en`，默认文案语言）。`id` 会写成 `data-sw-id`，方便后续 `delete`/`move` 定位。

### swarm_delete — 删除节点

```json
{ "selector": "[data-sw-id=\"card-from-claude\"]", "parent": "#grid" }
```

`parent` 必填：它驱动兄弟节点的 FLIP 补位与结构锁。

### swarm_move — 跨父容器移动

```json
{ "selector": "[data-sw-id=\"card-from-claude\"]", "fromParent": "#grid", "toParent": "#panel", "toIndex": 0 }
```

### swarm_reorder — 重排子节点

```json
{
  "parent": "#grid",
  "order": ["[data-sw-id=\"card-schedule\"]", "[data-sw-id=\"card-structure\"]", "[data-sw-id=\"card-text\"]"]
}
```

`order` 也可以是逗号字符串：`"[data-sw-id=\"a\"],[data-sw-id=\"b\"]"`。必须列出该父容器的**全部**子节点。

### swarm_file — 回放一次源码改动

```json
{ "file": "index.html", "before": "<h1 id=\"hero-title\">旧文案</h1>", "after": "<h1 id=\"hero-title\">新文案</h1>" }
```

服务端用 `before/after` 自己 diff 成文本 op，等价于 CLI 的 `swarm file --before-file/--after-file`。

### swarm_health — 就绪探针

```json
{}
```

返回 `ok`、`port`、`clients`、`recentBatches`（最近 12 个 batch）。排查「我的 op 到底进了哪个 batch」时用它。

---

## 4. 失败排查

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 工具返回 `error: fetch failed` | 服务没起，或端口不对 | 先跑 `node scripts/serve.mjs`；核对 `SWARM_SERVER` 与打印的 `SWARM service` 一致 |
| 返回 `ok:true` 但 `broadcast:false` | 没有页面连着服务 | 打开 Demo page（带 `?swarmWs=` 查询串），状态栏显示 agent 就绪再来 |
| `/mcp` 里显示 `failed` | 启动命令路径错 / node 版本过低 | 用绝对路径；`node -v` 需 ≥ 18（依赖全局 `fetch`） |
| Windows 下 `failed` / `Connection closed` | 客户端没用 shell 拉起 `node` | 把 `args` 改成 `["/c", "node", "mcp/server.mjs"]`、`command` 设为 `cmd` |
| 页面连到了别的服务 | 用 `127.0.0.1:4571` 起的服务，却开了别的 tab | 统一用 `scripts/serve.mjs` 打印的那条 URL |
| `unknown tool` | 客户端缓存了旧的工具列表 | 重启 Claude Code 会话 |
| 中文乱码 | Windows 终端代码页 | `chcp 65001`，或改用 PowerShell 7 |
| 端口被占 | 4587 / 5187 被别的进程持有 | `SWARM_PORT=4588 SWARM_DEMO_PORT=5188 node scripts/serve.mjs`，并同步改 `SWARM_SERVER` |

自查顺序：`swarm_health` → 看 `clients` 是否 ≥ 1 → 再发 `swarm_text` → `GET http://127.0.0.1:4587/health` 确认 `recentBatches` 里有刚返回的 `batchId`。
