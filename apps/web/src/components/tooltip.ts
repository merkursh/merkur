import { createEffect, onCleanup } from 'solid-js';

/**
 * The app's one tooltip, attached as a ref directive:
 * `<button ref={tooltip(() => 'Log out')} aria-label="Log out">`.
 *
 * It replaces the `title` attribute, which waited about a second per control
 * in the system's own chrome on a desktop and never appeared at all on a
 * phone, where an icon-only button then had no name anyone could see.
 *
 * - The wait is charged once per visit. After one tooltip has opened, every
 *   other trigger opens on contact until the pointer has been away from all
 *   of them for `SKIP_DELAY_MS`, so sweeping a toolbar is one wait, not five.
 * - One tooltip exists, so two can never overlap; crossing the gap between
 *   two triggers hands it over without a flicker.
 * - A press closes it and keeps it closed until the pointer leaves, so a
 *   clicked button is not left with a label parked over it. Escape does the
 *   same, and keeps it closed until the pointer leaves or focus moves on.
 *   Keyboard focus opens it only when the browser reports `:focus-visible`.
 * - It stays while the pointer is anywhere on the trigger, on the tooltip, or
 *   in the gap between them, so it can be moved onto and read (WCAG 1.4.13).
 *   That zone is computed from the three rectangles on every pointer move, not
 *   guessed with a close delay.
 * - On touch a long press shows it for as long as the finger stays down, and
 *   the click that the lift would otherwise fire is swallowed: holding Log out
 *   to read its name must not sign out.
 *
 * A trigger whose accessible name already says what the tooltip says (an
 * icon button with `aria-label`) is not described by it; one that adds a fact
 * passes `describe`, and carries that fact as its own `aria-description` at all
 * times: a screen reader, a keyboard and a phone (which has no tooltips) all
 * reach it without the tooltip being up, and an `aria-describedby` the trigger
 * already has (an error, a reason) is never overwritten.
 */

const OPEN_DELAY_MS = 500;
const SKIP_DELAY_MS = 300;
const LONG_PRESS_MS = 450;
/** A finger that drifts further than this is scrolling, not holding. */
const LONG_PRESS_SLOP_PX = 8;
const GAP_PX = 6;
const EDGE_PX = 8;
const TOOLTIP_ID = 'merkur-tooltip';

interface Trigger {
  readonly element: HTMLElement;
  readonly text: () => string;
  readonly describe: boolean;
}

let tip: HTMLDivElement | null = null;
let active: Trigger | null = null;
let pending: Trigger | null = null;
let openTimer: number | undefined;
/** Whether the pointer opened the active tooltip, so the pointer's zone decides when it closes. */
let pointerOwned = false;
/** Until when a trigger opens on contact rather than after the delay. */
let warmUntil = 0;
/** The trigger a press or Escape closed, held shut until the pointer leaves it. */
let blocked: HTMLElement | null = null;

function tipElement(): HTMLDivElement {
  if (tip !== null) return tip;
  const element = document.createElement('div');
  element.id = TOOLTIP_ID;
  element.className = 'tooltip';
  element.setAttribute('role', 'tooltip');
  document.body.append(element);
  tip = element;
  return element;
}

function clearTimers(): void {
  window.clearTimeout(openTimer);
  openTimer = undefined;
  pending = null;
}

/**
 * Whether a point is in the tooltip's zone: the trigger, the tooltip, or the
 * band between them as wide as their horizontal overlap (or their union when
 * they do not overlap). Pure, so the geometry is tested on its own.
 */
