# dsh-cursor-swarm

> **当前状态：源码归档，未发布。** 这个包没有、也暂时无法发布到 npm（发布要求 2FA，账号
> 满足不了），而 DSH 的 `dsh plugin add` 必须从 registry 或一个现成 tarball 路径取包，
> 所以本仓库的接入方式是 **stdio MCP**（`cursor-swarm-mcp`），不是本插件。
> 下面的内容保留给"将来这个包能上 npm"的场景，代码与内核契约都是实测过的。

给 DeepSeek Harness（DSH）的插件：让 agent 在**真实页面上**亲手打字、改样式、改结构——
一群虚拟光标飞过去，逐字敲、逐像素补间，不是录屏，也不是回放。

```
dsh plugin --profile web add dsh-cursor-swarm
```

装完在 DSH 里让它"把标题改一下，并插一张卡片"，它会先调 `swarm_page` 给你一个页面地址，
你打开那个地址，光标就在页面上动起来了。

---

## 它到底做了什么

DSH 里"一切皆插件"。这个插件只做两件事：

1. 往 `ctx.tools` 注册 9 个工具（`swarm_*`）；
2. 第一次调用工具时，如果本机没有 cursor-swarm 服务，就**自动拉起一个子进程**并等它就绪；
   插件卸载时再把它关掉。

服务自己托管一个 playground 页面（`http://127.0.0.1:4587/`），所以你不需要 Vite、
也不需要改自己项目的任何代码。想在自己的页面上用，见下面的"接自己的页面"。

## 安装（两步，缺一不可）

`dsh plugin add` 只负责把包装进 profile 的 `node_modules`，**不会**把它挂载进插件树。
所以：

**第一步，装包：**

```bash
dsh plugin --profile web add dsh-cursor-swarm
# 桌面端也可以在 设置 → 插件 → 添加插件 里粘贴包名 dsh-cursor-swarm
```

**第二步，挂载。** 打开 `~/.dsh/profiles/web/cordis.patch.yml`（Windows 是
`C:\Users\<你>\.dsh\profiles\web\cordis.patch.yml`），把这两行加进那个 YAML 数组末尾：

```yaml
- insert:
    - id: cursor-swarm
      name: dsh-cursor-swarm
```

注意必须是 `insert` 形式。直接写成 `- id: cursor-swarm` 会被当成"修改已存在的条目"，
启动时报 `patch: entry "cursor-swarm" not found`。

**第三步，重启 DSH**，然后确认它真的进了插件树：

```bash
dsh --profile web --dump-config
# 输出里应该出现：  - id: cursor-swarm / name: dsh-cursor-swarm
```

要求：Node.js `^22.19` 或 `>=24`（DSH 本身的要求）。插件依赖里已经带上
`cursor-swarm-agent`，不需要你另外装核心包。

> 如果 `dsh plugin add` 报 `EBADF: bad file descriptor, symlink ...`，是 Windows 上
> pnpm 建符号链接失败（未开启开发者模式 / 非管理员）。开启"设置 → 系统 → 开发者选项"
> 后再试，或在 profile 目录里手动 `npm install` 替代这一步。

## 9 个工具

| 工具 | 什么时候用 | 必填参数 |
| --- | --- | --- |
| `swarm_page` | 先调它，拿到要打开的页面地址；`clients: 0` 时也调它 | — |
| `swarm_text` | 让用户看见一段文案被逐字改写 | `selector` `text` |
| `swarm_style` | 让用户看见一处样式被补间过去 | `selector` `prop` `value` |
| `swarm_create` | 插一张卡片，周围元素 FLIP 补位 | `parent` |
| `swarm_delete` | 删一个节点，兄弟节点补位 | `selector` `parent` |
| `swarm_move` | 跨父容器移动，两个父容器一起补位 | `selector` `fromParent` `toParent` |
| `swarm_reorder` | 重排子节点（必须列出全部子节点） | `parent` `order` |
| `swarm_file` | 把一次源码改动的 before/after 交给服务，由它 diff 成 op | `file` `before` `after` |
| `swarm_health` | 探活：端口、连了几个页面、最近 batch | — |

