# examples/basic — 最小接入示例

一个页面 + 一个 Vite 配置 + 一个投递脚本，演示 cursor-swarm 的三种操作：
`text`（逐字改写）、`style`（改样式）、`create`（插入新节点）。

```
examples/basic/
├── index.html      # 被编辑的页面（含 #ex-title / #ex-badge / #ex-list）
├── vite.config.ts  # 挂载 cursor-swarm 插件，页面端口 5188
├── run.mjs         # 依次投递 3 个操作，打印 3 个 batchId
└── README.md
```

## 1. 启动本地服务（终端 A）

```powershell
$env:SWARM_PORT = "4588"
npm run server
```

看到 `HTTP http://127.0.0.1:4588` 即成功。

## 2. 启动示例页面（终端 B）

```powershell
npx vite --config examples/basic/vite.config.ts
```

打开 <http://127.0.0.1:5188>。页面上会出现底部 HUD 和光标层；插件默认把
`serverUrl` / `wsUrl` 指向 `4588`。

## 3. 投递三个操作（终端 C）

```powershell
node examples/basic/run.mjs
```

预期输出（batchId 数字随服务启动后的批次序号变化）：

```
[examples/basic] service http://127.0.0.1:4588 · clients 1 · uptime 12s
[1/3] text   → batch-1 · 1 op(s) · 1 browser(s)
[2/3] style  → batch-2 · 1 op(s) · 1 browser(s)
[3/3] create → batch-3 · 1 op(s) · 1 browser(s)

[examples/basic] 3 batchIds: batch-1 batch-2 batch-3
[examples/basic] 页面 / page: http://127.0.0.1:5188
```

页面开着时能看到光标依次打字、选中徽章改色、在卡片网格前插入新卡片；
没有页面时三个批次仍会被服务受理，输出 `no browser attached`。

## 三个操作长什么样

| 操作 | JSON 关键字段 | 页面上的效果 |
| --- | --- | --- |
| `text` | `selector`, `beforeText`, `afterText` | `#ex-title` 被逐字重写 |
| `style` | `selector`, `changes[{prop,before,after}]` | `#ex-badge` 背景/文字/描边变色 |
| `create` | `parentSelector`, `index`, `selector`, `html` | `#ex-list` 第 0 位插入 `#ex-card-3` |

完整请求体见 `run.mjs`；协议类型定义见 `shared/types.ts`。

## 常见问题

- `服务不可达`：终端 A 没起，或端口不是 4588。换端口时两边一起改：
  `$env:SWARM_PORT="4599"` + `$env:SWARM_SERVER="http://127.0.0.1:4599"`，页面侧用
  `$env:SWARM_SERVER_URL` / `$env:SWARM_WS_URL`。
- `clients 0`：页面没打开或没连上 WebSocket；先开页面再投递。
- 页面提示 `不支持的目标`：目标是 iframe/object/embed，光标无法进入另一个文档。
- 端口被占用：`EXAMPLE_PORT` 改页面端口，`SWARM_PORT` 改服务端口，保持两者一致。
