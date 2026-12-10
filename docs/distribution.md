# 分发与接入：为什么只有 MCP 和 CLI

一句话结论：**CLI 是唯一 API，MCP 是适配器。** 两种入口最终都走同一套 payload
（`cli/ops.mjs`），所以同一个 op 从哪个入口进来，落到页面上的 batch 完全一致。

具体的安装命令、各客户端配置、远程容器怎么跑，集中写在
[`install.md`](install.md)；打 tag 与发 Release 的流程在
[`publish-github.md`](publish-github.md)。本篇只讲"为什么这么分层"。

## 两层接入面

| 接入面 | 适合谁 | 入口 | 需要插件生态吗 |
| --- | --- | --- | --- |
| CLI（底座） | 任何能跑终端命令的 agent、脚本、CI | `cursor-swarm text …` | 不需要 |
| MCP（stdio） | Claude Code、Cursor、TRAE、VS Code、Codex | `cursor-swarm-mcp` | 不需要，有 MCP 就够 |

为什么把 CLI 放在最底层：MCP 看起来是事实标准，但它是碎片最严重的一层——配置位置、
顶层键名（`mcpServers` vs `servers`）、是否支持 stdio、要不要重启，每家都不一样。
而 shell 命令是所有 coding agent 都有的能力。

## 1. MCP（所有支持 stdio 的客户端）

```bash
cursor-swarm init              # 幂等写 .mcp.json / .cursor / .trae / .vscode
cursor-swarm init --global     # 写 cursor-swarm-mcp 命令，配置可提交进仓库
```

Codex 是全局 TOML（`~/.codex/config.toml` 的 `[mcp_servers.cursor-swarm]`），`init` 只打印、
不替你改。键名对照表和完整 JSON 在 [`install.md`](install.md)。

MCP server 本身零依赖：`node:readline` + `fetch`，手写 JSON-RPC 2.0，不引 SDK。
stdout 只跑协议帧，诊断信息全部走 stderr——这是"接进别人的客户端不出怪问题"的前提。

## 2. 连 MCP 都没有：函数调用 / HTTP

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

## 3. 为什么没有 DSH 插件（曾经有）

`packages/dsh-cursor-swarm` 是一个真的跑通过的 Cordis 插件：导出 `name` / `inject` / `apply(ctx)`，
往 `ctx.tools` 注册 9 个 `swarm_*` 工具，首次调用时自动拉起本地服务。本机内核验证过它会被
加载进插件树（`--dump-config` 从 99 条变 100 条，启动日志里能看到
`{ id: 'include:cursor-swarm', module: 'dsh-cursor-swarm', state: 'pending' }`）。

问题不在代码，在分发：`dsh plugin add` 只是把参数转发给 pnpm，包的来源必须是 registry 或一个
现成的 tarball 路径。这个项目发不到 npm（发布要求 2FA，本账号满足不了），插件就装不进别人的
DSH。所以现在**不给 DSH 接入路径**，让所有人走 MCP——DSH 之外的所有宿主本来就都支持 MCP。

源码保留着，将来包能上 npm 时，装 + 挂两步即可：

```bash
dsh plugin --profile web add dsh-cursor-swarm        # 第一步：装
```

```yaml
# 第二步：挂。追加到 ~/.dsh/profiles/web/cordis.patch.yml 的数组末尾
- insert:
    - id: cursor-swarm
      name: dsh-cursor-swarm
```

`dsh plugin` 不了解插件树，写成 `- id: cursor-swarm` 会被当成修改已有条目，启动报
`patch: entry "cursor-swarm" not found`——这是实测出来的坑，不是文档抄的。

## 4. 包装层只做薄壳

不要在客户端侧重写动画逻辑，薄壳只做三件事：

1. 确保本地服务在（复用已在跑的，或拉起 `dist/server.mjs`）；
2. 把能力暴露给宿主（MCP 配置 / CLI 说明）；
3. 在说明里写清"什么时候用"：改文字用 `swarm_text`、改颜色用 `swarm_style`、
   插卡片用 `swarm_create`，**不要**直接改源码。

## 5. 安全边界

- 服务默认只绑定 `127.0.0.1`，**没有鉴权**。改成 `0.0.0.0` 只在容器/内网场景下用，
  不要映射到公网。
- 任何能访问本地 MCP/HTTP 的客户端都能改你打开的那个页面；只在可信项目里开。
- 仓库开发用 `:4571`（`npm run dev`），包分发用 `:4587`（`cursor-swarm serve`）；
  两边同时开着也不会串台，但 `SWARM_SERVER` 要指向你真正在用的那个。
