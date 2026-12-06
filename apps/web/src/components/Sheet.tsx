import { TRAVEL_EASE } from '@merkur/quicksilver/motion';
import { Portal } from '@solidjs/web';
import { animate } from 'motion';
import {
  type Component,
  createEffect,
  createSignal,
  createUniqueId,
  type Element,
  onSettled,
  Show,
  untrack,
} from 'solid-js';

import { suspendKeybinds } from '../hooks/createKeybinds';
import { trapTabKey } from '../lib/focus-trap';
import { isTopModal, type ModalHandle, openModal } from '../lib/modal-stack';
import {
  fadeTransition,
  hintMotion,
  motionDuration,
  SHEET_SPRING,
  springTransition,
} from '../lib/motion';
import { claimPress } from '../lib/press-claim';

/**
 * A modal sheet that rises from the bottom edge.
 *
 * It owns its presence: `open` turning false starts the way out, and the sheet
 * stays mounted until it has slid away, so an owner drops `open` the moment the
 * user dismisses it and never waits on an animation. While leaving it shows
 * whatever its children still render, so an owner that swaps the content by
 * kind keeps the kind the sheet was dismissed from.
 */

/** The scrim is solid well before the sheet has landed. */
const SCRIM_FADE_S = 0.2;

/**
 * The way out is a tween, not the spring. A bounce-free spring spends as long
 * again settling as it took to look finished, and this exit is what hands the
 * screen back: the sheet unmounts when it ends, and until then its scrim still
 * takes every press. It has to end when it looks finished.
 */
const EXIT_S = 0.3;

/** A release moving down faster than this dismisses, however short the drag. */
const FLICK_PX_PER_MS = 0.5;

interface Props {
  readonly open: boolean;
  readonly title: string;
  readonly onDismiss: () => void;
  /**
   * Escape goes to the content first: a pending pick, a half-made selection,
   * is what Escape cancels. Return true when it was handled; otherwise it
   * closes the sheet.
   */
  readonly onEscape?: () => boolean;
  /** Content entered from other content in the same sheet: the way back to it. */
  readonly back?: { readonly label: string; readonly onBack: () => void };
  /**
   * No Done button, for a sheet whose content is one decision: it is dismissed
   * by the scrim, a drag down or Escape, and focus opens on the panel itself.
   */
  readonly withoutDone?: boolean;
  readonly children: Element;
}

const Sheet: Component<Props> = (props) => {
  // On screen: open, or still leaving. Seeded once; the effect below follows.
  const [present, setPresent] = createSignal(untrack(() => props.open));
  createEffect(
    () => props.open,
    (open) => {
      if (!open) return;
      setPresent(true);
      // A modal sheet owns the keyboard: the screen under it must not read a
      // bare `l` or `q` as its own. Handed back the moment the sheet is
      // dismissed, not when it has finished sliding away, like focus.
      return suspendKeybinds();
    },
  );

  return (
    <Show when={present()}>
      <SheetLayer
        open={props.open}
        title={props.title}
        onDismiss={props.onDismiss}
        onEscape={props.onEscape}
        back={props.back}
        withoutDone={props.withoutDone}
        onExited={() => setPresent(false)}
      >
        {props.children}
      </SheetLayer>
    </Show>
  );
};

interface LayerProps extends Props {
  readonly onExited: () => void;
}

