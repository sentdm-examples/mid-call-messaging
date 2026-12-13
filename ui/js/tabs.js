/**
 * Wires a WAI-ARIA tab list: click, arrow keys, Home and End, and the address hash.
 * @param {HTMLElement} list The element with role tablist.
 * @param {(id: string) => void} onSelect Called with the tab id, such as "calls", every time a tab is shown.
 * @returns {(id: string) => void} Shows a tab by id.
 */
export function initTabs(list, onSelect) {
  const tabs = /** @type {HTMLElement[]} */ ([...list.querySelectorAll('[role="tab"]')]);
  const idOf = (/** @type {HTMLElement} */ tab) => tab.id.replace(/^tab-/, '');

  /** @param {string} id */
  function show(id) {
    const chosen = tabs.find((tab) => idOf(tab) === id) ?? tabs[0];
    for (const tab of tabs) {
      const on = tab === chosen;
      tab.setAttribute('aria-selected', String(on));
      tab.tabIndex = on ? 0 : -1;
      const panel = document.getElementById(/** @type {string} */ (tab.getAttribute('aria-controls')));
      if (panel) panel.hidden = !on;
    }
    onSelect(idOf(chosen));
  }

  for (const tab of tabs) {
    tab.addEventListener('click', () => {
      window.history.replaceState(null, '', `#${idOf(tab)}`);
      show(idOf(tab));
    });
    tab.addEventListener('keydown', (event) => {
      const at = tabs.indexOf(tab);
      /** @type {Record<string, number>} */
      const target = { ArrowRight: (at + 1) % tabs.length, ArrowLeft: (at + tabs.length - 1) % tabs.length, Home: 0, End: tabs.length - 1 };
      if (!(event.key in target)) return;
      event.preventDefault();
      const next = tabs[target[event.key]];
      next.focus();
      window.history.replaceState(null, '', `#${idOf(next)}`);
      show(idOf(next));
    });
  }

  window.addEventListener('hashchange', () => show(window.location.hash.slice(1)));
  show(window.location.hash.slice(1));
  return show;
}
