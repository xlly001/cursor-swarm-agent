<script setup lang="ts">
import { ref } from 'vue';
import { t } from './i18n.ts';

// A real SFC: `v-for` and `{{ }}` interpolation are compiled by
// @vitejs/plugin-vue, so the injector has to leave dynamic nodes alone.
const items = ['alpha', 'beta', 'gamma'];
const listTitle = 'v-for';

// Module 04: state owned by the script. Editing these never changes the
// template markup, so the framework (not the source diff) applies the page
// update; the overlay has to adopt that DOM change.
const scriptText = ref(t('script.text'));
const showConditional = ref(false);
const dynItems = ref(['one', 'two', 'three']);
</script>

<template>
  <main class="app">
    <header class="topbar">
      <span class="brand" data-i18n="brand.name">Cursor Swarm</span>
      <span class="badge" data-i18n="topbar.badge">Vue 3 + Vite</span>
    </header>

    <h1 class="title" data-sw-id="vue-title" data-test="vue-title" data-i18n="hero.title">
      Vue 组件里的光标
    </h1>
    <p class="lede" data-i18n="hero.lede">这段文字由 Vue 单文件组件渲染，光标会逐字改写它。</p>

    <p class="mixed" data-sw-id="vue-mixed" data-test="vue-mixed">
      <span data-i18n="mixed.lead">混合内容 </span>
      <strong data-test="vue-strong" data-i18n="mixed.strong">加粗片段</strong>
      <span data-i18n="mixed.tail"> 必须保留。</span>
    </p>

    <p class="probe" data-test="auto-id-probe" data-i18n="probe.text">
      没有手写 id 的静态节点，等待注入。
    </p>

    <p class="tone" data-sw-id="vue-style" data-test="vue-style" data-i18n="style.tone">
      样式来自 SFC 的 style 块
    </p>

    <p class="script" data-sw-id="vue-script-text" data-test="vue-script-text">{{ scriptText }}</p>

    <section class="conditional" data-sw-id="vue-if-slot" data-test="vue-if-slot">
      <p
        v-if="showConditional"
        class="card"
        data-sw-id="vue-if"
        data-test="vue-if"
        data-i18n="conditional.card"
      >
        条件渲染的卡片
      </p>
    </section>

    <p class="hmr" data-sw-id="vue-hmr" data-test="vue-hmr" data-i18n="hmr.text">第一版文案</p>

    <p class="extra" data-sw-id="vue-extra" data-test="vue-extra" data-i18n="extra.line">
      模板里的临时一行
    </p>

    <ul class="list" data-sw-id="vf-dyn-list" data-test="vf-dyn-list">
      <li
        v-for="item in dynItems"
        :key="item"
        :data-sw-id="'vfl-' + item"
        class="vf-pill"
        data-test="vf-dyn-item"
      >
        {{ item }}
      </li>
    </ul>

    <ul class="list">
      <li v-for="item in items" :key="item" class="vf-item" data-test="vf-item">{{ item }}</li>
    </ul>

    <footer data-i18n="footer.note">本地夹具 · 仅用于端到端验证</footer>
  </main>
</template>

<style>
/* Module 04: the style source is the SFC block, never an inline attribute. */
.tone {
  color: rgb(125, 211, 252);
  font-size: 13px;
}
</style>
