import { OUT_EASE } from '@merkur/quicksilver/motion';
import { animate } from 'motion';
import { type Component, type Element, onCleanup } from 'solid-js';

import { hintMotion, motionDuration } from '../lib/motion';

/**
 * How long a hold takes to confirm. Long enough that a press on the way past —
 * a finger landing as the menu opens, a click meant for the item above — cannot
 * finish it; short enough that a deliberate hold is not a wait. Never shortened
 * for reduced motion: the fill is the confirmation's clock, not decoration, and
 * a reader who asked for less motion still asked for a moment to change their
 * mind.
 */
const HOLD_S = 1;

/** Letting go early hands the control back far faster than it filled. */
const DRAIN_S = 0.18;

interface Props {
  readonly id?: string;
  readonly class: string;
  readonly role?: 'menuitem';
  readonly label?: string;
  /**
   * Nothing to act on (no other browsers left to revoke). The control stays
   * focusable (`aria-disabled`), so a hold that just used it up leaves focus
   * where it was; `describedBy` names the reason when one is shown.
   */
  readonly disabled?: boolean;
  readonly describedBy?: string;
  /**
   * The action this control confirmed is running. The control keeps focus and
   * takes no new hold (`aria-busy` + `aria-disabled`), because a disabled
   * button drops keyboard focus to the body the moment the hold completes.
   */
  readonly busy?: boolean;
  /** A key that holds as Enter and Space do: the action's own shortcut. */
  readonly holdKey?: string;
  readonly children: Element;
  onConfirm(): void;
}

/**
 * A destructive control confirmed by holding it, in place of a dialog that
 * asks again. The fill is the only thing that moves: it crosses the control at
 * a constant rate for as long as the press lasts, so how much is left is read
 * off it directly, and it drains the moment the press ends early.
 *
 * Confirmation is the fill's own `finished`, never a timer that has to agree
 * with it, so the control cannot act while it still looks short of full. A
 * click on its own does nothing; the fill starting and draining is what says
 * how this control is used.
 */
const HoldButton: Component<Props> = (props) => {
  let buttonEl!: HTMLButtonElement;
  let fillEl!: HTMLSpanElement;
  let fillMotion: ReturnType<typeof animate> | null = null;
  /**
   * The pointer id or physical key (`KeyboardEvent.code`) holding the control,
   * or null at rest. The code, not the key: Shift pressed mid-hold turns an `x`
   * keyup into `X`, and a release keyed on the character would never match,
   * leaving the fill running to a confirmation nobody is holding for.
   */
  let heldBy: number | string | null = null;
  /** Bumped by every press and release, so a stale `finished` cannot confirm. */
  let generation = 0;

  function begin(by: number | string): void {
    if (heldBy !== null) return;
    heldBy = by;
    const current = ++generation;
    // A press that lands mid-drain continues from where the fill is, at the
    // same rate, rather than jumping back to empty.
    const from = new DOMMatrixReadOnly(getComputedStyle(fillEl).transform).a;
    fillMotion?.stop();
    const fill = animate(
      fillEl,
      { scaleX: [from, 1] },
      { duration: HOLD_S * (1 - from), ease: 'linear' },
    );
    fillMotion = fill;
    hintMotion([fillEl], fill, 'transform');
    fill.finished.then(
      () => {
        if (current !== generation || heldBy === null) return;
        heldBy = null;
        props.onConfirm();
        // Back to rest once the action is under way: a control that outlives
        // its confirmation (a revoke that fails, say) must not stay full.
        drain();
      },
      () => undefined,
    );
  }

  function release(by: number | string): void {
    if (heldBy !== by) return;
    heldBy = null;
    drain();
  }

  function drain(): void {
    generation += 1;
    fillMotion?.stop();
    const emptying = animate(
      fillEl,
      { scaleX: 0 },
      { duration: motionDuration(DRAIN_S), ease: OUT_EASE },
    );
    fillMotion = emptying;
    hintMotion([fillEl], emptying, 'transform');
  }

  function unavailable(): boolean {
    return props.disabled === true || props.busy === true;
  }

  function onPointerDown(event: PointerEvent): void {
    if (event.button !== 0 || unavailable()) return;
    // A touch is captured by the control it lands on, which would keep a finger
    // that slides off it holding. Released, so leaving lets go.
    if (buttonEl.hasPointerCapture(event.pointerId)) {
      buttonEl.releasePointerCapture(event.pointerId);
    }
    begin(event.pointerId);
  }

  function onPointerEnd(event: PointerEvent): void {
    release(event.pointerId);
  }

  function isHoldKey(event: KeyboardEvent): boolean {
    if (event.ctrlKey || event.metaKey || event.altKey || unavailable()) return false;
    return (
      event.key === 'Enter' ||
      event.key === ' ' ||
      (props.holdKey !== undefined && event.key.toLowerCase() === props.holdKey)
    );
  }

  function onKeyDown(event: KeyboardEvent): void {
    if (!isHoldKey(event)) return;
    // Ours, repeats included: the key's own binding behind this control must
    // not run again while it is being held here.
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) begin(event.code);
  }

  function onKeyUp(event: KeyboardEvent): void {
    release(event.code);
  }

  // A key released while focus is elsewhere never reaches this control, and a
  // pointer held through a switch to another window or tab never reports its
  // release (WebKit does not focus a clicked button, so blur alone misses it):
  // losing focus, the window, or the page lets go of whatever was holding it.
  function letGo(): void {
    if (heldBy !== null) release(heldBy);
  }
  function onVisibilityChange(): void {
    if (document.visibilityState === 'hidden') letGo();
  }
  window.addEventListener('blur', letGo);
  document.addEventListener('visibilitychange', onVisibilityChange);

  onCleanup(() => {
    generation += 1;
    fillMotion?.stop();
    window.removeEventListener('blur', letGo);
    document.removeEventListener('visibilitychange', onVisibilityChange);
  });

  return (
    <button
      ref={buttonEl}
      id={props.id}
      type="button"
      role={props.role}
      aria-label={props.label}
      // A screen reader's click (browse mode, a VoiceOver double tap) cannot
      // hold, so the control says how it is used.
      aria-description="Press and hold for one second to confirm"
      aria-busy={props.busy === true ? 'true' : undefined}
      aria-disabled={unavailable() ? 'true' : undefined}
      aria-describedby={props.describedBy}
      class={['isolate [-webkit-touch-callout:none]', props.class]}
      onPointerDown={onPointerDown}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      onPointerLeave={onPointerEnd}
      onKeyDown={onKeyDown}
      onKeyUp={onKeyUp}
      onBlur={letGo}
      // A long press must not raise the context menu over the control it holds.
      onContextMenu={(event) => event.preventDefault()}
    >
      {/* Under the label, over the control's own fill: the button is its own
          stacking context, so a negative layer paints between the two. Empty
          at rest by class, not by a `style` attribute: a literal style is
          compiled into the template's markup, and the app's CSP has no
          'unsafe-inline' for attributes, so Firefox drops it and draws the
          fill full. */}
      <span
        ref={fillEl}
        aria-hidden="true"
        class="pointer-events-none absolute inset-0 -z-1 origin-left scale-x-0 rounded-[inherit] bg-[rgba(255,107,116,0.30)]"
      />
      {props.children}
    </button>
  );
};

export default HoldButton;
