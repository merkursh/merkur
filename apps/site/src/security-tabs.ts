/**
 * The security section's tabs (`index.html`): which pane shows, and which tab
 * holds the tab set's one Tab stop. Both are markup, `data-sec` on the section
 * and `aria-selected` and `tabindex` on each tab, so a choice works from the
 * first script (`main.ts`) without waiting for anything that moves. The tour
 * through the panes (`motion/security.ts`) selects through `selectTab` too, and
 * ends for good once a visitor picks a tab (`data-picked` on the section).
 */

/** Sent on the section when a visitor picks a tab, with the tab's index as its detail. */
export const TAB_PICKED = 'security-tab-picked';

/** The section's tabs, in order. */
export function securityTabs(root: HTMLElement): HTMLElement[] {
  const tabs = [...root.querySelectorAll<HTMLElement>('[role="tab"]')];
  if (tabs.length === 0) throw new Error('site: the security section has no tabs');
  return tabs;
}

/** Shows tab `index`'s pane and makes that tab the one the Tab key reaches. */
export function selectTab(root: HTMLElement, index: number): void {
  root.dataset.sec = String(index);
  for (const [at, tab] of securityTabs(root).entries()) {
    tab.setAttribute('aria-selected', at === index ? 'true' : 'false');
    tab.tabIndex = at === index ? 0 : -1;
  }
}

/**
 * A click, Enter or Space picks a tab; the arrows move the selection along the
 * row, wrapping at its ends, and Home and End jump to them. Focus follows the
 * selection, so the tab set stays one Tab stop.
 */
export function wireSecurityTabs(root: HTMLElement): void {
  const tabs = securityTabs(root);
  const list = root.querySelector<HTMLElement>('[role="tablist"]');
  if (list === null) throw new Error('site: the security section has no tablist');
  const pick = (index: number): void => {
    selectTab(root, index);
    // Read by the tour when it starts later than the pick.
    root.toggleAttribute('data-picked', true);
    root.dispatchEvent(new CustomEvent(TAB_PICKED, { detail: index }));
  };
  for (const [index, tab] of tabs.entries()) tab.addEventListener('click', () => pick(index));
  list.addEventListener('keydown', (event) => {
    const at = event.target instanceof HTMLElement ? tabs.indexOf(event.target) : -1;
    if (at === -1) return;
    const to = tabTarget(event.key, at, tabs.length);
    if (to === null) return;
    event.preventDefault();
    pick(to);
    tabs[to]?.focus();
  });
}

/** Where an arrow, Home or End moves the selection among `count` tabs, or null. */
function tabTarget(key: string, at: number, count: number): number | null {
  switch (key) {
    case 'ArrowRight':
      return (at + 1) % count;
    case 'ArrowLeft':
      return (at + count - 1) % count;
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return null;
  }
}
