import { createSignal, onCleanup } from 'solid-js';

import { tooltip } from './tooltip';

/**
 * Text that can be cut off, and a way to read it whole while it is.
 *
 * `truncate` and `line-clamp` hide the end of a name or a path at exactly the
 * widths where it matters, and a tooltip that is always there repeats text the
 * reader can already see. So whether text is clipped is measured, and the
 * tooltip exists only while it is: wider than its box, or taller by more than
 * half a line (a line clamp hiding a line; a tall glyph is not clipping).
 *
 * The measure is a `ResizeObserver` on each watched element, which also fires
 * when its text, its font or its container changes its size. A style that
 * changes the text without changing the box (a bolder selected row) is not
 * seen; give such text a box that resizes with it.
 */

/** Whether an element's content overflows its box. Pure over the four numbers it reads. */
export function isClipped(
  scrollWidth: number,
  clientWidth: number,
  scrollHeight: number,
  clientHeight: number,
  lineHeight: number,
): boolean {
  return scrollWidth > clientWidth + 0.5 || scrollHeight > clientHeight + lineHeight / 2;
}

function measure(element: HTMLElement): boolean {
  if (element.offsetParent === null && getComputedStyle(element).position !== 'fixed') {
    // `display: none` (a label hidden at a narrow width): not there, so not clipped.
    return false;
  }
  const lineHeight = Number.parseFloat(getComputedStyle(element).lineHeight);
  return isClipped(
    element.scrollWidth,
    element.clientWidth,
    element.scrollHeight,
    element.clientHeight,
    Number.isFinite(lineHeight) ? lineHeight : 16,
  );
}

export interface ClipWatch {
  /** Ref for an element whose text may be cut off. Any number may be watched. */
  readonly watch: (element: HTMLElement) => void;
  /** True while any watched element is cut off. */
  readonly clipped: () => boolean;
}

/**
 * Watches elements for clipped text, for a tooltip that lives on another
 * element: a button whose label is cut off puts the tooltip on the button,
 * which takes focus, and watches the label.
 *
 * ```tsx
 * const clip = createClipWatch();
 * <button ref={tooltip(() => (clip.clipped() ? name : ''))}>
 *   <span ref={clip.watch} class="truncate">{name}</span>
 * </button>
 * ```
 */
export function createClipWatch(onChange?: (clipped: boolean) => void): ClipWatch {
  const watched = new Set<HTMLElement>();
  const clippedNow = new Set<HTMLElement>();
  const [clipped, setClipped] = createSignal(false);
  const observer = new ResizeObserver(() => {
    for (const element of watched) {
      if (measure(element)) clippedNow.add(element);
      else clippedNow.delete(element);
    }
    // The plain value as well as the signal: a write is not visible to a read
    // until the next flush, and the caller acts on it in this same callback.
    const now = clippedNow.size > 0;
    setClipped(now);
    onChange?.(now);
  });
  onCleanup(() => observer.disconnect());
  return {
    watch(element) {
      watched.add(element);
      observer.observe(element);
    },
    clipped,
  };
}

const NATIVELY_FOCUSABLE = 'a[href], button, input, select, textarea, summary, [tabindex]';

/**
 * A tooltip with the whole text, on an element that may cut it off, present
 * only while it does. Static text (a table cell, a meta line) has no tab stop,
 * so it gets one while it is clipped and loses it once it fits: a keyboard can
 * then reach the tooltip, and a fitting line is not an extra stop.
 *
 * A clipped text keeps its full text in the DOM, so a screen reader reads all
 * of it regardless; the tooltip is for eyes. Touch has the tooltip's long
 * press.
 */
export function truncatedTooltip(read: () => string): (element: HTMLElement) => void {
  let target: HTMLElement | null = null;
  let staticText = false;
  const clip = createClipWatch((clipped) => {
    if (target === null || !staticText) return;
    if (clipped) target.tabIndex = 0;
    else target.removeAttribute('tabindex');
  });
  const attach = tooltip(() => (clip.clipped() ? read() : ''));
  return (element) => {
    target = element;
    staticText = !element.matches(NATIVELY_FOCUSABLE);
    clip.watch(element);
    attach(element);
  };
}
