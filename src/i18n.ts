export type Locale = 'zh' | 'en';

export const MESSAGES = {
  zh: {
    'meta.title': 'Cursor Swarm · AI 光标协作编辑',
    'brand.name': 'Cursor Swarm',
    'topbar.badge': 'AI 协作编辑实验',
    'hero.eyebrow': '实时协作 · 浏览器内演示',
    'hero.title': '让 AI 在页面上亲手打字',
    'hero.lede':
      '八个起步、最多四十八个虚拟光标共享一块画布。它们会漂浮、飞向目标、逐字修改文字、插入卡片并拖动颜色——群体规模随积压与滚动速度自动增减，所有动作都由本地 agent 接口驱动。',
    'hero.chip1': '8–48 个光标',
    'hero.chip2': '独立 rAF 引擎',
    'hero.chip3': 'HTTP + WebSocket',
    'card.text.title': '文字动画',
    'card.text.body': 'Range + getClientRects 定位插入点，LCS 字符级 diff，节奏 30–60ms 带抖动。',
    'card.structure.title': '结构动画',
    'card.structure.body': '先画描边，再 scale 0.96 → 1 淡入；周围元素用 FLIP 补位，不会突然跳开。',
    'card.schedule.title': '动态调度',
    'card.schedule.body':
      '闲置光标按视口优先级与距离评分接活；节点级锁与依赖排序保证同一节点不被两个光标同时抢到，积压与滚动速度决定 8–48 的群体规模。',
    'card.ops.title': '删除与重排',
    'card.ops.body': '删除先红色选中再退场；移动与重排保留同一个 DOM 元素，两个父节点的兄弟一起 FLIP 补位。',
    'panel.eyebrow': '现场状态',
    'panel.title': '等待下一条指令',
    'panel.body': '可以改这段文字、插入一张卡片，或者换掉右侧色块的颜色。',
    'panel.watchLabel': '监听通道',
    'panel.watchTarget': '这段文字由 watcher 操作流驱动。',
    'op.unsupported': '不支持的目标',
    'op.unsupportedShadow': '不支持的目标（Shadow DOM）',
    'swatch.label': '样式目标',
    'workspace.rulerTop': '顶部标尺',
    'workspace.rulerLeft': '左侧标尺',
    'workspace.sizeBadge': '选中尺寸',
    'workspace.mediaPlaceholder': '媒体占位',
    'workspace.textGhost': '文本框拖拽',
    'workspace.createGhost': '新建尺寸框',
    'workspace.deleteSelection': '删除选中',
    'hud.aria': 'Cursor Swarm 运行控制',
    'hud.ready': '个 agent 就绪',
    'hud.agents': '个 agent',
    'hud.layers': '层',
    'hud.offline': '服务离线，重连中',
    'hud.pause': '暂停',
    'hud.resume': '继续',
    'hud.speed': '速度',
    'hud.sound': '声音',
    'hud.mute': '静音',
    'hud.soundOn': '声音开',
    'hud.soundOff': '静音',
    'hud.hide': '隐藏',
    'hud.show': '显示控制',
    'hud.pausedNote': '已暂停',
    'bench.aria': '压力测试节点列表',
    'cursor.action.typing': '打字',
    'cursor.action.drawing': '画框',
    'cursor.action.moving': '移动',
    'cursor.action.deleting': '删除',
    'cursor.action.styling': '改样式',
    'hud.volume': '音量',
    'footer.note': '本地原型 · 无远程请求 · 视觉与引擎代码均为本项目手写',
  },
  en: {
    'meta.title': 'Cursor Swarm · AI cursors edit the live page',
    'brand.name': 'Cursor Swarm',
    'topbar.badge': 'AI collaborative editing experiment',
    'hero.eyebrow': 'Realtime collaboration · in-browser demo',
    'hero.title': 'Let AI type on the page with its own hands',
    'hero.lede':
      'Eight to forty-eight virtual cursors share one canvas. They float, fly to targets, type character by character, insert cards and drag colors — the pool grows and shrinks with the backlog and the scroll speed, all driven by a local agent API.',
    'hero.chip1': '8–48 cursors',
    'hero.chip2': 'Standalone rAF loop',
    'hero.chip3': 'HTTP + WebSocket',
    'card.text.title': 'Text animation',
    'card.text.body': 'Range + getClientRects locate the caret; an LCS character diff drives 30–60ms jittered typing.',
    'card.structure.title': 'Structure animation',
    'card.structure.body': 'Draw the outline, scale 0.96 → 1 and fade in; FLIP keeps the neighbours steady.',
    'card.schedule.title': 'Dynamic scheduling',
    'card.schedule.body':
      'Idle cursors are scored by viewport priority and distance; node-level locks and dependency ordering keep two cursors off the same node, and the backlog plus scroll speed size the pool at 8–48.',
    'card.ops.title': 'Delete and reorder',
    'card.ops.body': 'Deletes mark the node with a red selection before it leaves; moves and reorders keep the same DOM element and FLIP both parents.',
    'panel.eyebrow': 'Live state',
    'panel.title': 'Waiting for the next instruction',
    'panel.body': 'Change this copy, insert a card, or replace the swatch color on the right.',
    'panel.watchLabel': 'Watcher channel',
    'panel.watchTarget': 'This line is driven by the file-watcher operation stream.',
    'op.unsupported': 'Unsupported target',
    'op.unsupportedShadow': 'Unsupported target (Shadow DOM)',
    'swatch.label': 'Style target',
    'workspace.rulerTop': 'Top ruler',
    'workspace.rulerLeft': 'Left ruler',
    'workspace.sizeBadge': 'Selection size',
    'workspace.mediaPlaceholder': 'Media placeholder',
    'workspace.textGhost': 'Text box drag',
    'workspace.createGhost': 'Created size frame',
    'workspace.deleteSelection': 'Delete selection',
    'hud.aria': 'Cursor Swarm controls',
    'hud.ready': 'agents ready',
    'hud.agents': 'agents',
    'hud.layers': 'layers',
    'hud.offline': 'Service offline, retrying',
    'hud.pause': 'Pause',
    'hud.resume': 'Resume',
    'hud.speed': 'Speed',
    'hud.sound': 'Sound',
    'hud.mute': 'Mute',
    'hud.soundOn': 'Sound on',
    'hud.soundOff': 'Muted',
    'hud.hide': 'Hide',
    'hud.show': 'Show controls',
    'hud.pausedNote': 'Paused',
    'bench.aria': 'Stress-test node list',
    'cursor.action.typing': 'typing',
    'cursor.action.drawing': 'drawing',
    'cursor.action.moving': 'moving',
    'cursor.action.deleting': 'deleting',
    'cursor.action.styling': 'styling',
    'hud.volume': 'Volume',
    'footer.note': 'Local prototype · no remote requests · all visuals and engine code written for this project',
  },
} as const;

export type MessageKey = keyof (typeof MESSAGES)['zh'];

export function resolveLocale(): Locale {
  const fromQuery = new URLSearchParams(location.search).get('lang');
  if (fromQuery === 'en' || fromQuery === 'zh') return fromQuery;
  return (navigator.language || 'zh').toLowerCase().startsWith('en') ? 'en' : 'zh';
}

export function applyI18n(): Locale {
  const locale = resolveLocale();
  document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en';
  document.title = MESSAGES[locale]['meta.title'];

  for (const el of Array.from(document.querySelectorAll<HTMLElement>('[data-i18n]'))) {
    const key = el.dataset.i18n as MessageKey;
    const text = MESSAGES[locale][key];
    if (text !== undefined) el.textContent = text;
  }
  return locale;
}
