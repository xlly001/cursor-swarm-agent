import './style.css';
import { applyI18n } from './i18n.ts';

applyI18n();
document.documentElement.dataset.demoReady = 'true';

document.dispatchEvent(new CustomEvent('demo:ready'));
