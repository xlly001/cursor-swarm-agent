import { createApp } from 'vue';
import './style.css';
import App from './App.vue';
import { applyI18n } from './i18n.ts';

createApp(App).mount('#app');
applyI18n();
document.documentElement.dataset.demoReady = 'true';
