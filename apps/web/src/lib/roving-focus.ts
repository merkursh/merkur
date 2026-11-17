import { onCleanup } from 'solid-js';

/**
 * One Tab stop for a composite widget, and the arrow keys inside it.
 *
 * Tabs, menus, toolbars, segmented controls, a group of tiles that picks one
 * option, a grid of keys: the ARIA Authoring Practices give each of them a
 * single stop in the Tab sequence and move within it by arrow keys, Home and
 * End. A widget whose every item is a Tab stop makes a keyboard user walk
 * through thirty keys to reach the button after them, and one that answers no
 * arrow key is broken for every screen reader user in focus mode.
 *
 * Exactly one item is `tabindex="0"`: the current one (`aria-selected`,
 * `aria-checked` or `aria-current` true), else the last one focused, else the
 * first. The rest are `-1`. A native-`disabled` item is skipped; an
 * `aria-disabled` one stays reachable, so its reason can be read.
 *
 * In a grid, Up and Down move to the item in the next row whose centre is
 * nearest horizontally, read from the items' own rectangles: rows of
 * different lengths (a keyboard layout) need no column count.
 *
 * Use as a ref: `<div role="tablist" ref={rovingFocus({ axis: 'horizontal' })}>`.
 */

export type RovingAxis = 'horizontal' | 'vertical' | 'grid';

export interface RovingOptions {
  readonly axis: RovingAxis;
  /** The items, within the container. Defaults to the ARIA item roles. */
  readonly items?: string;
  /** Wrap from the last item to the first and back. Default true; grids never wrap rows. */
  readonly wrap?: boolean;
  /**
   * Called after an arrow, Home or End moved focus: a tab list that selects
   * on move selects here. Not called for Tab or a click.
   */
  readonly onMove?: (item: HTMLElement) => void;
}

const DEFAULT_ITEMS =
  '[role="tab"], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="radio"], [role="option"], [data-roving-item]';

const CURRENT =
  '[aria-selected="true"], [aria-checked="true"], [aria-current]:not([aria-current="false"])';

export interface ItemBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Where an arrow key goes, as an index into `boxes`, or null to stay. Pure:
 * the boxes are the items' rectangles in DOM order.
 */
export function nextRovingIndex(
  boxes: readonly ItemBox[],
  current: number,
  key: string,
  axis: RovingAxis,
  wrap: boolean,
): number | null {
  const count = boxes.length;
  if (count === 0) return null;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  const linear = (delta: 1 | -1): number | null => {
    const next = current + delta;
    if (next >= 0 && next < count) return next;
    return wrap ? (next + count) % count : null;
  };
  const forward = axis === 'vertical' ? 'ArrowDown' : 'ArrowRight';
  const backward = axis === 'vertical' ? 'ArrowUp' : 'ArrowLeft';
  if (key === forward) return linear(1);
  if (key === backward) return linear(-1);
  if (axis !== 'grid' || (key !== 'ArrowDown' && key !== 'ArrowUp')) return null;

  const from = boxes[current];
  if (from === undefined) return null;
  const fromMid = from.y + from.height / 2;
  const fromX = from.x + from.width / 2;
  const down = key === 'ArrowDown';
  // The nearest row in that direction: the smallest vertical step to an item
  // whose centre lies beyond this one's edge.
  let rowMid: number | null = null;
  for (const box of boxes) {
    const mid = box.y + box.height / 2;
    const beyond = down ? mid > from.y + from.height : mid < from.y;
    if (!beyond) continue;
    if (rowMid === null || (down ? mid < rowMid : mid > rowMid)) rowMid = mid;
  }
  if (rowMid === null) return null;
  let best: number | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  boxes.forEach((box, index) => {
    const mid = box.y + box.height / 2;
    if (Math.abs(mid - (rowMid ?? fromMid)) > box.height / 2) return;
    const distance = Math.abs(box.x + box.width / 2 - fromX);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = index;
    }
  });
  return best;
}

export function rovingFocus(options: RovingOptions): (container: HTMLElement) => void {
  const selector = options.items ?? DEFAULT_ITEMS;
  const wrap = options.wrap ?? options.axis !== 'grid';
  let container: HTMLElement | null = null;
  let lastFocused: HTMLElement | null = null;
  let observer: MutationObserver | null = null;

  function items(): HTMLElement[] {
    if (container === null) return [];
    return Array.from(container.querySelectorAll<HTMLElement>(selector)).filter(
      (item) => !item.matches(':disabled') && item.getClientRects().length > 0,
    );
  }

  /** Puts the one Tab stop on the current item. */
  function sync(): void {
    const all = items();
    if (all.length === 0) return;
    const active = document.activeElement;
    const focusedItem = all.find((item) => item === active);
    const stop =
      focusedItem ??
      all.find((item) => item.matches(CURRENT)) ??
      (lastFocused !== null && all.includes(lastFocused) ? lastFocused : undefined) ??
      all[0];
    for (const item of all) {
      const tabIndex = item === stop ? 0 : -1;
      if (item.tabIndex !== tabIndex) item.tabIndex = tabIndex;
    }
  }

  function onKeyDown(event: KeyboardEvent): void {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const all = items();
    const current = all.findIndex((item) => item === document.activeElement);
    if (current < 0) return;
    const boxes = all.map((item) => {
      const rect = item.getBoundingClientRect();
      return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
    });
    const next = nextRovingIndex(boxes, current, event.key, options.axis, wrap);
    if (next === null) return;
    const target = all[next];
    if (target === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    target.focus();
    options.onMove?.(target);
  }

  function onFocusIn(event: FocusEvent): void {
    if (!(event.target instanceof HTMLElement) || !event.target.matches(selector)) return;
    lastFocused = event.target;
    sync();
  }

  onCleanup(() => {
    observer?.disconnect();
    container?.removeEventListener('keydown', onKeyDown);
    container?.removeEventListener('focusin', onFocusIn);
  });

  return (element) => {
    container = element;
    element.addEventListener('keydown', onKeyDown);
    element.addEventListener('focusin', onFocusIn);
    // Items come and go and change state (a tab selected by a click, a key
    // added to a grid): the one stop follows, and stays on the focused item
    // whatever a re-render does to the others.
    observer = new MutationObserver(() => sync());
    observer.observe(element, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['aria-selected', 'aria-checked', 'aria-current', 'disabled', 'hidden'],
    });
    queueMicrotask(sync);
  };
}
