import { useEffect, useState } from 'react';
import { MESSAGES, resolveLocale } from './i18n.ts';

const locale = resolveLocale();
const m = MESSAGES[locale];

/**
 * Every accepted hot update is re-emitted on `window`. The mounted component
 * may come from an earlier module instance (Fast Refresh never re-runs its
 * effects), so the listener must live at module scope and the component
 * subscribes to the window event instead of to Vite's hot context.
 */
if ((import.meta as ImportMeta & { hot?: { on: (event: string, cb: () => void) => void } }).hot) {
  (import.meta as ImportMeta & { hot: { on: (event: string, cb: () => void) => void } }).hot.on(
    'vite:afterUpdate',
    () => window.dispatchEvent(new Event('sw:after-update')),
  );
}

/**
 * The page itself: real JSX, no shims. Expressions everywhere the copy is
 * dynamic, literal text only where the source diff needs something to change
 * (the HMR probe line, which `applyI18n()` overwrites at startup exactly like
 * any other [data-i18n] node).
 *
 * It is a separate component so `App` can remount it with a key: a `key` on
 * the tree's own root would mark the whole subtree dynamic for the
 * `data-sw-id` injector, which is exactly what this fixture must keep.
 */
function Shell() {
  const items = ['alpha', 'beta', 'gamma'];
  const [clicks, setClicks] = useState(0);
  // Both branches below are real state-driven conditionals. The swarm's
  // create / delete ops animate the flip on the live DOM; the remount in
  // `App` is what puts React back in charge afterwards.
  const [notice] = useState(false);
  const [tone] = useState<'idle' | 'busy'>('idle');
  const status = `${m['state.label']}：${clicks}`;

  return (
    <main className="app">
      <header className="topbar">
        <span className="brand">{m['brand.name']}</span>
        <span className="badge">{m['topbar.badge']}</span>
      </header>

      <h1 className="title" data-sw-id="react-title" data-test="react-title">
        {m['hero.title']}
      </h1>
      <p className="lede">{m['hero.lede']}</p>

      <p className="mixed" data-sw-id="react-mixed" data-test="react-mixed">
        {m['mixed.lead']}
        <strong data-test="react-strong">{m['mixed.strong']}</strong>
        {m['mixed.tail']}
      </p>

      <div className="probe" data-test="auto-id-probe">
        {m['probe.text']}
      </div>

      <p className="hmr" data-sw-id="react-hmr" data-i18n="hmr.text" data-test="react-hmr">
        第一版文案
      </p>

      <ul className="list">
        {items.map((item) => (
          <li key={item} className="map-item" data-item={item} data-test="map-item">
            {item}
          </li>
        ))}
      </ul>

      <section className="state-block">
        <p className="state-line" data-test="state-text" data-sw-id="react-state">
          {status}
        </p>
        <button
          type="button"
          className="bump"
          data-test="state-bump"
          onClick={() => setClicks((value) => value + 1)}
        >
          {m['state.bump']}
          <span className="count" data-test="state-count">
            {clicks}
          </span>
        </button>
      </section>

      <section className="cond-host" data-test="cond-host-a">
        {notice && (
          <p className="cond" data-test="cond-and" data-sw-id="react-cond-and">
            {m['cond.and']}
          </p>
        )}
      </section>

      <section className="cond-host" data-test="cond-host-b">
        {tone === 'busy' ? (
          <p className="cond busy" data-test="cond-tri-busy" data-sw-id="react-cond-busy">
            {m['cond.busy']}
          </p>
        ) : (
          <p className="cond idle" data-test="cond-tri-idle" data-sw-id="react-cond-idle">
            {m['cond.idle']}
          </p>
        )}
      </section>

      <footer>{m['footer.note']}</footer>
    </main>
  );
}

export default function App() {
  const [epoch, setEpoch] = useState(0);

  /**
   * React owns the DOM: an out-of-band create / delete / reorder leaves its
   * child list stale, so stray nodes would outlive the edit. Every accepted
   * hot update bumps `epoch` and remounts `Shell`, which makes the final DOM
   * equal the source again instead of keeping the animator's leftovers.
   */
  useEffect(() => {
    const remount = () => setEpoch((value) => value + 1);
    window.addEventListener('sw:after-update', remount);
    return () => window.removeEventListener('sw:after-update', remount);
  }, []);

  return <Shell key={epoch} />;
}
