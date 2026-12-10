# 内置 DOM → 运行时桥

光标只能编辑 DOM。Three.js 的相机、WebGL 的材质、canvas 里画的图表都不在 DOM 里，所以
`swarm_text` / `swarm_style` 这类"查选择器再改节点"的 op 对它们是无效的 —— 除非页面主动把
这些属性**注册**进来。

这就是 `bridge`：产品内置的实时通道，页面注册一次，光标就能飞过去按住拖动，数值在页面自己的
时钟上逐帧补间。

**渲染器始终只被页面代码触碰。** overlay 不知道 Three.js 是什么，它只调用你写的 `set()`。
所以这里不是"光标直接改 mesh"，而是"光标驱动你注册的属性"，你可以在这个函数里做任何事
（改相机、改材质、改图表数据、触发重排）。

## 页面侧：注册一次

```js
window.cursorSwarmBridge.register({
  orbit: {
    element: document.querySelector('canvas'),      // 光标站在哪
    get: () => cameraAngle,                         // 可选：不给 from 时用它读起点
    set: (prop, value) => {                         // 必填：写入
      if (prop === 'azimuth') cameraAngle = value;
      if (prop === 'elevation') cameraHeight = value;
    },
    description: '相机环绕角度',
  },
  'knot-spin': {
    element: document.querySelector('canvas'),
    get: () => spin,
    set: (prop, value) => { spin = value; },
  },
  'knot-color': {
    element: document.querySelector('canvas'),
    set: (prop, value) => { material.color.set(value); },   // value 可能是 "#rrggbb"
  },
  'knot-reset': {
    element: document.querySelector('canvas'),
    call: (method, args) => { if (method === 'reset') { spin = 0; material.color.set('#7dd3fc'); } },
  },
});
```

字段含义：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `element` | 否 | 光标站位的 DOM 节点，通常是画布或画布外层；缺省退化为视口中心 |
| `set(prop, value)` | `tween` / `set` 必填 | 写入一个属性；数字逐帧插值，`#rrggbb` 逐通道插值 |
| `get(prop)` | 否 | 读当前值，作为补间起点；op 里给了 `from` 时优先用 `from` |
| `call(prop, args)` | `call` 必填 | 直接调用页面方法，不走补间 |
| `description` | 否 | 出现在 `cursorSwarmBridge.list()` 里的说明 |

`register()` 返回它接受的键名数组，`unregister(key)` 取消注册，`list()` 列出全部目标
（含 `anchor: true|false`，表示有没有 DOM 锚点）。重复注册同名目标即替换。

overlay 注入是异步的，所以注册要写成"等它出现再注册"，演示页用的就是这个模式：

```js
function registerRuntime() {
  if (!window.cursorSwarmBridge) return false;
  window.cursorSwarmBridge.register({ /* … */ });
  return true;
}
if (!registerRuntime()) {
  const timer = setInterval(() => { if (registerRuntime()) clearInterval(timer); }, 50);
  setTimeout(() => clearInterval(timer), 10000);
}
```

## 投递：三种入口，同一个 op

op 形态：

```json
{
  "kind": "bridge",
  "target": "knot-spin",
  "prop": "spin",
  "selector": "canvas",
  "from": 0,
  "to": 180,
  "duration": 900,
  "action": "tween"
}
```

`action` 三选一：`tween`（默认，补间）、`set`（写一次，时长 0）、`call`（调 `call()`，
`args` 是参数数组）。

- **HTTP**：`POST /apply`，body 就是上面这个对象（或 `[{...}]` 批量）。
- **CLI**：
  ```bash
  cursor-swarm bridge --target knot-spin --prop spin --to 180 --selector canvas --duration 1200
  cursor-swarm bridge --target knot-color --prop color --to "#f472b6"
  cursor-swarm bridge --target knot-reset --prop reset --action call --args '[]'
  ```
- **MCP**：`swarm_bridge`（`target` / `prop` 必填，`selector` 缺省 `body`，其余同名参数）。

## 光标在做什么

一次 bridge 任务的时序是固定的，和其他 op 一样能被暂停、倍速、重放：

1. 飞行 `560ms` 到锚点；
2. 按下（`press = 1`）并带轻微手抖，数值开始按 `easeInOutCubic` 补间，默认 `900ms`；
3. 每帧调用 `set(prop, 插值)`，页面自己决定这一帧画什么；
4. 释放。

`action: 'call'` 时跳过补间，直接 `call(prop, args)`，停留 `220ms` 后释放。锚点缺失不算错误
（比如画布还没布局），光标落到视口中心继续驱动。

同一目标同一属性在队列里互斥（锁键 `bridge:<target>`），不同目标可以并发 —— 于是你能看到
两只光标分别拧相机和旋转网格。

## 边界

- **iframe 内部、Shadow DOM 内部不支持**：光标拿不到里面的坐标，注册了也不会被驱动。
- **渲染器仍然归页面所有**：桥只传递数值，不接管 WebGL 上下文，也不改 mesh 拓扑。
- **不猜属性名**：没有 `set` / `get` / `call` 的目标只会被登记，投递时按"目标未注册 / 无法写入"
  失败，不会退化成猜测性的 DOM 操作。
- **没有注册就等于没有桥**：纯 DOM 页面不需要它，八个 DOM op 照旧工作。

## 现成例子

- `cursor-swarm demo --bridge`（或 `npm run swarm -- demo --bridge`）：在 playground 的循环演示里，每一波除 18 个 DOM 层之外，还会派一只光标去按住立方体旋转、改色。
- `static/playground.html` 的 `#runtime` 区块：CSS 3D 立方体，注册 `cube-spin` /
  `cube-color` / `cube-reset`，不用装 Three.js 就能看桥的效果。
- `demo/threejs/main.js`：真 Three.js（环形结），注册 `orbit` / `knot-spin` /
  `knot-color` / `knot-reset`。
- `test/bridge.e2e.mjs`：真浏览器 + 真服务的验收，12 项断言（注册、投递、working 态、
  中间帧插值、终值、颜色、`call()`、未注册目标不卡队列、无页面/控制台错误）。