export function inTooltipZone(
  x: number,
  y: number,
  trigger: DOMRectReadOnly,
  tooltipRect: DOMRectReadOnly,
): boolean {
  const inside = (rect: DOMRectReadOnly): boolean =>
    x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
  if (inside(trigger) || inside(tooltipRect)) return true;
  const gapTop = Math.min(trigger.bottom, tooltipRect.bottom);
  const gapBottom = Math.max(trigger.top, tooltipRect.top);
  const overlapLeft = Math.max(trigger.left, tooltipRect.left);
  const overlapRight = Math.min(trigger.right, tooltipRect.right);
  const overlaps = overlapLeft < overlapRight;
  const left = overlaps ? overlapLeft : Math.min(trigger.left, tooltipRect.left);
  const right = overlaps ? overlapRight : Math.max(trigger.right, tooltipRect.right);
  return (
    x >= left && x <= right && y >= Math.min(gapTop, gapBottom) && y <= Math.max(gapTop, gapBottom)
  );
}

function onDocumentPointerMove(event: PointerEvent): void {
  if (!pointerOwned || active === null || tip === null || event.pointerType === 'touch') return;
  const triggerRect = active.element.getBoundingClientRect();
  if (inTooltipZone(event.clientX, event.clientY, triggerRect, tip.getBoundingClientRect())) return;
  hide();
}

/** The pointer left the page (into a frame, off the window): nothing to hover. */
function onDocumentPointerOut(event: PointerEvent): void {
  if (event.relatedTarget === null && pointerOwned) hide();
}

/** Below the trigger, centred on it; above when there is no room below. */
function place(element: HTMLDivElement, trigger: HTMLElement): void {
  const rect = trigger.getBoundingClientRect();
  const width = element.offsetWidth;
  const height = element.offsetHeight;
  const viewportWidth = document.documentElement.clientWidth;
  const left = Math.min(
    Math.max(rect.left + rect.width / 2 - width / 2, EDGE_PX),
    viewportWidth - width - EDGE_PX,
  );
  const below = rect.bottom + GAP_PX;
  const top = below + height + EDGE_PX > window.innerHeight ? rect.top - GAP_PX - height : below;
  element.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
}

function onWindowKeyDown(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || active === null) return;
  blocked = active.element;
  hide();
}

function show(trigger: Trigger, instant: boolean): void {
  clearTimers();
  // A trigger with nothing to say right now (a machine never seen) shows nothing.
  const text = trigger.text();
  if (text.length === 0) {
    hide();
    return;
  }
  const element = tipElement();
  if (active === null) {
    window.addEventListener('keydown', onWindowKeyDown, true);
    window.addEventListener('scroll', hide, { capture: true, passive: true });
    window.addEventListener('blur', hide);
    document.addEventListener('pointermove', onDocumentPointerMove, { passive: true });
    document.addEventListener('pointerout', onDocumentPointerOut, { passive: true });
  }
  active = trigger;
  element.textContent = text;
  element.toggleAttribute('data-instant', instant);
  place(element, trigger.element);
  element.setAttribute('data-open', '');
}

function hide(): void {
  clearTimers();
  if (active === null) return;
  active = null;
  pointerOwned = false;
  warmUntil = performance.now() + SKIP_DELAY_MS;
  window.removeEventListener('keydown', onWindowKeyDown, true);
  window.removeEventListener('scroll', hide, true);
  window.removeEventListener('blur', hide);
  document.removeEventListener('pointermove', onDocumentPointerMove);
  document.removeEventListener('pointerout', onDocumentPointerOut);
  tip?.removeAttribute('data-open');
}

function approach(trigger: Trigger, byPointer: boolean): void {
  if (blocked === trigger.element) return;
  if (active === trigger) {
    pointerOwned ||= byPointer;
    return;
  }
  if (active !== null || performance.now() < warmUntil) {
    show(trigger, true);
    pointerOwned = byPointer;
    return;
  }
  if (pending === trigger) return;
  clearTimers();
  pending = trigger;
  openTimer = window.setTimeout(() => {
    show(trigger, false);
    pointerOwned = byPointer;
  }, OPEN_DELAY_MS);
}

/** The pointer left the trigger: the zone check on the next move decides. */
function withdraw(trigger: Trigger): void {
  if (pending === trigger) clearTimers();
}

