export type Locale = 'zh' | 'en';

export const MESSAGES = {
  zh: {
    'meta.title': 'Cursor Swarm · React 接入夹具',
    'brand.name': 'Cursor Swarm',
    'topbar.badge': 'React 19 + Vite 真实项目',
    'hero.title': 'React 组件里的光标',
    'hero.lede': '这段文字由 JSX 渲染，光标会逐字改写它。',
    'mixed.lead': '混合内容 ',
    'mixed.strong': '加粗片段',
    'mixed.tail': ' 必须保留。',
    'probe.text': '没有手写 id 的静态节点，等待注入。',
    'hmr.text': '第一版文案',
    'state.label': '状态文本',
    'state.bump': '推进一次',
    'state.typed': '状态行被光标整体改写。',
    'state.resume': '热更新后光标仍在工作',
    'list.item.delta': '增量 delta',
    'list.item.epsilon': '增量 epsilon',
    'cond.and': '条件渲染：已开启',
    'cond.busy': '三元分支：忙碌',
    'cond.idle': '三元分支：空闲',
    'footer.note': '本地夹具 · 仅用于端到端验证',
  },
  en: {
    'meta.title': 'Cursor Swarm · React fixture',
    'brand.name': 'Cursor Swarm',
    'topbar.badge': 'Real React 19 + Vite project',
    'hero.title': 'Cursors inside a React component',
    'hero.lede': 'This copy is rendered by JSX; the cursors retype it.',
    'mixed.lead': 'Mixed content ',
    'mixed.strong': 'bold run',
    'mixed.tail': ' must survive.',
    'probe.text': 'A static node with no manual id, waiting for injection.',
    'hmr.text': 'First version line',
    'state.label': 'Status line',
    'state.bump': 'Step once',
    'state.typed': 'The status line was rewritten by the swarm.',
    'state.resume': 'The swarm still works after a hot update',
    'list.item.delta': 'delta (added)',
    'list.item.epsilon': 'epsilon (added)',
    'cond.and': 'Conditional: on',
    'cond.busy': 'Ternary: busy',
    'cond.idle': 'Ternary: idle',
    'footer.note': 'Local fixture · end-to-end verification only',
  },
} as const;

export type MessageKey = keyof (typeof MESSAGES)['zh'];

export function resolveLocale(): Locale {
  const fromQuery = new URLSearchParams(location.search).get('lang');
  if (fromQuery === 'en' || fromQuery === 'zh') return fromQuery;
  return (navigator.language || 'zh').toLowerCase().startsWith('en') ? 'en' : 'zh';
}

/** Fills `[data-i18n]` nodes after React has mounted them. */
export function applyI18n(locale = resolveLocale()): Locale {
  document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en';
  document.title = MESSAGES[locale]['meta.title'];

  for (const el of Array.from(document.querySelectorAll<HTMLElement>('[data-i18n]'))) {
    const key = el.dataset.i18n as MessageKey;
    const text = MESSAGES[locale][key];
    if (text !== undefined) el.textContent = text;
  }
  return locale;
}
