# 演示脚本：三段一键触发（不录屏）

三个场景都是「命令跑在本地服务上，页面自己动画，人只看不录」。脚本只调用现有的
`POST /apply`（请求体 `{ source, ops }`，与 `cli/swarm.ts` 完全同构），不改服务、
调度器和 overlay 的任何语义。

- 脚本：`scripts/demo-scenarios.mjs`
- 服务端口 `4590`，页面端口 `5190`（本模块专用；不要用 4571 / 5173 / 5174 / 5175）
- 断言脚本：`node scripts/with-lock.mjs test -- node test/demo-script.e2e.mjs`

## 0 前置（每次演示前一次性准备）

终端 1（服务）：

```powershell
$env:SWARM_PORT=4590; npx tsx server/index.ts
```

```bash
SWARM_PORT=4590 npx tsx server/index.ts
```

终端 2（页面）：

```powershell
npx vite --port 5190 --strictPort
```

浏览器打开（不能只开 `5190/`，否则 overlay 会连回 4571）：

```
http://127.0.0.1:5190/?swarmWs=ws://127.0.0.1:4590/ws
```

终端 3 执行下面 A / B / C 的命令。脚本默认 `--base http://127.0.0.1:4590`，
也可以用 `--base http://127.0.0.1:4571` 指到别的实例。

通用参数：

| 参数 | 含义 |
| --- | --- |
| `A` / `B` / `C` | 场景；其他值退出码 2 |
| `--text, -t "…"` | A 的一句话需求（缺省为「做一个 AI 记账工具的落地页」） |
| `--base, -b <url>` | 本地服务地址，默认 `http://127.0.0.1:4590`，`SWARM_SERVER` 优先 |
| `--lang zh\|en` | 文案语言，默认 `zh` |
| `--dry` | 只打印 JSON 载荷，不发请求 |
| `--reset` | 仅 A：先删除已存在的 `#landing` 再重建（首次运行为空时这条删除会记为 failed） |

**每条命令的通用失败判据**（任一不满足即判失败）：

1. 退出码 0，末行是 `OK <batch> · N op(s) · 1 browser(s)`；出现 `no browser attached`
   说明页面没连上 4590（检查页面 URL 里的 `swarmWs`）。
2. 页面 HUD 的批次计数在 60s 内走到 `N / N`，且没有 failed 计数。
3. 页面里没有残留的 `.cs-create-ghost`（画框残影）或删除红框。
4. 浏览器 console 无业务报错（只有 favicon / 404 可忽略）。

## A · 一句话长整块页面

```powershell
node scripts/demo-scenarios.mjs A --text "做一个 AI 记账工具的落地页"
```

- 载荷：`13` 个 create（1 个 `#landing` 容器 + 12 段）+ `22` 个 text，共 `35` op，
  一次请求发出。12 段 = hero / features×3 / logos 条 / testimonial / pricing×2 /
  faq×2 / cta / footer（题面列了 11 个命名段，第 12 段是 features 与 testimonial
  之间的 logo 条，用来凑满 12 段并要求「至少 12 段」）。
- 顺序：容器 → 12 段按 `deps` 串行进场（每段 create 都锁 `parent:#landing`，天然
  一段接一段）→ 每段正文由空闲光标并行逐字敲出。一次容器画框约 2–3s，之后每段
  画框 + 入场约 1.9–2.5s，所以**整段演示约 35s**，不是「几秒出整页」。
- 命令输出示例：`OK batch-1 · 35 op(s) · 1 browser(s)`。

预期画面（时间从命令发出算起，括号里的段数/完成数来自 e2e 逐 500ms 采样，
完整采样见文末「实测记录」）：

| 时间 | 画面 | 光标 |
| --- | --- | --- |
| 0s | `main` 底部出现蓝色画框，`#landing` 容器正在被拉出来；页面自动下滚到插入点 | 1 个光标 drawing（按住画框），其余在漂 |
| 2s | 容器画框仍在进行（约 4s 才落位，sections 0，hero 0 字）——此时不该有任何段落出现 | 1 个 drawing，别处 idle |
| 5s | 容器落位（深色圆角条）；第 1 段 hero 画框落位并淡入（sections 1）；hero 标题 16 字逐字出现 | 1 个 drawing（features-1）+ 1 个 typing，busy 2 |
| 10s | sections 3 / done 7：hero 与 features×2 已进场，hero 标题 + 副标题 54 字打完；第 4 段在画框，页面滚到中段 | 1–2 个 busy：drawing + 偶发 typing |
| 15s | sections 5 / done 13：features-3 与 logos 条进场，页面在中段；pricing-1 正在画框 | 1 个 drawing 为主，间隙 1 个 typing，busy 1–3 |
| 20s | sections 7 / done 18：testimonial、pricing-1 落位，pricing-2 画框中；faq 与 cta、footer 都还没有 | 1 个 drawing（偶发 2–3 个并发打字） |
| 约 33s（补充） | sections 12：footer 是最后一段，画框落位、文案开始逐字；HUD 还有 1 个 running | 1 个 typing |
| 约 35s（收尾） | 12 段全部落位、footer 文案打完，HUD `35 / 35`；`#landing` 高约 12 屏 | 全部 idle，群体回落到最低规模 |

