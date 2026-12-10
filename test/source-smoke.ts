import { buildOpsFromSource } from '../shared/source-model.ts';
import { applyEdits, charDiff } from '../shared/diff.ts';

const before =
  '<html><body><div id="app"><h1 data-sw-id="title">你好世界</h1><p data-sw-id="copy">旧文案</p><div data-sw-id="grid"></div></div><script type="module" src="/x.ts"></script></body></html>';
const after =
  '<html><body><div id="app"><h1 data-sw-id="title">你好，新的世界</h1><p data-sw-id="copy" style="color: red">旧文案</p><div data-sw-id="grid"><article data-sw-id="card-1"><h3>新卡片</h3></article></div></div><script type="module" src="/x.ts"></script></body></html>';

const ops = buildOpsFromSource('index.html', before, after);
console.log(JSON.stringify(ops, null, 2));

for (const op of ops) {
  if (op.kind === 'text') {
    const result = applyEdits(op.beforeText || '', op.edits || charDiff(op.beforeText || '', op.afterText));
    if (result !== op.afterText) throw new Error(`diff mismatch: ${result} !== ${op.afterText}`);
  }
}

const vueBefore = `<template><section data-sw-id="hero"><h2 data-sw-id="h">旧标题</h2><div data-sw-id="list"></div></section></template><script setup lang="ts">const a = 1;</script>`;
const vueAfter = `<template><section data-sw-id="hero"><h2 data-sw-id="h">新标题</h2><div data-sw-id="list"><div data-sw-id="item">条目</div></div></section></template><script setup lang="ts">const a = 2;</script>`;
console.log('VUE', JSON.stringify(buildOpsFromSource('Demo.vue', vueBefore, vueAfter), null, 2));

/* -------------------------------------------------------------------------- */
/* Module 01 · stable key, delete and reorder                                 */
/* -------------------------------------------------------------------------- */

function expectOps(label: string, list: ReturnType<typeof buildOpsFromSource>): void {
  if (!list.length) throw new Error(`${label}: expected at least one op, got none`);
}

const keyBefore =
  '<html><body><div id="app"><p class="line">旧文案</p></div><script type="module" src="/x.ts"></script></body></html>';
const keyAfter =
  '<html><body><div id="app"><p class="line">新文案</p></div><script type="module" src="/x.ts"></script></body></html>';
const keyOps = buildOpsFromSource('key.html', keyBefore, keyAfter);
expectOps('stable key', keyOps);
if (keyOps[0].kind !== 'text') throw new Error(`stable key: expected a text op, got ${keyOps[0].kind}`);
if (keyOps.some((op) => op.kind === 'create' || op.kind === 'delete')) {
  throw new Error('stable key: a copy edit must not create or delete a node');
}

const deleteBefore =
  '<html><body><div id="app"><p data-sw-id="keep">留下</p><p data-sw-id="gone">要走</p></div></body></html>';
const deleteAfter = '<html><body><div id="app"><p data-sw-id="keep">留下</p></div></body></html>';
const deleteOps = buildOpsFromSource('delete.html', deleteBefore, deleteAfter);
const deleteOp = deleteOps.find((op) => op.kind === 'delete');
if (!deleteOp || deleteOp.kind !== 'delete') throw new Error('delete: before-only node must produce a delete op');
if (deleteOp.selector !== '[data-sw-id="gone"]') throw new Error(`delete: wrong selector ${deleteOp.selector}`);
if (deleteOp.parentSelector !== '#app') throw new Error(`delete: wrong parent ${deleteOp.parentSelector}`);

const orderBefore =
  '<html><body><div id="list" data-sw-id="list"><i data-sw-id="one">1</i><i data-sw-id="two">2</i><b data-sw-id="three">3</b></div></body></html>';
const orderAfter =
  '<html><body><div id="list" data-sw-id="list"><b data-sw-id="three">3</b><i data-sw-id="one">1</i><i data-sw-id="two">2</i></div></body></html>';
const orderOps = buildOpsFromSource('order.html', orderBefore, orderAfter);
const reorderOp = orderOps.find((op) => op.kind === 'reorder');
if (!reorderOp || reorderOp.kind !== 'reorder') throw new Error('reorder: pure order change must produce a reorder op');
if (reorderOp.parentSelector !== '[data-sw-id="list"]') {
  throw new Error(`reorder: wrong parent ${reorderOp.parentSelector}`);
}
const expectedOrder = ['[data-sw-id="three"]', '[data-sw-id="one"]', '[data-sw-id="two"]'];
if (reorderOp.items.join('|') !== expectedOrder.join('|')) {
  throw new Error(`reorder: items mismatch ${reorderOp.items.join('|')}`);
}
if (orderOps.some((op) => op.kind === 'create' || op.kind === 'delete')) {
  throw new Error('reorder: a pure order change must not create or delete nodes');
}

