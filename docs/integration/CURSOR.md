# 接入 Cursor

> 给别人用的话：装上 Release 里的 tarball，`cursor-swarm init` 会直接写好 `.cursor/mcp.json`，
> 一篇说明见 [`../install.md`](../install.md)。本篇保留的是"在仓库里开发时"的完整调试路径。

Cursor 通过 `mcp.json` 注册 stdio MCP server。这份配置零依赖：`node mcp/server.mjs` 用 `node:readline` + 手写 JSON-RPC，
不装任何 SDK，也不需要端口。

---

## 1. 先启动服务

```bash
node scripts/serve.mjs
```

输出：

```
SWARM service  http://127.0.0.1:4587
Demo page      http://127.0.0.1:5187/?swarmWs=ws://127.0.0.1:4587/ws
```

在浏览器里打开 Demo page，确认左下角状态栏出现「N 个 agent 就绪」。
（或者用 `npm run dev`，服务在 :4571、页面在 :5173，此时把下面配置里的端口同步改掉。）

---

## 2. 再注册 MCP server

### 项目级（跟着仓库走，推荐）

仓库根目录新建 `.cursor/mcp.json`：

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

### 用户级（所有项目可用）

把同样的 `mcpServers` 块写进 `%USERPROFILE%\.cursor\mcp.json`（macOS/Linux 为 `~/.cursor/mcp.json`），
此时 `args` 必须用绝对路径：

```json
{
  "mcpServers": {
    "cursor-swarm": {
      "command": "node",
      "args": ["D:/path/to/cursor-swarm-agent/mcp/server.mjs"],
      "env": { "SWARM_SERVER": "http://127.0.0.1:4587" }
    }
  }
}
```

保存后打开 **Cursor Settings → MCP**，`cursor-swarm` 右侧出现绿点、展开能看到 9 个工具即为成功。
改了 `mcp.json` 需要点一次刷新（或重启 Cursor）。

---

## 3. 工具参数示例

工具列表：`swarm_text`、`swarm_style`、`swarm_create`、`swarm_delete`、`swarm_move`、`swarm_reorder`、`swarm_file`、`swarm_bridge`、`swarm_health`。

在 Cursor 里直接用自然语言让它调用即可，例如：

> 用 cursor-swarm 的 swarm_text，把 `#hero-title` 改成「三个光标正在协作」

等价的手工参数：

```json
// swarm_text
{ "selector": "#hero-title", "text": "三个光标正在协作", "mode": "direct" }

// swarm_style
{ "selector": "#swatch", "prop": "background", "value": "#86efac" }

// swarm_create
{ "parent": "#grid", "id": "card-by-cursor", "title": "Cursor 插入的卡片", "body": "由 MCP 投递。", "accent": "#f0abfc", "index": 0 }

// swarm_delete
{ "selector": "[data-sw-id=\"card-by-cursor\"]", "parent": "#grid" }

// swarm_move
{ "selector": "[data-sw-id=\"card-by-cursor\"]", "fromParent": "#grid", "toParent": "#panel", "toIndex": 0 }

// swarm_reorder
{ "parent": "#grid", "order": ["[data-sw-id=\"card-schedule\"]", "[data-sw-id=\"card-structure\"]"] }

// swarm_file
{ "file": "index.html", "before": "<h1 id=\"hero-title\">旧</h1>", "after": "<h1 id=\"hero-title\">新</h1>" }

// swarm_health
{}
```

返回里含 `batchId`、`ops`、`clients`、`broadcast`，`clients` 为 0 时说明没有页面连着，先打开 Demo page。

**可选参数 `page`**：给任意 op 工具加上 `"page": "5187·<项目路径>"` 会改走 `POST /vite-ops`，只回放到这一个页面，
适合同时开着多个示例站（demo / Vue fixture / React fixture）时避免串台。

> 注意别和 Vite 插件打架：演示页连着本项目的 watcher，你**用 Cursor 保存 `index.html`** 本身就会触发一次 diff 回放；
> 这种情况下不要再手动调 `swarm_file` 去回放同一个改动，否则同一个 diff 会播两遍。`swarm_file` 适合 watcher 没盯的地方。

---

## 4. 失败排查

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 工具调用报 `fetch failed` | 服务没起 | 先 `node scripts/serve.mjs`，确认 `http://127.0.0.1:4587/health` 返回 `ok:true` |
| MCP 面板灰点 / `failed to start` | `args` 相对路径在 Cursor 的工作目录下解析不到 | 改成绝对路径，Windows 路径用 `D:/path/to/...` 正斜杠最稳 |
| 只看到部分工具 | 旧版本缓存 | 刷新 MCP 面板或重启 Cursor |
| `broadcast:false` | 页面没连上服务 | 打开带 `?swarmWs=ws://127.0.0.1:4587/ws` 的那条 URL |
| 中文乱码 | 终端代码页 | 与 MCP 无关（stdio 走 UTF-8 管道），页面文案由 i18n 控制，`?lang=zh` 即可 |
| 端口冲突 | 4587/5187 被占 | `SWARM_PORT=4588 SWARM_DEMO_PORT=5188 node scripts/serve.mjs`，同步改 `SWARM_SERVER` |

自查：`swarm_health` → `clients ≥ 1` → 发 `swarm_text` → 打开 `http://127.0.0.1:4587/health`，在 `recentBatches[0].batchId` 对上刚返回的 id。
