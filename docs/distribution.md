# 分发与接入：让别人的 DSH / TRAE / Codex 用上

一句话结论：**CLI 是唯一 API，MCP 是适配器，插件是分发壳。** 三家最终都走同一套 payload
（`cli/ops.mjs`），所以同一个 op 从哪个入口进来，落到页面上的 batch 完全一致。

具体的安装命令、各客户端配置、远程容器怎么跑，集中写在
[`install.md`](install.md)；发布与上架流程在
[`publish-github.md`](publish-github.md)。本篇只讲"为什么这么分层"。

## 三层接入面

| 接入面 | 适合谁 | 入口 | 需要插件生态吗 |
| --- | --- | --- | --- |
| CLI（底座） | 任何能跑终端命令的 agent、脚本、CI | `npx -y cursor-swarm-agent text …` | 不需要 |
| MCP（stdio） | Claude Code、Cursor、TRAE、VS Code、Codex | `npx -y cursor-swarm-agent mcp` | 不需要，有 MCP 就够 |
| 插件（包装） | 有插件市场的宿主 | DSH：`dsh-cursor-swarm`；Vite：`cursor-swarm-agent/vite` | 有生态时更顺手 |

为什么把 CLI 放在最底层：MCP 看起来是事实标准，但它是碎片最严重的一层——配置位置、
顶层键名（`mcpServers` vs `servers`）、是否支持 stdio、要不要重启，每家都不一样。
而 shell 命令是所有 coding agent 都有的能力。

## 1. DSH 插件（`packages/dsh-cursor-swarm`）

DSH 是 Cordis 内核的"一切皆插件"运行时，插件就是 npm 包，导出 `name` / `inject` / `apply(ctx)`。
这个插件只做两件事：往 `ctx.tools` 注册 9 个 `swarm_*` 工具；首次调用时自动拉起本地服务，
卸载时关掉它。

```bash
# 装：进 profile 的 node_modules
dsh plugin --profile web add dsh-cursor-swarm
```

```yaml
# 挂：追加到 ~/.dsh/profiles/web/cordis.patch.yml，否则插件不会进插件树
- insert:
    - id: cursor-swarm
      name: dsh-cursor-swarm
```

`dsh plugin` 只是把参数转发给 pnpm，不了解插件树——这是实测出来的坑：
写成 `- id: cursor-swarm` 会被当成修改已有条目，启动报
`patch: entry "cursor-swarm" not found`。

注意与"只支持 MCP 的客户端"的区别：DSH 这里**不经过 MCP**，插件直接调 `cli/ops.mjs`
发 HTTP，少一层 stdio 进程，工具描述也能写得更贴近模型。

## 2. MCP（所有支持 stdio 的客户端）

```bash
npx -y cursor-swarm-agent init          # 幂等写 .mcp.json / .cursor / .trae / .vscode
npx -y cursor-swarm-agent init --npx    # 写 npx 命令，配置可提交进仓库
```

Codex 是全局 TOML（`~/.codex/config.toml` 的 `[mcp_servers.cursor-swarm]`），`init` 只打印、
不替你改。键名对照表和完整 JSON 在 [`install.md`](install.md)。

## 3. 连 MCP 都没有：函数调用 / HTTP

给模型一份函数 schema，把函数调用映射到本地 HTTP 就行，见
[`../examples/function-schema.json`](../examples/function-schema.json)：

| 函数 | HTTP |
| --- | --- |
| `swarm_text` | `POST /apply` `{ops:[{kind:'text',selector,text}]}` |
| `swarm_style` | `POST /apply` `{ops:[{kind:'style',selector,changes:[{prop,after}]}]}` |
| `swarm_create` | `POST /apply` `{ops:[{kind:'create',parentSelector,index,html,selector}]}` |
| `swarm_delete` | `POST /apply` `{ops:[{kind:'delete',selector,parentSelector}]}` |
| `swarm_move` | `POST /apply` `{ops:[{kind:'move',selector,fromParentSelector,parentSelector,index}]}` |
| `swarm_health` | `GET /health` |

调用方只要把 `fetch` 指向 `http://127.0.0.1:4587`，不需要 Node、不需要 TypeScript。

## 4. 插件 / Skill 只做薄包装

不要在插件里重写动画逻辑，插件只做三件事：

1. 确保本地服务在（复用已在跑的，或拉起 `dist/server.mjs`）；
2. 把能力暴露给宿主（MCP 配置 / `ctx.tools` / CLI 说明）；
3. 在说明里写清"什么时候用"：改文字用 `swarm_text`、改颜色用 `swarm_style`、
   插卡片用 `swarm_create`，**不要**直接改源码。

同一套服务可以同时服务 DSH、TRAE、Claude Code、Cursor、Codex，插件只是
"发现 + 说明 + 启动"的壳。

## 5. 安全边界

- 服务默认只绑定 `127.0.0.1`，**没有鉴权**。改成 `0.0.0.0` 只在容器/内网场景下用，
  不要映射到公网。
- 任何能访问本地 MCP/HTTP 的客户端都能改你打开的那个页面；只在可信项目里开。
- 仓库开发用 `:4571`（`npm run dev`），包分发用 `:4587`（`cursor-swarm serve`）；
  两边同时开着也不会串台，但 `SWARM_SERVER` 要指向你真正在用的那个。
