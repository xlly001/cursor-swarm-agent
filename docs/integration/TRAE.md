# 接入 TRAE

> 一条龙提示词见 [`../agent-onboarding-prompt.md`](../agent-onboarding-prompt.md)：让 agent 自己 `init`、起服务、打开 playground，并在之后每次网页设计时自动调用。
>
> 给别人用的话：装上 Release 里的 tarball，`cursor-swarm init` 会直接写好 `.trae/mcp.json`，
> 一篇说明见 [`../install.md`](../install.md)。本篇保留的是"在仓库里开发时"的完整调试路径。

TRAE 支持项目级 `.trae/mcp.json`，也能在设置里手动粘贴 JSON。本项目用的是 **stdio** MCP server：
`node mcp/server.mjs`，零依赖、不占端口，只把 op 转发给本地服务。

---

## 1. 先启动服务

```bash
node scripts/serve.mjs
```

```
SWARM service  http://127.0.0.1:4587
Demo page      http://127.0.0.1:5187/?swarmWs=ws://127.0.0.1:4587/ws
```

用浏览器打开 Demo page，状态栏显示「N 个 agent 就绪」后再让 TRAE 调工具。
（换成 `npm run dev` 时服务在 :4571、页面在 :5173，配置里的端口要一起改。）

---

## 2. 配置 MCP Server

### 方式 A：项目级 `.trae/mcp.json`（推荐）

在仓库根目录新建 `.trae/mcp.json`：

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

如果不想依赖仓库路径，发布后改成可移植的 npx 形式（不含本机路径）：

```json
{
  "mcpServers": {
    "cursor-swarm": {
      "command": "npx",
      "args": ["-y", "cursor-swarm-agent", "mcp"],
      "env": {
        "SWARM_SERVER": "http://127.0.0.1:4587"
      }
    }
  }
}
```

### 方式 B：界面里手动添加

1. 打开 TRAE → **设置 → MCP**（SOLO 模式在对话面板右上角设置）；
2. 右上角 **添加 → 手动添加**，把上面那段 JSON 粘进输入框；
3. 确认后 MCP 列表出现 `cursor-swarm`，工具展开为 8 个。

> 若 TRAE 的工作目录不是仓库根目录，`args` 请写 `<repo>/mcp/server.mjs` 的绝对路径（Windows 用正斜杠最稳）。

---

## 3. 一条完整调用链

以「让光标改标题、插一张卡片、改色块、再回放一次源码改动」为例，按顺序调用即可。
每一步的返回都是 JSON（在 `content[0].text` 里），`batchId` 形如 `batch-12`。

**① 探活（必做）**

```json
// tools/call · swarm_health  arguments: {}
```

期望：`{ "ok": true, "port": 4587, "clients": 1, ... }`
`clients` 为 0 说明页面没连上，后面所有动画都看不见——先开 Demo page。

**② 改标题文字**

```json
// tools/call · swarm_text
{ "selector": "#hero-title", "text": "三个光标正在同一块画布上协作" }
```

期望：`{ "ok": true, "batchId": "batch-12", "ops": 1, "clients": 1, "broadcast": true }`
页面上标题被逐字敲出来，`batchId` 与返回一致。

**③ 插一张卡片**

```json
// tools/call · swarm_create
{ "parent": "#grid", "id": "card-trae", "title": "TRAE 插入的卡片", "body": "由 stdio MCP 投递。", "accent": "#f0abfc", "index": 0 }
```

期望：网格首位出现带描边动画的新卡片；`data-sw-id="card-trae"` 已落到 DOM 上（后续 delete/move 就靠它定位）。

**④ 改色块颜色**

```json
// tools/call · swarm_style
{ "selector": "#swatch", "prop": "background", "value": "#86efac" }
```

期望：右侧色块从蓝过渡到绿。

**⑤ 回放一次源码改动**

```json
// tools/call · swarm_file
{
  "file": "index.html",
  "before": "<h1 id=\"hero-title\">三个光标正在同一块画布上协作</h1>",
  "after": "<h1 id=\"hero-title\">三个光标，同一块画布</h1>"
}
```

期望：服务端把 `before/after` diff 成文本 op 再回放；若你的页面上 Vite 插件也在盯 `index.html`，
这一步会和「保存文件」触发的回放重复，二者选其一即可。

**⑥ 核对落地**

```bash
curl http://127.0.0.1:4587/health
```

`recentBatches[0].batchId` 应是最后一步返回的 id；对不上就是中间有别的页面/别的 agent 在发 op。

---

## 4. 失败排查

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 工具返回 `error: fetch failed` | 服务没起 / 端口不对 | 先 `node scripts/serve.mjs`；核对 `SWARM_SERVER` 与打印的 URL |
| MCP 列表里没有 `cursor-swarm` | 配置没被识别 | 保存 `.trae/mcp.json` 后在 MCP 面板刷新；或改用手动添加 |
| 启动即失败 | `args` 路径相对 TRAE 工作目录解析不到 | 写绝对路径 |
| `ok:true` 但 `broadcast:false` | 页面没连服务 | 打开 `?swarmWs=ws://127.0.0.1:4587/ws` 那条 URL |
| 动画播在别的窗口 | 页面连的是 :4571 的共享服务 | 统一用 `scripts/serve.mjs` 的 4587/5187 |
| `unknown tool` | 客户端缓存旧工具表 | 重开 TRAE 会话 / 重新加载 MCP |
| 端口冲突 | 4587 或 5187 被占 | `SWARM_PORT=4588 SWARM_DEMO_PORT=5188 node scripts/serve.mjs`，同步改 `SWARM_SERVER` |

官方文档：TRAE「添加 MCP Server」<https://docs.trae.ai/ide/add-mcp-servers?_lang=zh>
（项目级 `.trae/mcp.json` 的说明见 TRAE CN 文档「添加 MCP Server」）。
