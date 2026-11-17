/**
 * The open modal surfaces, bottom to top: every dialog the overlay host shows
 * and every sheet.
 *
 * Each surface used to hold its own scroll lock, answer Escape on its own and
 * pick its own z-index, so a sheet and a dialog open together both took
 * Escape, painted at the same z-index, and restored each other's stale
 * `overflow`. Here one stack owns all three, and also makes everything outside
 * the topmost surface inert: Tab, a screen reader's virtual cursor and a
 * background `.focus()` call can no longer reach the screen under a dialog.
 *
 * A surface leaves the stack the moment it starts to leave the screen, not when
 * its exit animation ends, so the keyboard and the inert background pass to the
 * surface underneath at once.
 */

const stack: HTMLElement[] = [];
/** The `overflow` the body had before the first surface opened. */
let heldOverflow: string | null = null;
/** Elements this module made inert, so it never clears an `inert` it did not set. */
const inerted = new Set<Element>();
/** Never made inert: decoration that floats over every layer. */
const EXEMPT_IDS = new Set(['merkur-tooltip']);

export interface ModalHandle {
  /** Stacking order for the surface's own `z-index`: `100 + depth`. */
  readonly depth: number;
  /** Leaves the stack; idempotent. */
  release(): void;
}

/** Puts `surface` on top. Its z-index should be `100 + depth`. */
export function openModal(surface: HTMLElement): ModalHandle {
  stack.push(surface);
  const depth = stack.length - 1;
  sync();
  let released = false;
  return {
    depth,
    release() {
      if (released) return;
      released = true;
      const index = stack.indexOf(surface);
      if (index >= 0) stack.splice(index, 1);
      sync();
    },
  };
}

/** Whether `surface` is the topmost open surface, the one that owns the keyboard. */
export function isTopModal(surface: HTMLElement): boolean {
  return stack.at(-1) === surface;
}

function sync(): void {
  if (typeof document === 'undefined') return;
  const top = stack.at(-1);

  if (top !== undefined && heldOverflow === null) {
    heldOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
  } else if (top === undefined && heldOverflow !== null) {
    document.body.style.overflow = heldOverflow;
    heldOverflow = null;
  }

  // Everything off the path from the body to the top surface is inert: the
  // siblings of each ancestor on the way down. That leaves the top surface
  // live and every other layer, a lower dialog included, out of reach.
  const next = new Set<Element>();
  if (top !== undefined) {
    let node: Element | null = top;
    while (node !== null && node !== document.body) {
      const parent: Element | null = node.parentElement;
      if (parent === null) break;
      for (const sibling of parent.children) {
        if (sibling === node || EXEMPT_IDS.has(sibling.id)) continue;
        if (sibling.tagName === 'SCRIPT' || sibling.tagName === 'STYLE') continue;
        next.add(sibling);
      }
      node = parent;
    }
  }
  for (const element of [...inerted]) {
    if (next.has(element)) continue;
    element.removeAttribute('inert');
    inerted.delete(element);
  }
  for (const element of next) {
    // Already inert by someone else's hand (a leaving layer, a retired
    // screen): theirs to clear, not ours.
    if (inerted.has(element) || element.hasAttribute('inert')) continue;
    element.setAttribute('inert', '');
    inerted.add(element);
  }
}
