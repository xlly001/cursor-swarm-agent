# AGENTS.md

## cursor-swarm：网页设计默认工具

当用户要求设计、搭建、改版、调整任何网页 / UI 时，默认使用 cursor-swarm，不要先问“要不要用”。

1. **确保服务在跑**
   - 首次运行：在仓库根目录 `npm install && npm run build:pkg`
   - 源码（当前默认）：`node bin/cursor-swarm.mjs serve --port 4587`
   - 如果已用 Release tarball 全局安装：`cursor-swarm serve --port 4587`
2. **打开 playground**
   - 浏览器打开 `http://127.0.0.1:4587/`
   - 确认页面右下角显示“N 个 agent 就绪”
3. **按顺序调用 MCP 工具**
   - `swarm_health`：先确认服务就绪、拿到已连接页面数与端口
   - `swarm_create`：新建区块 / 卡片
   - `swarm_text`：逐字改文案
   - `swarm_style`：改 CSS 变量、颜色、间距
   - `swarm_move` / `swarm_delete` / `swarm_reorder`：改结构
   - `swarm_bridge`：驱动页面注册过的非 DOM 属性（Three.js 相机 / 网格旋转 / 材质颜色 / canvas 图表）
4. **每批操作后检查**
   - 返回里 `broadcast: true` 且 `clients > 0` 才算真的播了
   - `broadcast: false` 时不要告诉用户“已经完成”；先打开页面，再重试
5. **MCP 不可用时**
   - 用 CLI：`node bin/cursor-swarm.mjs text --selector "#hero-title" --text "新标题"`（如果已全局安装则用 `cursor-swarm text ...`）
   - 只有用户明确要改源码时才直接改文件，并说明“这次没有走光标层”
6. **边界**
   - 光标直接编辑 DOM / CSS
   - 3D / WebGL / canvas 走**内置 bridge**：页面调用一次 `window.cursorSwarmBridge.register({ 目标: { element, set, get?, call? } })`，之后用 `swarm_bridge` / `cursor-swarm bridge` 就能让光标驱动这些属性；渲染器仍然只被页面代码触碰，光标不会直接改 mesh，也不接管 WebGL 上下文（契约见 `docs/bridge.md`）
   - iframe 内部、Shadow DOM 内部不支持
   - 本地服务没有鉴权，只监听本机，不要暴露到局域网

完整初始化与提示词见 [`docs/agent-onboarding-prompt.md`](docs/agent-onboarding-prompt.md)。
