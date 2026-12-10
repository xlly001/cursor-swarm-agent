import { createRoot } from 'react-dom/client';
import './style.css';
import App from './App.tsx';
import { MESSAGES, applyI18n } from './i18n.ts';

const host = document.getElementById('root');
if (!host) throw new Error('#root is missing');

createRoot(host).render(<App />);

// Test surface: the E2E builds create-op HTML from the same dictionary the
// page renders, so no copy is duplicated (or hard-coded) inside the test.
declare global {
  interface Window {
    __swFixture?: { locale: 'zh' | 'en'; messages: typeof MESSAGES };
  }
}

// React renders asynchronously, so the i18n pass and the ready flag happen
// after the first painted frame instead of right after `render()`.
requestAnimationFrame(() => {
  requestAnimationFrame(() => {
    const locale = applyI18n();
    window.__swFixture = { locale, messages: MESSAGES };
    document.documentElement.dataset.demoReady = 'true';
  });
});