最终断言（浏览器 console 或 e2e）：

```js
document.querySelectorAll('[data-lp-section]').length            // 12
document.querySelector('[data-sw-id="lp-hero-title"]').textContent
// "AI 记账工具：一句话，整页落地"
document.querySelector('[data-sw-id="lp-hero-lede"]').textContent
// "需求原文：做一个 AI 记账工具的落地页"
document.querySelectorAll('.cs-create-ghost').length             // 0
```

失败判据（除通用项外）：

1. 段落数 < 12，或 `#landing` 不在 `<main>` 里。
2. hero 标题 / 副标题与上表不一致（说明 text op 没跑完或被别家批次污染）。
3. 任一 op 在队列里是 `failed`（常见：`#landing` 不存在时用了 `--reset`，或并发跑了两条 A 造成重复 `data-sw-id`）。
4. 时间线里从未出现 `drawing` 或 `typing`（说明动画被暂停/被 HUD 关了）。
5. 60s 后仍有 `queued`/`running`（调度被别的批次锁死）。

重置：

- 推荐刷新页面（F5 / Ctrl+R）：所有改动只存在于内存 DOM，刷新即回到 `index.html` 原状。
- 或者 `node scripts/demo-scenarios.mjs A --reset`：先删 `#landing` 再重建；若页面本来
  就没有 `#landing`，那条删除任务会记 1 个 failed（无害，后续 35 op 照常）。

## B · 改文案与样式

```powershell
node scripts/demo-scenarios.mjs B
```

- 载荷：`6` 个 op，4 个内容步骤 + 1 次准备（一次请求，脚本内 `order` 排好）：
  1. 准备（1 个光标）：在 `.panel__copy` 里插入 `#lp-stage`，里面是演示按钮
     `#lp-page-cta` 与一张灰卡 `#lp-tw-old`（旧 class `bg-slate-800`）。
  2. 按钮文案（1 个光标）：`#lp-page-cta` 逐字改成「免费试用 30 天」。
  3. 标题文案（1 个光标）：`#hero-title` 逐字改成「一句话生成的落地页，正在被光标改写」。
  4. 卡片颜色（1 个光标）：style op 把 `[data-sw-id="card-text"]` 的**内联** background
     改成 `#14352b`，色块 chip 从光标飞到卡片。
  5. class（2 个光标接力）：旧卡 `#lp-tw-old` 被删除，新卡 `#lp-tw-card`
     （`lp-card rounded-2xl bg-emerald-500 p-5 text-white shadow-lg`）在同一位置插入。

第 3、4 步没有依赖，会和第 1 步**同时开工**（实测 0–2s 三个光标同时 busy：
drawing + typing + styling），第 2 步用 `deps` 等 stage 落位后才开始打字。

关于第 5 步的实现边界：引擎目前没有「属性级变更」op（class/attr 变更属于并行模块 06
的 `client/style-animator.ts`），所以这一步用「删除旧节点 + 插入新节点」完成：文案不变，
class 串整体替换，同时给新节点写等价的 inline 样式（页面没接 Tailwind，class 本身不会
自己产生视觉，inline 才是可见的那一层）。新旧节点故意用**不同的 `data-sw-id`**
（`lp-tw-old` / `lp-tw-card`）：`normalizeOps` 会给「碰到的每个 create selector」补
依赖，同批次里 delete 和 create 用同一个 selector 会互相等待、双双卡在队列里。
因此**这一步是 2 个光标**，其余 4 步严格 1 个光标。class 的最终断言仍然成立
（`className` 精确匹配）。

预期画面：

