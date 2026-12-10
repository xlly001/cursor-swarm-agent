/**
 * Aurora Cloud · 官网入口。
 *
 * 只处理三件事：光标池规模、语言切换、移动端导航。
 * 页面结构全部写在 index.html 里，由光标逐字敲进 DOM。
 */

const root = document.documentElement;

/** 光标池按代码量增长：每 6 行 1 个，288 行 → 48 个（系统上限）。 */
window.__CURSOR_SWARM_CODE_VOLUME__ = 288;

/* ---------------------------------------------------------------- */
/* 国际化                                                            */
/* ---------------------------------------------------------------- */

const loaded = {};

async function dict(lang) {
  if (!loaded[lang]) {
    const module = await import(`./i18n/${lang}.js`);
    loaded[lang] = module.default || {};
  }
  return loaded[lang];
}

async function applyLang(lang) {
  const table = await dict(lang);
  for (const node of document.querySelectorAll('[data-i18n]')) {
    const text = table[node.dataset.i18n];
    if (typeof text === 'string') node.textContent = text;
  }
  root.lang = lang === 'zh' ? 'zh-CN' : 'en';
  document.dispatchEvent(new CustomEvent('lang:change', { detail: lang }));
}

const params = new URLSearchParams(location.search);
applyLang(params.get('lang') === 'en' ? 'en' : 'zh');

/* ---------------------------------------------------------------- */
/* 移动端导航                                                        */
/* ---------------------------------------------------------------- */

const toggle = document.getElementById('nav-toggle');
const nav = document.getElementById('head-nav');

toggle?.addEventListener('click', () => {
  nav?.classList.toggle('is-open');
});

nav?.addEventListener('click', (event) => {
  if (event.target.closest('a')) nav.classList.remove('is-open');
});