const moveBefore =
  '<html><body><div id="a" data-sw-id="a"><p data-sw-id="moved">移动</p></div><div id="b" data-sw-id="b"></div></body></html>';
const moveAfter =
  '<html><body><div id="a" data-sw-id="a"></div><div id="b" data-sw-id="b"><p data-sw-id="moved">移动</p></div></body></html>';
const moveOps = buildOpsFromSource('move.html', moveBefore, moveAfter);
if (moveOps.some((op) => op.kind === 'move')) {
  throw new Error('move: a cross-parent move must not be inferred as a move op');
}
if (!moveOps.some((op) => op.kind === 'delete') || !moveOps.some((op) => op.kind === 'create')) {
  throw new Error('move: a cross-parent move currently degrades to delete + create');
}

if (ops.length < 3) throw new Error('expected text, style and create ops');

/* -------------------------------------------------------------------------- */
/* Module 02 · mixed content node -> one deep text op                         */
/* -------------------------------------------------------------------------- */

const mixedBefore = '<p data-sw-id="mixed">Hello <strong>world</strong></p>';
const mixedAfter = '<p data-sw-id="mixed">Hello <strong>there</strong></p>';
const mixedOps = buildOpsFromSource('index.html', mixedBefore, mixedAfter);
console.log('MIXED', JSON.stringify(mixedOps, null, 2));

const mixedText = mixedOps.filter((op) => op.kind === 'text');
if (mixedText.length !== 1) throw new Error('expected exactly one deep text op');
if (mixedText[0].mode !== 'deep') throw new Error('expected deep mode');
if (mixedText[0].beforeText !== 'Hello world') throw new Error('bad beforeText');
if (mixedText[0].afterText !== 'Hello there') throw new Error('bad afterText');
if (mixedOps.some((op) => op.kind === 'create' || op.kind === 'delete')) {
  throw new Error('text-only change must not create/delete nodes');
}
const mixedApplied = applyEdits(mixedText[0].beforeText || '', mixedText[0].edits || []);
if (mixedApplied !== mixedText[0].afterText) throw new Error('deep edit script does not reproduce afterText');

// Two inline children changing at once must still be one op on the container.
const deepBefore = '<p data-sw-id="m2">A <strong>b</strong> c <em>d</em></p>';
const deepAfter = '<p data-sw-id="m2">A <strong>B</strong> c <em>D</em></p>';
const deepOps = buildOpsFromSource('index.html', deepBefore, deepAfter);
const deepText = deepOps.filter((op) => op.kind === 'text');
if (deepText.length !== 1) throw new Error('expected one deep op for two inline children');
if (deepText[0].mode !== 'deep') throw new Error('expected deep mode for two inline children');
if (deepText[0].beforeText !== 'A b c d' || deepText[0].afterText !== 'A B c D') {
  throw new Error('deep op must span every descendant text node');
}

// Direct mode stays the default for leaf elements.
const directOps = buildOpsFromSource(
  'index.html',
  '<p data-sw-id="leaf">旧文案</p>',
  '<p data-sw-id="leaf">新文案</p>',
);
const directText = directOps.filter((op) => op.kind === 'text');
if (directText.length !== 1) throw new Error('expected one direct text op');
if (directText[0].mode !== 'direct') throw new Error('leaf text change must stay direct');

// A text change deeper inside a block container must not bubble to the page root.
const pageBefore =
  '<div id="app"><header><h1 data-sw-id="t">旧标题</h1></header><section><p data-sw-id="c">说明</p></section></div>';
const pageAfter =
  '<div id="app"><header><h1 data-sw-id="t">新标题</h1></header><section><p data-sw-id="c">说明</p></section></div>';
const pageOps = buildOpsFromSource('index.html', pageBefore, pageAfter);
const pageText = pageOps.filter((op) => op.kind === 'text');
if (pageText.length !== 1) throw new Error('expected one text op for a nested block edit');
if (pageText[0].selector !== '[data-sw-id="t"]') {
  throw new Error(`nested text op must stay on its own block, got ${pageText[0].selector}`);
}

// Fallback key must not contain text, otherwise a word change looks like a swap.
const swapOps = buildOpsFromSource(
  'index.html',
  '<section><span class="x">旧</span><span class="x">乙</span></section>',
  '<section><span class="x">新</span><span class="x">乙</span></section>',
);
if (swapOps.some((op) => op.kind === 'create' || op.kind === 'delete')) {
  throw new Error('text-free fallback key must keep unkeyed nodes matched');
}

console.log('source smoke OK');