const SheetLayer: Component<LayerProps> = (props) => {
  let layerEl!: HTMLDivElement;
  let headerEl!: HTMLElement;
  let scrimEl!: HTMLDivElement;
  let panelEl!: HTMLDivElement;
  let doneEl: HTMLButtonElement | undefined;
  let modal: ModalHandle | null = null;
  /** A drag of the header, from the press that started it. */
  let drag: {
    readonly id: number;
    readonly startY: number;
    readonly startAt: number;
    lastY: number;
    lastAt: number;
  } | null = null;
  const titleId = createUniqueId();
  const previouslyFocused =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  let scrimMotion: ReturnType<typeof animate> | null = null;
  let panelMotion: ReturnType<typeof animate> | null = null;
  /**
   * Bumped by every transition, so an exit that was turned back mid-flight
   * never unmounts the sheet it no longer describes.
   */
  let transition = 0;

  onSettled(() => {
    // The scroll lock, the inert screen behind and the stacking order are the
    // modal stack's, shared with every dialog.
    modal = openModal(layerEl);
    layerEl.style.zIndex = String(100 + modal.depth);
    // Capture, so Escape closes the sheet before the screen under it reads the
    // same press as its own way back.
    document.addEventListener('keydown', onKeyDown, true);

    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      modal?.release();
      scrimMotion?.stop();
      panelMotion?.stop();
    };
  });

  createEffect(
    () => props.open,
    (open) => {
      const generation = ++transition;
      scrimMotion?.stop();
      panelMotion?.stop();
      // Its own height is exactly as far as it has to travel to clear the edge.
      const travel = panelEl.offsetHeight;

      if (open) {
        // The first entrance rises from below the edge. A sheet turned back
        // mid-exit re-targets from wherever it is, and the spring carries the
        // velocity it had on the way down.
        const first = generation === 1;
        scrimMotion = animate(
          scrimEl,
          { opacity: first ? [0, 1] : 1 },
          fadeTransition(SCRIM_FADE_S),
        );
        panelMotion = animate(
          panelEl,
          { y: first ? [travel, 0] : 0 },
          springTransition(SHEET_SPRING),
        );
        hintMotion([panelEl], panelMotion, 'transform');
        queueMicrotask(() => (doneEl ?? panelEl).focus({ preventScroll: true }));
        return;
      }

      // Closed in the same turn it opened: there is nothing on screen to move.
      if (generation === 1) {
        props.onExited();
        return;
      }

      // Focus goes back now rather than at unmount: the panel turns inert as
      // it leaves, and a keyboard user should not wait out the slide. The
      // stack hands the keyboard to whatever is underneath at the same moment.
      modal?.release();
      const active = document.activeElement;
      if (
        previouslyFocused?.isConnected === true &&
        (active === document.body || panelEl.contains(active))
      ) {
        previouslyFocused.focus();
      }
      const exit = { duration: motionDuration(EXIT_S), ease: TRAVEL_EASE };
      const scrimExit = animate(scrimEl, { opacity: 0 }, exit);
      const panelExit = animate(panelEl, { y: travel }, exit);
      scrimMotion = scrimExit;
      panelMotion = panelExit;
      hintMotion([panelEl], panelExit, 'transform');
      const exited = (): void => {
        if (generation === transition) props.onExited();
      };
      void Promise.allSettled([scrimExit.finished, panelExit.finished]).then(exited, exited);
    },
  );

  function onKeyDown(event: KeyboardEvent): void {
    // A dialog opened over the sheet owns the keyboard.
    if (!props.open || !isTopModal(layerEl)) return;
    // Escape that ends an IME composition cancels the candidate, nothing more.
    if (event.isComposing || event.keyCode === 229) return;
    // Ctrl+[ is Escape, as it is for every other surface over the app.
    if (event.key === 'Escape' || (event.ctrlKey && event.key === '[')) {
      event.preventDefault();
      event.stopPropagation();
      if (props.onEscape?.() === true) return;
      props.onDismiss();
      return;
    }
    trapTabKey(event, panelEl);
  }

  function onPointerDown(event: PointerEvent): void {
    // A press inside a sheet that is up belongs to the sheet. Everything else
    // — the scrim, or anywhere at all once the sheet is leaving — is a press
    // on the scrim, and its click must not reach what the scrim covers.
    if (props.open && event.target !== scrimEl) return;
    claimPress();
    // The primary button of the primary pointer only: a right-click or a
    // second finger on the scrim is not "close".
    if (props.open && event.isPrimary && event.button === 0) props.onDismiss();
  }

  /*
   * The grabber is a handle, so the header drags. The panel follows the
   * finger down (never up past its resting place); released past a third of
   * its height, or flicked down, it is dismissed and slides the rest of the
   * way from where it is; otherwise it springs back with the velocity it had.
   */
  function onHeaderPointerDown(event: PointerEvent): void {
    if (!props.open || !event.isPrimary || event.button !== 0) return;
    if (event.target instanceof Element && event.target.closest('button') !== null) return;
    const now = performance.now();
    drag = {
      id: event.pointerId,
      startY: event.clientY,
      startAt: now,
      lastY: event.clientY,
      lastAt: now,
    };
    headerEl.setPointerCapture(event.pointerId);
    panelMotion?.stop();
  }

  function onHeaderPointerMove(event: PointerEvent): void {
    if (drag === null || drag.id !== event.pointerId) return;
    drag.lastY = event.clientY;
    drag.lastAt = performance.now();
    // Through Motion, not a raw transform, so the exit or the spring back
    // starts from where the finger left the panel rather than from zero.
    panelMotion = animate(
      panelEl,
      { y: Math.max(0, event.clientY - drag.startY) },
      { duration: 0 },
    );
  }

  function onHeaderPointerEnd(event: PointerEvent, cancelled: boolean): void {
    const current = drag;
    if (current === null || current.id !== event.pointerId) return;
    drag = null;
    const offset = Math.max(0, event.clientY - current.startY);
    const elapsed = Math.max(1, current.lastAt - current.startAt);
    const velocity = (current.lastY - current.startY) / elapsed; // px per ms, down positive
    if (!cancelled && (offset > panelEl.offsetHeight / 3 || velocity > FLICK_PX_PER_MS)) {
      props.onDismiss();
      return;
    }
    panelMotion = animate(panelEl, { y: [offset, 0] }, springTransition(SHEET_SPRING));
    hintMotion([panelEl], panelMotion, 'transform');
  }

  return (
    <Portal>
      <div
        ref={layerEl}
        class="fixed inset-0 flex items-end justify-center overflow-hidden"
        onPointerDown={onPointerDown}
      >
        <div
          ref={scrimEl}
          aria-hidden="true"
          class="absolute inset-0 bg-black/62 backdrop-blur-[3px]"
        />
        <div
          ref={panelEl}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          inert={!props.open}
          tabindex={props.withoutDone ? -1 : undefined}
          class="relative flex outline-none max-h-[calc(100dvh-12px)] w-full max-w-[760px] flex-col overflow-hidden rounded-t-lg border border-b-0 border-solid border-line2 bg-panel text-body shadow-over"
        >
          <header
            ref={headerEl}
            class="shrink-0 touch-none border-b border-solid border-line1 px-4 pt-2"
            onPointerDown={onHeaderPointerDown}
            onPointerMove={onHeaderPointerMove}
            onPointerUp={(event) => onHeaderPointerEnd(event, false)}
            onPointerCancel={(event) => onHeaderPointerEnd(event, true)}
          >
            <div aria-hidden="true" class="mx-auto h-1 w-9 rounded-full bg-line3" />
            <div class="flex h-13 items-stretch gap-3">
              <Show when={props.back} fallback={<span class="w-12 shrink-0" />}>
                {(back) => (
                  <button
                    type="button"
                    onClick={() => back().onBack()}
                    class="focusable w-12 shrink-0 cursor-pointer rounded-xs border-none bg-transparent text-left text-[13px] font-medium text-accentink active:opacity-60"
                  >
                    {back().label}
                  </button>
                )}
              </Show>
              <h2
                id={titleId}
                class="min-w-0 flex-1 self-center text-balance text-center text-[15px] font-semibold text-ink"
              >
                {props.title}
              </h2>
              <Show when={!props.withoutDone} fallback={<span class="w-12 shrink-0" />}>
                <button
                  ref={doneEl}
                  type="button"
                  onClick={() => props.onDismiss()}
                  class="focusable w-12 shrink-0 cursor-pointer rounded-xs border-none bg-transparent text-right text-[13px] font-medium text-accentink active:opacity-60"
                >
                  Done
                </button>
              </Show>
            </div>
          </header>

          <div class="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pt-4 pb-[max(20px,env(safe-area-inset-bottom))]">
            {props.children}
          </div>
        </div>
      </div>
    </Portal>
  );
};

export default Sheet;