每个工具都返回一个 JSON 字符串：

```json
{
  "ok": true,
  "batchId": "batch-7",
  "ops": 1,
  "clients": 1,
  "broadcast": true,
  "page": "http://127.0.0.1:4587/"
}
```

`broadcast: false` 表示**没有页面连上**，动画等于没播。这时返回里会多一个 `hint`，
告诉模型先让你打开页面——这条路径是故意写死的，免得 agent 假装成功。

## 配置（环境变量）

| 变量 | 默认 | 作用 |
| --- | --- | --- |
| `CURSOR_SWARM_PORT` | `4587` | 服务端口 |
| `CURSOR_SWARM_HOST` | `127.0.0.1` | 监听地址；远程/容器里跑要改成 `0.0.0.0` |
| `CURSOR_SWARM_SERVER` | 空 | 直接指定服务地址（比如你已经手动起了一个） |
| `CURSOR_SWARM_AUTOSTART` | `1` | 设成 `0` 就完全由你自己管服务的生命周期 |
| `CURSOR_SWARM_DEBUG` | `0` | 设成 `1` 把子进程日志打到终端 |

## 接自己的页面

playground 只是开箱即用的靶子。要让光标动你自己的项目页面，二选一：

1. **Vite 项目**（能用上源码 diff 回放）：

   ```bash
   npm i -D cursor-swarm-agent
   ```

   ```ts
   // vite.config.ts
   import cursorSwarm from 'cursor-swarm-agent/vite';

   export default {
     plugins: [cursorSwarm({ serverUrl: 'http://127.0.0.1:4587', wsUrl: 'ws://127.0.0.1:4587/ws' })],
   };
   ```

2. **非 Vite / 纯 HTML**：服务自己提供 overlay 脚本，加一行即可：

   ```html
   <script>window.__CURSOR_SWARM_WS__ = 'ws://127.0.0.1:4587/ws';</script>
   <script src="http://127.0.0.1:4587/overlay.js" defer></script>
   ```

## 它碰了什么（权限说明）

- **进程**：spawn 一个 `node …/dist/server.mjs` 子进程，插件卸载时 kill 掉。
- **网络**：只监听 `127.0.0.1`（除非你改 `HOST`），只跟本机浏览器建立 WebSocket。
- **文件**：只读自己包内的 `dist/`、`static/`，不读写你的项目文件。
  `swarm_file` 处理的是你**传进来的字符串**，服务不会去读磁盘。
- **凭据**：不使用、不存储任何密钥。

## 不支持的场景

- iframe / object / embed 内部的目标（跨文档，光标进不去）。
- Shadow DOM 内部（只按 `querySelector` 在主文档树里找）。
- canvas / 视频画面 / 图片像素（只能改 DOM 与 CSS，不进 WebGL）。
- 远程/容器里跑 DSH 而浏览器在另一台机器：`127.0.0.1` 不通，需要 `CURSOR_SWARM_HOST=0.0.0.0`
  并把地址换成那台机器的 IP——目前没有内置鉴权，别暴露到公网。

## 排查

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 工具报 `service did not answer` | 端口被占 | 设 `CURSOR_SWARM_PORT=4588`，或先手动起服务 |
| 一直 `broadcast: false` | 没有页面连上 | 打开 `swarm_page` 返回的地址 |
| 页面打开是 404 | 装的是旧包 | `npm run build:pkg` 后重装，或重装插件 |
| 卸载后端口还被占 | 服务是你自己起的 | 插件只关自己起的进程，手动的自己停 |

## 卸载

```bash
dsh plugin --profile web remove dsh-cursor-swarm
```

插件卸载会 dispose 掉它注册的 9 个工具，并关掉它启动的服务。

## License

MIT © 2026 cursor-swarm-agent contributors
