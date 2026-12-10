# 复杂实时建站演示提示词（NEXUS）

把下面「复制版」整段粘给 TRAE / agent。它会：

1. 起 cursor-swarm 本地服务；
2. 新建一个真实 Vite 页面 `demo/nexus-site/`；
3. 用 9 个 slot 并行创建 9 个区块；
4. 用一批 40+ 个 text/style 操作让 20+ 个光标同时工作；
5. 把代码量顶到 120+ 行，让光标池涨到 28 个左右；
6. 留一个 `npm run demo:nexus`，你直接开录。

页面是完整的 AI 产品站：导航、Hero、实时指标、6 张 bento 卡、时间线、三档 pricing、testimonial、CTA、footer。所有图形用 CSS/SVG，不依赖外部图片或 CDN。

---

## 复制版提示词

```text
你是网页设计 agent。请在当前仓库用 cursor-swarm 建一个完整、炫酷的 AI 产品站，并用“多光标同时工作”的方式完成。不要用 npm 包/npx，直接用仓库源码。

0. 环境
- 如果还没装：`npm install && npm run build:pkg`
- 起服务：`node bin/cursor-swarm.mjs serve --port 4587`
- 打开 http://127.0.0.1:4587/，确认页面已连接；`node bin/cursor-swarm.mjs doctor`
- 如果 page 未连接，先打开 playground，再重试。

1. 新建页面
- 目录：`demo/nexus-site/`
- 文件：`index.html`、`style.css`、`main.js`、`vite.config.ts`、`build.mjs`
- Vite 端口 5200；cursor-swarm 插件指向 `http://127.0.0.1:4587` 和 `ws://127.0.0.1:4587/ws`
- 页面通过 `window.__CURSOR_SWARM_CODE_VOLUME__ = 120` 把光标池顶到 28 个左右
- 页面不能引用外部图片、字体、CDN；所有图形用 CSS/SVG

2. 视觉
- 深色底 `#05070d`，主色 `#5B8CFF`，副色 `#A855F7`，文字 `#EAF2FF`，muted `#8FA3C4`
- 背景：径向渐变 + 1px 网格 + 慢速 aurora；卡片用玻璃拟态、1px 边框、柔和阴影
- 标题用系统无衬线，字重 800，字距 -0.04em；代码/数字用等宽
- 按钮：主按钮渐变，次按钮描边；hover 有轻微位移和光晕
- 所有区块都要有入场动画；hero mesh、bento 卡、pricing 高亮、CTA 渐变持续动画

3. 页面结构（9 个 slot，全部 `display: contents`）
- `#slot-nav`：NEXUS logo、Product / Solutions / Docs / Pricing、状态 pill “ALL SYSTEMS LIVE”、Start free
- `#slot-hero`：eyebrow “AGENT CONTROL PLANE”；h1 “让一群 agent 在同一块画布上工作”；副标题；两个 CTA；右侧 SVG agent mesh（12 个节点 + 18 条连线）和 3 张浮动卡
- `#slot-metrics`：4 个指标卡：并发光标 24、每分钟操作 1.2k、p95 16ms、布局保真 99.9%（标注 demo）
- `#slot-bento`：6 张卡（1 张大卡 + 5 张普通卡）：Real-time DOM、Multi-cursor scheduler、MCP / DSH、3D bridge、Replay / audit、Guardrails
- `#slot-timeline`：4 步：Prompt → Plan → Swarm → Verify，带进度线和编号
- `#slot-pricing`：Hobby $0、Pro $24（高亮）、Scale Contact；每档 3 条 feature
- `#slot-social`：一句 testimonial + 姓名/职位 + 5 个 logo 文字的 marquee
- `#slot-cta`：大标题“把‘看起来改了’变成‘真的改了’” + 按钮
- `#slot-footer`：4 列链接 + 版权 + “built with cursor-swarm”

4. 多光标编排（关键）
- 先一次性发 9 个 create op，parent 分别是上面的 slot，不要一个个等 idle；这样 9 个光标会同时建区块
- 再发一批 40+ 个 text/style op，所有 selector 不重复；让 20+ 个光标同时打字、插卡、改色
- text 至少覆盖：nav 4 个链接、hero 标题/副标题/2 个按钮、4 个指标 label+value、6 张 bento 的标题+正文、timeline 4 步、pricing 3 档、testimonial、CTA、footer
- style 至少覆盖：`--accent`、`--accent-2`、主按钮、次按钮、bento 卡边框/背景、metrics 高亮、pricing 高亮、mesh 描边、footer 分隔线
- 最后一批把主题从蓝紫推到青粉（`--accent: #22D3EE`，`--accent-2: #F472B6`），让整站同时换色
- 每批后检查 `broadcast` 和 `clients`；`broadcast:false` 时先打开页面再重试，不要假装成功
- `build.mjs` 用同一套数组生成 op，不要手写 40 段重复代码；支持 `node demo/nexus-site/build.mjs` 一键重放

5. 动画
- 每个 section 入场：opacity + translateY
- hero mesh：节点脉冲、连线缓慢流动、整组轻微漂浮
- metrics：数字高亮脉冲
- bento 卡：错峰浮动，边框有渐变光
- pricing：中间档呼吸光晕
- CTA：渐变缓慢移动
- marquee：无缝滚动
- 不要引入 GSAP / 外部动画库

6. 录制编排（给你自己录）
- 0–2s：空画板 + 顶部 “TRAE 实战 · 实时建站”
- 2–5s：9 个区块并行出现
- 5–15s：40+ 操作同时进行，20+ 光标一起动
- 15–20s：主题色蓝紫 → 青粉，滚动展示 bento/pricing
- 20–25s：成品 hold，所有层继续动画
- 1440×900 或 1920×1080，25/30fps；不出现聊天窗口、二维码、外链、其他平台水印
- 页面里的指标数字是演示占位，不要当成真实产品数据

7. 验收
- 峰值 20+ 光标同时工作
- 一批 40+ 操作，不排队等
- `broadcast: true`、`clients >= 1`
- 无 pageerror / console error
- 1440×900 下完整一屏能看到 nav/hero/metrics/bento 开头
- 页面没有任何外部图片、字体、CDN 请求

先给我目录结构、build.mjs 的 op 数量统计和运行命令，再开始改代码。
```

---

## 录制时怎么讲

- 先给“空画板”一个镜头，强调不是放视频。
- 区块并行出现时，镜头不要切太快；让观众看到 9 个光标分别在 9 个区块上动手。
- 40+ 操作那一批，镜头停 3–5 秒，让观众看清“很多光标同时在打字/改色/插卡”。
- 主题色切换放在最后，作为“整站一起变”的记忆点。
- 结尾给完整成品 2 秒，不要只截一半。

## 备注

- 页面里的指标是设计占位，帖子正文已注明“演示占位”，不要把它说成真实产品数据。
- 不要为了帧率删动画；先保证 20+ 光标同时动，再调细节。
- 如果录 9:16 竖屏，把 bento 改成两列、hero 改成上下堆叠；不要直接裁 16:9。