| 时间 | 画面 | 光标 |
| --- | --- | --- |
| 0s | 面板文案下方出现蓝色画框（stage 容器：按钮 + 灰卡）；**同一时刻**顶部 `#hero-title` 开始逐字改写，`card-text` 上飞入色块 chip | 3 个 busy：drawing + typing + styling |
| 2s | stage 仍在画框（约 3s 落位）；标题字符串已换到一半；chip 碰到卡片，背景 360ms 过渡到 `#14352b` | 3 个 busy，同上 |
| 5s | 按钮文案从「立即体验」逐字变成「免费试用 30 天」（约 4–5s 打完）；旧灰卡 4s 起被红框选中、缩放退场；新卡开始画框 | 1 个 deleting → 1 个 drawing + 1 个 typing，busy 2–3 |
| 10s | 全部动作已结束（整段约 7.5s）；新卡淡入完成、class 串换好，HUD `41 / 41` | 全部 idle |
| 15s | 静止画面，与 10s 完全相同：标题、按钮、卡片色、class 都已是新值 | 全部 idle |
| 20s | 静止画面，同上 | 全部 idle |

关键点：B 是**一次性全发**，不是按秒排队，0s 就该看到三个光标同时动；若 2s 时
只有 1 个光标在动，说明服务端只广播了 1 个 op，或被别家批次锁住。

最终断言：

```js
document.querySelector('#hero-title').textContent
// "一句话生成的落地页，正在被光标改写"
document.querySelector('[data-sw-id="lp-page-cta"]').textContent  // "免费试用 30 天"
getComputedStyle(document.querySelector('[data-sw-id="card-text"]')).backgroundColor
// "rgb(20, 53, 43)"  (#14352b)
document.querySelector('[data-sw-id="lp-tw-card"]').className
// "lp-card rounded-2xl bg-emerald-500 p-5 text-white shadow-lg"
getComputedStyle(document.querySelector('[data-sw-id="lp-tw-card"]')).backgroundColor
// "rgb(16, 185, 129)"  (bg-emerald-500 的 inline 等价)
document.querySelectorAll('[data-sw-id="lp-tw-card"]').length     // 1
document.querySelectorAll('[data-sw-id="lp-tw-old"]').length      // 0（旧卡已删）
```

失败判据（除通用项外）：

1. 标题或按钮文案不是上表字符串（被 i18n 重刷或 text op 失败）。
2. 卡片 computed background 不是 `rgb(20, 53, 43)`（style op 没派发，或选择器写错）。
3. class 串不是目标值，或同名 `data-sw-id` 出现 2 个（旧卡没删干净 / 重复跑 B）。
4. 页面报 `style target not found`（说明 `card-text` 已被别的模块删掉）。

重置：刷新页面。B 会重建 `#lp-stage` 与 `#lp-tw-card`，重复跑会撞 `data-sw-id`，
必须刷新后再跑。

## C · 结构化增删重排

```powershell
node scripts/demo-scenarios.mjs C
```

- 载荷：`6` 个 op —— 新增 3 张卡（`#lp-item-1..3`，index 4/5/6）→ 删除 `#lp-item-2`
  → 把 `#lp-item-1` 移动进 `.panel`（index 1）→ 重排 `#grid` 为
  `card-schedule, card-text, card-ops, card-structure, lp-item-3`。
- 顺序用 `deps` 显式串成一条链（create1 → create2 → create3 → delete → move →
  reorder）。只靠 `parent:#grid` 的锁只能保证串行，选谁先跑由调度打分决定，实测
  会出现「删除抢在第三张卡进场之前」；串上 deps 后叙事顺序固定为「加 3 → 删 1 →
  移 1 → 重排」。

预期画面（每张新卡约 1.8–2s，整段约 11s）：

| 时间 | 画面 | 光标 |
| --- | --- | --- |
| 0s | 卡片网格尾部出现蓝色画框，第 1 张新卡（编号 05）拉起 | 1 个 drawing |
| 2s | 05 的画框即将合拢（约 3s 落位），网格仍是 4 张主卡 + 一张半透明画框 | 1 个 drawing，其余 idle |
| 5s | 05 落位（网格 5 张）、06 也落位（约 5s）；07 画框开始，三张新卡都是绿色描边 | 1 个 drawing |
| 10s | 三张新卡全部落位（约 7s）；06（`#lp-item-2`）在 7–9s 被红框选中并缩放消失、后方卡片 FLIP 合拢；此时 05 正被拖进 `.panel` 第一位（约 10s 完成），网格剩 5 张 | 1 个 moving |
| 15s | 全部结束（重排 10–11s 完成）：网格顺序 `schedule, text, ops, structure, item3`，面板里多 1 张，FLIP 无跳变 | 全部 idle |
| 20s | 静止画面，与 15s 相同 | 全部 idle |
| 约 11s（收尾） | HUD `47 / 47`，网格 5 张、`.panel` 里 `lp-item-1` 就位 | 全部 idle |

