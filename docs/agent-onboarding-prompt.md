# 一条龙提示词：让别人的 agent 自动注册并使用 cursor-swarm MCP

> 给别人的版本不包含任何本机绝对路径。`cursor-swarm init` 会在**对方自己的机器**上生成路径；不要复制别人的 `.trae/mcp.json`。

仓库地址：

- GitHub：`https://github.com/xlly001/cursor-swarm-agent`
- Gitee：`https://gitee.com/xllyxx/cursor-swarm-agent`

> 下面命令里的 `<repo>` 换成上面任一地址即可。想生成**不含本机路径**的 MCP 配置，发布后跑 `npx -y cursor-swarm-agent init --npx`；源码未发布时，`init` 会在对方机器上生成本机路径，这是正常的。

## 短版（直接复制给 agent）

```text
你是网页设计 agent。请把 cursor-swarm 注册成本地 MCP，并在之后每次设计网页时自动使用，不要等我提醒。

初始化（二选一）：
A. 已发布到 npm：
   1. `npx -y cursor-swarm-agent init`
   2. `npx -y cursor-swarm-agent serve --port 4587`
   3. `npx -y cursor-swarm-agent doctor`
B. 还没发布、用源码：
   1. `git clone https://github.com/xlly001/cursor-swarm-agent.git`（或 `https://gitee.com/xllyxx/cursor-swarm-agent.git`），然后 `cd cursor-swarm-agent && npm install`
   2. `node bin/cursor-swarm.mjs init`（在你自己的机器上生成配置）
   3. `node bin/cursor-swarm.mjs serve --port 4587`
   4. `node bin/cursor-swarm.mjs doctor`

打开 http://127.0.0.1:4587/，确认页面已连接。

之后每次网页设计：
4. 先调 `swarm_page`，再按 `swarm_create`（建区块/卡片）→ `swarm_text`（逐字改文案）→ `swarm_style`（改 CSS 变量/颜色/间距）→ `swarm_move`/`swarm_delete` 的顺序完成页面。
5. 每批操作后检查 `broadcast` 和 `clients`；`broadcast:false` 时先打开页面再重试，不要假装成功。
6. MCP 不可用时才用 CLI 或改源码，并说明原因。

边界：光标只改 DOM/CSS；3D/WebGL 需要页面做 DOM→Three.js 桥；iframe/Shadow DOM 内部不支持；本地服务只监听本机。
```

## 方式 A：npm 发布后（推荐给所有人）

```bash
npx -y cursor-swarm-agent@0.1.0 init
npx -y cursor-swarm-agent@0.1.0 serve --port 4587
npx -y cursor-swarm-agent@0.1.0 doctor
```

`init` 会自动写：

- `.trae/mcp.json`（TRAE）
- `.cursor/mcp.json`（Cursor）
- `.mcp.json`（Claude Code）
- `.vscode/mcp.json`（VS Code）

这些文件里是 `npx -y cursor-swarm-agent mcp`，不含任何本机路径。

Codex CLI 加到 `~/.codex/config.toml`：

```toml
[mcp_servers.cursor-swarm]
command = "npx"
args = ["-y", "cursor-swarm-agent", "mcp"]
env = { SWARM_SERVER = "http://127.0.0.1:4587" }
```

> Windows 客户端如果找不到 `npx`，把 `command` 改成 `"npx.cmd"`；或者全局安装后用 `"cursor-swarm"` / `"cursor-swarm-mcp"`。

## 方式 B：源码版（还没发布到 npm 时）

```bash
git clone https://github.com/xlly001/cursor-swarm-agent.git
# 或
git clone https://gitee.com/xllyxx/cursor-swarm-agent.git
cd cursor-swarm-agent
npm install

# 在“你自己的机器”上生成 MCP 配置（会写你这台机器的 node 路径）
node bin/cursor-swarm.mjs init

node bin/cursor-swarm.mjs serve --port 4587
node bin/cursor-swarm.mjs doctor
```

如果你不想让 `init` 写绝对路径，可以手动用相对路径（客户端必须从仓库根目录启动）：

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

## 手动 MCP 配置模板

### 可移植（npm 发布后）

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

### 源码相对路径（不写死机器路径）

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

## 自动使用规则

把下面这段写进项目的 `AGENTS.md`（本仓库已有 [AGENTS.md](../AGENTS.md)）：

```text
当用户要求网页设计/改版时，默认使用 cursor-swarm：
1. 确保服务在跑（`npx -y cursor-swarm-agent serve --port 4587`，源码用 `node bin/cursor-swarm.mjs serve --port 4587`）；
2. 打开 http://127.0.0.1:4587/；
3. 先 swarm_page，再 swarm_create / swarm_text / swarm_style；
4. broadcast:false 时先修页面连接，不要假装成功；
5. 只有 MCP 不可用时才用 CLI 或改源码，并说明原因。
```

TRAE 的项目规则可以再放一份 `.trae/rules/cursor-swarm.md`；内容同上。

## 边界

- 光标只编辑 DOM/CSS；3D/WebGL 需要页面暴露 DOM 场景图，由页面编译成 Three.js 网格。
- iframe 内部、Shadow DOM 内部不支持或降级。
- 本地服务没有鉴权，只监听 `127.0.0.1`；不要改成 `0.0.0.0` 暴露到局域网。
- 这是“让用户看见改动过程”的层，不是替代源码编辑；用户明确要改源码时，直接改源码并说明。