export function tooltip(
  read: () => string,
  options: { readonly describe?: boolean } = {},
): (element: HTMLElement) => void {
  let trigger: Trigger | null = null;

  // A label that changes while it is up (a copy button's outcome) is
  // rewritten in place, and the tooltip re-centred on its new width. A
  // describing trigger carries the text as its description whether or not
  // the tooltip is up.
  createEffect(read, (value) => {
    if (trigger?.describe === true) {
      if (value.length > 0) trigger.element.setAttribute('aria-description', value);
      else trigger.element.removeAttribute('aria-description');
    }
    if (trigger === null || active !== trigger || tip === null) return;
    tip.textContent = value;
    place(tip, trigger.element);
  });
  onCleanup(() => {
    if (trigger === null) return;
    if (pending === trigger) clearTimers();
    if (active === trigger) hide();
    if (blocked === trigger.element) blocked = null;
  });

  return (element) => {
    const current: Trigger = { element, text: read, describe: options.describe === true };
    trigger = current;
    if (current.describe) {
      const text = read();
      if (text.length > 0) element.setAttribute('aria-description', text);
    }
    let pressTimer: number | undefined;
    let pressOrigin: { readonly x: number; readonly y: number } | null = null;
    let swallowClick = false;

    const endPress = (): void => {
      window.clearTimeout(pressTimer);
      pressTimer = undefined;
      pressOrigin = null;
      // Selection and the callout menu were held off for the press; give them back.
      element.style.removeProperty('-webkit-touch-callout');
      element.style.removeProperty('user-select');
      element.style.removeProperty('-webkit-user-select');
      if (active === current) hide();
    };

    element.addEventListener('pointerenter', (event) => {
      if (event.pointerType !== 'touch') approach(current, true);
    });
    element.addEventListener('pointerleave', (event) => {
      if (event.pointerType === 'touch') return;
      if (blocked === element) blocked = null;
      withdraw(current);
    });
    element.addEventListener('pointerdown', (event) => {
      if (event.pointerType !== 'touch') {
        if (pending === current) clearTimers();
        if (active === current) hide();
        blocked = element;
        return;
      }
      swallowClick = false;
      pressOrigin = { x: event.clientX, y: event.clientY };
      // iOS starts text selection on a long press at about the same moment,
      // and its pointercancel would end ours: held off while this press runs.
      element.style.setProperty('-webkit-touch-callout', 'none');
      element.style.setProperty('user-select', 'none');
      element.style.setProperty('-webkit-user-select', 'none');
      window.clearTimeout(pressTimer);
      pressTimer = window.setTimeout(() => {
        pressTimer = undefined;
        swallowClick = true;
        show(current, true);
      }, LONG_PRESS_MS);
    });
    element.addEventListener('pointermove', (event) => {
      if (pressOrigin === null) return;
      if (
        Math.hypot(event.clientX - pressOrigin.x, event.clientY - pressOrigin.y) >
        LONG_PRESS_SLOP_PX
      ) {
        swallowClick = false;
        endPress();
      }
    });
    element.addEventListener('pointerup', endPress);
    element.addEventListener('pointercancel', () => {
      swallowClick = false;
      endPress();
    });
    // The lift after a completed hold must not act. Captured on the trigger and
    // stopped there, so it reaches neither the trigger's own handler nor the
    // control the trigger sits inside.
    element.addEventListener(
      'click',
      (event) => {
        if (!swallowClick) return;
        swallowClick = false;
        event.preventDefault();
        event.stopImmediatePropagation();
      },
      true,
    );
    element.addEventListener('contextmenu', (event) => {
      if (swallowClick) event.preventDefault();
    });
    element.addEventListener('focus', () => {
      if (element.matches(':focus-visible')) approach(current, false);
    });
    element.addEventListener('blur', () => {
      // Focus moving on re-arms a trigger Escape closed, as the pointer
      // leaving does: Tab back to it and its tooltip shows again.
      if (blocked === element) blocked = null;
      if (pending === current) clearTimers();
      if (active === current && !pointerOwned) hide();
    });
  };
}