最终断言：

```js
[...document.querySelector('[data-sw-id="grid"]').children]
  .map((el) => el.dataset.swId)
// ["card-schedule","card-text","card-ops","card-structure","lp-item-3"]
document.querySelectorAll('[data-sw-id="lp-item-2"]').length      // 0
document.querySelector('.panel [data-sw-id="lp-item-1"]')         // 存在
document.querySelector('[data-sw-id="grid"]').children.length     // 5
```

失败判据（除通用项外）：

1. 网格顺序与上表不一致（reorder 的 `items` 漏了某个子节点，页面会在 console 里
   报 `reorder order incomplete`）。
2. `lp-item-2` 还在，或网格不是 5 张（删除 / 移动没跑）。
3. `lp-item-1` 不在 `.panel` 里（move 的 `fromParentSelector` 写错会被判
   `reorder child is not inside`）。
4. 卡片总数不对：基线 4 张 + 新增 3 张 - 删 1 张 = 6 张，其中 1 张在面板。

重置：刷新页面。C 改的是既有卡片的位置和数量，重复跑会找不到 `lp-item-2` /
`lp-item-1`；刷新后重跑最干净。

## 附：为什么这样设计

- **不录屏**：三段都是「真实 op → 真实调度 → 真实逐字动画」，画面由页面自己产生；
  文档给的是逐秒预期，用来人工比对，不产出视频。
- **A 的 12 段**：题面列了 11 个命名段，验收要求「至少 12 段」，所以补一段 logo 条；
  12 段都带 `data-lp-section`，断言只数这个属性。
- **一段一句需求**：脚本没有接 LLM，`--text` 会被回显到 hero 副标题，并抽出产品名
  （「做一个 AI 记账工具的落地页」→「AI 记账工具」）用在 hero 标题；其余段落是
  zh/en 模板文案（`--lang`），这是脚本能力边界，不假装是模型写作。
- **B 的 class 步**：见上文，依赖并行模块 06 的属性级 op；那之前用 delete+create
  重建节点，class 串与 inline 等价样式一起换。
- **公共文件零改动**：`shared/types.ts`、`server/index.ts`、`package.json`、
  `client/overlay.ts`、`cli/swarm.ts` 的语义都没有动；脚本只发 `/apply`。

## 实测记录

`node scripts/with-lock.mjs test -- node test/demo-script.e2e.mjs`（2026-12-10，
退出码 0，末行 `DEMO SCRIPT E2E PASSED`）的真实采样，逐秒表就是按这些数字校准的：

- **A**：1–3s sections 0（只有容器画框，done 1 @4s）→ 5s 1 段 → 7s 2 段 → 9s 3 段/
  done 7 → 12s 4 段 → 15s 5 段/done 13 → 20s 7 段/done 18 → 25s 9 段 → 30s 11 段 →
  33s 12 段 → 34s done 34 且 footer 在打字 → 约 35s 全 35 完成。busy 峰值 3，
  actions 采样只有 `drawing` / `typing` / `drawing+typing`。
- **B**：0–2s `drawing+typing+styling` 三光标并行 → 3s done 36（stage 落位）→
  4s `deleting+typing` → 5s done 39 → 6s done 40 且新卡在画框 → 约 7.5s 全 41 完成，
  7s 之后画面静止。最终：`#hero-title` 换成新标题、`#lp-page-cta`=`免费试用 30 天`
  （`<a>`）、`card-text` computed `rgb(20, 53, 43)`、新卡 className 精确匹配、
  inline 背景 `rgb(16, 185, 129)`、`lp-tw-old` 已不存在。
- **C**：0–3s item-1（done 42 @3s）→ 5s item-2（done 43）→ 7s item-3（done 44）→
  7–9s `deleting`（item-2 消失）→ 9–10s `moving`（item-1 进 `.panel`，done 46 @10s）
  → 10–11s 重排完成，HUD `47 / 47`。最终 grid 顺序
  `card-schedule,card-text,card-ops,card-structure,lp-item-3`、5 行、
  `lp-item-2` 不存在、`lp-item-1` 在 `.panel`。

采样行的格式：`A@3s · sections 2 · hero 5 chars · done 4 queued 31 running 2 · busy 3 cursor(s) · actions drawing+typing`。
