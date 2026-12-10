export type Locale = 'zh' | 'en';

export const MESSAGES = {
  zh: {
    'meta.title': 'Cursor Swarm · Vue 3 接入夹具',
    'brand.name': 'Cursor Swarm',
    'topbar.badge': 'Vue 3 + Vite 真实项目',
    'hero.title': 'Vue 组件里的光标',
    'hero.lede': '这段文字由 Vue 单文件组件渲染，光标会逐字改写它。',
    'mixed.lead': '混合内容 ',
    'mixed.strong': '加粗片段',
    'mixed.tail': ' 必须保留。',
    'probe.text': '没有手写 id 的静态节点，等待注入。',
    'list.title': 'v-for 列表（不注入 id）',
    'hmr.text': '第一版文案',
    'script.text': '脚本驱动的第一版文案',
    'conditional.card': '条件渲染的卡片',
    'style.tone': '样式来自 SFC 的 style 块',
    'extra.line': '模板里的临时一行',
    'footer.note': '本地夹具 · 仅用于端到端验证',
  },
  en: {
    'meta.title': 'Cursor Swarm · Vue 3 fixture',
    'brand.name': 'Cursor Swarm',
    'topbar.badge': 'Real Vue 3 + Vite project',
    'hero.title': 'Cursors inside a Vue component',
    'hero.lede': 'This copy is rendered by a single-file component; the cursors retype it.',
    'mixed.lead': 'Mixed content ',
    'mixed.strong': 'bold run',
    'mixed.tail': ' must survive.',
    'probe.text': 'A static node with no manual id, waiting for injection.',
    'list.title': 'v-for list (never id-injected)',
    'hmr.text': 'First version line',
    'script.text': 'First version text, driven by the script',
    'conditional.card': 'A conditionally rendered card',
    'style.tone': 'Styled by the SFC style block',
    'extra.line': 'A temporary template line',
    'footer.note': 'Local fixture · end-to-end verification only',
  },
} as const;

export type MessageKey = keyof (typeof MESSAGES)['zh'];

export function resolveLocale(): Locale {
  const fromQuery = new URLSearchParams(location.search).get('lang');
  if (fromQuery === 'en' || fromQuery === 'zh') return fromQuery;
  return (navigator.language || 'zh').toLowerCase().startsWith('en') ? 'en' : 'zh';
}

/** Same dictionary, for text that the *script* renders (never `data-i18n`). */
export function t(key: MessageKey, locale: Locale = resolveLocale()): string {
  return MESSAGES[locale][key];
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
