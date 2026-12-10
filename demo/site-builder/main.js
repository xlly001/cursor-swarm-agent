/**
 * Live site builder.
 *
 * The cursors create real sections inside `#artboard`; this file mirrors those
 * DOM mutations into a live code panel and exposes the line count as
 * `window.__CURSOR_SWARM_CODE_VOLUME__`. The swarm pool reads that value every
 * frame, so the more site code the cursors write, the more cursors join.
 */
const artboard = document.getElementById('artboard');
const emptyState = document.getElementById('builder-empty');
const codeLog = document.getElementById('code-log');
const codeCount = document.getElementById('code-count');
const codeLines = document.getElementById('code-lines');
const cursorCount = document.getElementById('cursor-count');

const templates = {
  'sb-nav': [
    '<nav class="sb-nav">',
    '  <a class="sb-logo">',
    '    <span class="sb-logo__mark"></span>',
    '    NOVA',
    '  </a>',
    '  <div class="sb-links">',
    '    <a>Product</a><a>Work</a><a>Pricing</a>',
    '  </div>',
    '  <a class="sb-nav-cta">Start free</a>',
    '</nav>',
    '',
    '<!-- nav: 12 lines -->',
  ],
  'sb-hero': [
    '<section class="sb-hero">',
    '  <span class="sb-eyebrow">LIVE BUILD</span>',
    '  <h1>让 AI 在你的网页上动手</h1>',
    '  <p>光标在真实 DOM 上打字、画框、插入卡片；',
    '     不是录屏，改完就是页面真实的新状态。</p>',
    '  <div class="sb-actions">',
    '    <a class="sb-btn">看实时演示</a>',
    '    <a class="sb-btn sb-btn--ghost">读文档</a>',
    '  </div>',
    '  <div class="sb-visual">',
    '    <span class="sb-float sb-float--a">8-48 agents</span>',
    '    <span class="sb-float sb-float--b">real DOM</span>',
    '  </div>',
    '</section>',
    '',
    '<!-- hero: generated from 10 edit ops -->',
    '',
    '.sb-hero h1 { letter-spacing: -0.045em; }',
    '.sb-hero p  { color: var(--muted); }',
    '.sb-btn     { background: var(--accent); }',
    '.sb-visual  { background: radial-gradient(...); }',
    '',
    '<!-- no screenshots, no video -->',
    '',
  ],
  'sb-logos': [
    '<div class="sb-logos">',
    '  <span>TRUSTED BY BUILDERS</span>',
    '  <span>NORTHWIND</span>',
    '  <span>ACME</span>',
    '  <span>LUMEN</span>',
    '  <span>ORBIT</span>',
    '</div>',
    '',
  ],
  'sb-features': [
    '<section class="sb-features">',
    '  <article class="sb-card">',
    '    <span class="sb-card__icon">01</span>',
    '    <h3>实时编辑</h3>',
    '    <p>文字逐字键入，结构变化带描边和 FLIP 补位。</p>',
    '  </article>',
    '  <article class="sb-card">',
    '    <span class="sb-card__icon">02</span>',
    '    <h3>群体光标</h3>',
    '    <p>8-48 个光标按积压和代码量自动伸缩。</p>',
    '  </article>',
    '  <article class="sb-card">',
    '    <span class="sb-card__icon">03</span>',
    '    <h3>可验证</h3>',
    '    <p>25 套回归、真实 DOM 断言，不是 PPT。</p>',
    '  </article>',
    '</section>',
    '',
    '.sb-card { border: 1px solid var(--line); }',
    '.sb-card h3 { font-size: 11.5px; }',
    '.sb-card p  { color: var(--muted); }',
    '',
  ],
  'sb-cta': [
    '<section class="sb-cta">',
    '  <div>',
    '    <h2>把“看起来改了”变成“真的改了”</h2>',
    '    <p>本地服务 + MCP + DSH 插件，接进你现有的 AI 工作流。</p>',
    '  </div>',
    '  <a class="sb-btn">开始构建</a>',
    '</section>',
    '',
    '<!-- cta: 12 lines -->',
    '',
  ],
  'sb-footer': [
    '<footer class="sb-footer">',
    '  <span>NOVA / built live by cursor-swarm</span>',
    '  <span>25/25 tests green</span>',
    '</footer>',
    '',
  ],
};

let totalLines = 0;

function escapeHtml(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function addCodeLines(lines) {
  for (const line of lines) {
    totalLines += 1;
    const row = document.createElement('div');
    row.className = 'code-line';
    row.innerHTML = `<i>${String(totalLines).padStart(2, '0')}</i><code>${escapeHtml(line)}</code>`;
    codeLog.appendChild(row);
  }
  codeLog.scrollTop = codeLog.scrollHeight;
  updateStats();
}

function updateStats() {
  codeCount.textContent = `${totalLines} lines`;
  codeLines.textContent = String(totalLines);
  window.__CURSOR_SWARM_CODE_VOLUME__ = totalLines;
  emptyState.style.display = artboard.querySelector('.sb-section') ? 'none' : 'flex';
}

const observer = new MutationObserver((records) => {
  for (const record of records) {
    for (const node of record.addedNodes) {
      if (node.nodeType !== 1 || !node.classList.contains('sb-section')) continue;
      const key = node.dataset.code;
      const lines = templates[key];
      if (lines) addCodeLines(lines);
    }
  }
  updateStats();
});
observer.observe(artboard, { childList: true, subtree: true });
updateStats();

setInterval(() => {
  const state = window.__cursorSwarm?.getState?.();
  cursorCount.textContent = String(state?.swarm?.active ?? state?.cursors?.length ?? 0);
}, 250);

window.__siteBuilder = { artboard, get lines() { return totalLines; } };
