import { FRAME_BREAKPOINT } from '@merkur/quicksilver/tokens';
import type { Device } from '@merkur/shared';
import type { BoxSize } from '@merkur/shared/api-schema';
import { Portal } from '@solidjs/web';
import { animate } from 'motion';
import {
  type Accessor,
  type Component,
  createEffect,
  createSignal,
  type Element,
  For,
  onCleanup,
  onSettled,
  untrack,
} from 'solid-js';

import type { BoxCreateOutcome } from '../api';
import type { BillingSource } from '../app/billing';
import type { BoxSnapshotsSource } from '../app/box-snapshots';
import type { ConnectionsSource } from '../app/connections';
import type { Overlay } from '../app/navigation';
import type { SecretProfilesSource } from '../app/secret-profiles';
import { focusableWithin, trapTabKey } from '../lib/focus-trap';
import { isTopModal, type ModalHandle, openModal } from '../lib/modal-stack';
import {
  fadeTransition,
  hintMotion,
  SHEET_SPRING,
  SURFACE_SPRING,
  sheetExit,
  springTransition,
} from '../lib/motion';
import { claimPress } from '../lib/press-claim';
import { isBox } from '../screens/box-rack';
import CreateBoxDialog from '../screens/CreateBoxDialog';
import DaemonLinkApprovalDialog from '../screens/DaemonLinkApprovalDialog';
import RenameDeviceDialog from '../screens/RenameDeviceDialog';
import TelemetryConsentDialog from '../screens/TelemetryConsentDialog';
import BrowserUnsupportedDialog from './BrowserUnsupportedDialog';
import CommandPalette, { type Command } from './CommandPalette';
import KeyboardHelp from './KeyboardHelp';
import NoticeMark from './NoticeMark';
import { OVERLAY_AUTOFOCUS_ATTRIBUTE, type OverlayControls } from './overlay-controls';
import { refundAmount, refundNext, refundTitle } from './RefundStatus';

/**
 * The single owner of every modal surface.
 *
 * Before this, each dialog carried its own `Portal`, Escape handler, Tab trap,
 * focus restore, and exit animation. That duplication is where the broken
 * states lived: two open dialogs both answered Escape, and dismissal *awaited*
 * the exit animation before releasing state, so for ~120ms a dialog was
 * invisible but still authoritative.
 *
 * Here dismissal pops navigation state immediately, and the departing node is
 * animated out of a private list only this component can see. State never waits
 * on animation.
 */

/**
 * Panel chrome that varies per dialog. The label ids point at headings the
 * dialog bodies render; the accessible name they produce is what the e2e suite
 * selects dialogs by, so these must match the heading ids exactly.
 */
interface PanelShape {
  readonly labelledBy: string;
  readonly describedBy?: string;
  readonly widthClass: string;
  /**
   * Panel padding. The palette runs its own edge-to-edge rows and separators,
   * so it takes the padding off rather than fighting it from the inside.
   */
  readonly padClass: string;
  /**
   * Where the panel sits. Dialogs are centred. The palette hangs from a fixed
   * line near the top: centred, it moved the field being typed in by half of
   * whatever the results gained or lost on every keystroke. A `sheet` is a
   * dialog tall enough to be a form: on a phone it rises from the bottom edge,
   * its buttons under the thumb, and scrolls inside itself; in the frame it is
   * centred like the rest.
   */
  readonly anchor: 'center' | 'top' | 'sheet';
}

/**
 * Whether Escape and the backdrop close it. Only a question the account must
 * answer is not: it leaves when its answer is stored, never before.
 */
function overlayDismissible(overlay: Overlay): boolean {
  return overlay.k !== 'telemetry-consent';
}

function panelShape(overlay: Overlay): PanelShape {
  switch (overlay.k) {
    case 'rename-device':
      return {
        labelledBy: 'rename-device-title',
        widthClass: 'max-w-[390px]',
        padClass: 'p-5',
        anchor: 'center',
      };
    case 'create-box':
      return {
        labelledBy: 'create-box-title',
        describedBy: 'create-box-description',
        widthClass: 'frame:max-w-[440px]',
        padClass: 'p-5',
        anchor: 'sheet',
      };
    case 'link-approval':
      // The description names the machine and says to approve only one the
      // reader just ran the link command on: the check this dialog exists for,
      // so a screen reader hears it with the title.
      return {
        labelledBy: 'daemon-link-approval-title',
        describedBy: 'daemon-link-approval-description',
        widthClass: 'max-w-[420px]',
        padClass: 'p-5',
        anchor: 'center',
      };
    case 'command-palette':
      return {
        labelledBy: 'command-palette-title',
        widthClass: 'max-w-[560px]',
        padClass: 'p-0',
        anchor: 'top',
      };
    case 'browser-unsupported':
      // The connect card's width; the command needs the dialog's padding.
      return {
        labelledBy: 'browser-unsupported-title',
        describedBy: 'browser-unsupported-description',
        widthClass: 'max-w-[360px]',
        padClass: 'px-6 pt-7 pb-6',
        anchor: 'center',
      };
    case 'session-ended':
      // A notice, not a form: narrower than the dialogs that carry fields, and
      // a little more air, so the single button does not crowd the copy.
      return {
        labelledBy: 'session-ended-title',
        describedBy: 'session-ended-description',
        widthClass: 'max-w-[340px]',
        padClass: 'px-6 pt-7 pb-6',
        anchor: 'center',
      };
    case 'refund-requested':
      return {
        labelledBy: 'refund-requested-title',
        describedBy: 'refund-requested-description',
        widthClass: 'max-w-[340px]',
        padClass: 'px-6 pt-7 pb-6',
        anchor: 'center',
      };
    case 'keyboard-help':
      return {
        labelledBy: 'keyboard-help-title',
        widthClass: 'max-w-[440px]',
        padClass: 'p-5',
        anchor: 'center',
      };
    case 'telemetry-consent':
      return {
        labelledBy: 'telemetry-consent-title',
        describedBy: 'telemetry-consent-description',
        widthClass: 'max-w-[420px]',
        padClass: 'p-5',
        anchor: 'center',
      };
  }
}

interface Entry {
  readonly overlay: Overlay;
  /** See `overlayDismissible`. */
  readonly dismissible: boolean;
  readonly exiting: Accessor<boolean>;
  readonly beginExit: () => void;
  readonly busy: Accessor<boolean>;
  readonly setBusy: (busy: boolean) => void;
  /**
   * Synchronously-visible mirrors of `busy` and `exiting`.
   *
   * A Solid 2 signal write is not visible to a read until the next flush, and
   * the dismissal guard can run in the same turn as the write it must observe:
   * busy cleared, then a request to close. Read through the accessor, that
   * guard would see the stale `true` and silently swallow the dismissal,
   * leaving the dialog on screen forever.
   */
  busyNow: boolean;
  exitingNow: boolean;
  panel: HTMLElement | null;
  /** The layer's root, the surface it holds on the modal stack. */
  layer: HTMLElement | null;
  /**
   * Where focus goes when this overlay closes, nearest first. Opened from
   * inside another overlay (the palette running a command, a dialog reopened
   * while the last one is still leaving), the element that had focus is inside
   * a surface about to unmount, so the chain carries on to wherever that
   * surface would have returned focus. The first one still in the document and
   * able to take focus wins.
   */
  readonly returnTo: readonly HTMLElement[];
}

/** The first element of a return chain that can still take focus. */
function focusTarget(chain: readonly HTMLElement[]): HTMLElement | null {
  for (const element of chain) {
    if (!element.isConnected) continue;
    if (element.matches(':disabled') || element.closest('[inert]') !== null) continue;
    return element;
  }
  return null;
}

interface Props {
  readonly billing: BillingSource;
  readonly overlays: readonly Overlay[];
  readonly devices: readonly Device[];
  readonly commands: readonly Command[];
  /** Closes this overlay, wherever it sits in the stack. */
  onClose(overlay: Overlay): void;
  onApproveDaemonLink(
    code: string,
    password: string,
  ): Promise<import('../auth/daemon-link-workflow').DaemonLinkApprovalOutcome>;
  onPreviewDaemonLink(
    code: string,
  ): Promise<{ readonly name: string; readonly platform: string } | null>;
  onCreateBox(
    boxId: string,
    size: BoxSize,
    snapshotId: string | null,
    secretProfileId: string | null,
    password: string,
  ): Promise<BoxCreateOutcome>;
  readonly boxSnapshots: BoxSnapshotsSource;
  readonly secretProfiles: SecretProfilesSource;
  readonly connections: ConnectionsSource;
  /** Leaves for Settings → Billing. */
  onOpenBilling(): void;
  /** Leaves for Settings → Boxes, whose subscriptions lead it. */
  onOpenConnections(): void;
  onRename(device: Device, name: string): Promise<boolean>;
  /** The consent answer being saved, or null. */
  readonly telemetryChoicePending: boolean | null;
  readonly telemetryChoiceFailed: boolean;
  onTelemetryChoice(enabled: boolean): void;
}

const OverlayHost: Component<Props> = (props) => {
  const [entries, setEntries] = createSignal<readonly Entry[]>([]);

  function createEntry(overlay: Overlay, current: readonly Entry[]): Entry {
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const owner =
      active === null ? undefined : current.find((entry) => entry.panel?.contains(active) === true);
    const returnTo =
      active === null ? [] : owner === undefined ? [active] : [active, ...owner.returnTo];
    const [exiting, setExiting] = createSignal(false);
    const [busy, setBusy] = createSignal(false);
    const entry: Entry = {
      overlay,
      dismissible: overlayDismissible(overlay),
      exiting,
      beginExit: () => {
        entry.exitingNow = true;
        setExiting(true);
      },
      busy,
      setBusy: (next) => {
        entry.busyNow = next;
        setBusy(next);
      },
      busyNow: false,
      exitingNow: false,
      panel: null,
      layer: null,
      returnTo,
    };
    return entry;
  }

  // Reconcile navigation's overlay stack into render entries. Overlays are
  // compared by identity, which is why navigation stores the pushed object
  // rather than rebuilding an equivalent one.
  createEffect(
    () => props.overlays,
    (next) => {
      setEntries((current) => {
        for (const entry of current) {
          if (!entry.exiting() && !next.includes(entry.overlay)) entry.beginExit();
        }
        const added = next
          .filter((overlay) => !current.some((entry) => entry.overlay === overlay))
          .map((overlay) => createEntry(overlay, current));
        return added.length === 0 ? current : [...current, ...added];
      });
    },
  );

  /**
   * The entry that owns the keyboard: topmost, and not already leaving. Read on
   * every document keydown, so it walks the list without allocating a predicate.
   */
  function activeEntry(): Entry | null {
    const current = entries();
    for (let index = current.length - 1; index >= 0; index -= 1) {
      const entry = current[index];
      if (entry !== undefined && !entry.exiting()) return entry;
    }
    return null;
  }

  onSettled(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const entry = activeEntry();
      if (entry === null) return;
      // A sheet opened over the overlay owns the keyboard.
      if (entry.layer === null || !isTopModal(entry.layer)) return;
      // Escape that ends an IME composition belongs to the composition: it
      // cancels the candidate, and must not also throw away what was typed.
      if (event.isComposing || event.keyCode === 229) return;

      // Ctrl+[ is Escape — it is the same byte, and on this app's audience's
      // hands it is the more likely one. A terminal client whose dialogs
      // answered only the Escape key would be the one place in their day where
      // that reflex did nothing.
      if (event.key === 'Escape' || (event.ctrlKey && event.key === '[')) {
        if (entry.busy()) return;
        event.preventDefault();
        if (entry.dismissible) props.onClose(entry.overlay);
        return;
      }
      if (entry.panel !== null) trapTabKey(event, entry.panel);
    };

    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  });

  // The scroll lock, the inert background and the stacking order belong to
  // the modal stack (`lib/modal-stack.ts`), shared with sheets.

  function renderOverlay(entry: Entry): Element {
    const controls: OverlayControls = {
      dismiss() {
        // The plain mirrors, not the accessors: this runs in the same turn as
        // the `setBusy(false)` that precedes it.
        if (entry.busyNow || entry.exitingNow) return;
        // This overlay, not whichever is on top: a dialog whose work finished
        // under a later one (consent asked while an approval ran) must close
        // itself, not the question stacked over it.
        props.onClose(entry.overlay);
      },
      setBusy: entry.setBusy,
    };
    const overlay = entry.overlay;

    switch (overlay.k) {
      case 'rename-device': {
        // Snapshotted at open, like the dialog used to receive it: a device
        // that leaves the list mid-dialog must not blank the panel out from
        // under its own exit animation. Read untracked, or the rename the
        // dialog itself just made re-runs this, unmounts the focused button and
        // drops focus to the body before the dialog can hand it back.
        const device = untrack(() =>
          props.devices.find((candidate) => candidate.id === overlay.deviceId),
        );
        if (device === undefined) return null;
        return <RenameDeviceDialog device={device} controls={controls} onRename={props.onRename} />;
      }
      case 'create-box':
        return (
          <CreateBoxDialog
            from={overlay.from}
            boxes={props.devices.filter(isBox)}
            billing={props.billing}
            controls={controls}
            onCreate={props.onCreateBox}
            snapshots={props.boxSnapshots}
            secrets={props.secretProfiles}
            connections={props.connections}
            onOpenBilling={() => {
              controls.dismiss();
              props.onOpenBilling();
            }}
            onOpenConnections={() => {
              controls.dismiss();
              props.onOpenConnections();
            }}
          />
        );
      case 'link-approval':
        return (
          <DaemonLinkApprovalDialog
            code={overlay.code}
            controls={controls}
            onApprove={props.onApproveDaemonLink}
            onPreview={props.onPreviewDaemonLink}
          />
        );
      case 'command-palette':
        return <CommandPalette commands={props.commands} controls={controls} />;
      case 'keyboard-help':
        return <KeyboardHelp />;
      case 'telemetry-consent':
        return (
          <TelemetryConsentDialog
            pending={props.telemetryChoicePending}
            failed={props.telemetryChoiceFailed}
            onChoose={props.onTelemetryChoice}
          />
        );
      case 'refund-requested':
        return (
          <div class="dialog items-center text-center">
            <NoticeMark mark="check" />
            <div class="flex flex-col gap-[5px]">
              <h2
                id="refund-requested-title"
                class="text-[16px] font-semibold leading-[1.35] tracking-[-0.018em] text-ink"
              >
                {refundTitle(overlay.refund)}
              </h2>
              <div
                id="refund-requested-description"
                class="flex flex-col gap-[6px] text-[12.5px] leading-[1.55] text-meta text-balance"
              >
                <p>
                  <b class="font-medium text-ink">{refundAmount(overlay.refund)}</b> goes back to
                  the payment method you used.
                </p>
                <p>{refundNext(overlay.refund)} Settings, Billing shows where it is.</p>
              </div>
            </div>
            <button
              type="button"
              class="btn-primary mt-[6px] w-full"
              {...{ [OVERLAY_AUTOFOCUS_ATTRIBUTE]: '' }}
              onClick={() => controls.dismiss()}
            >
              Done
            </button>
          </div>
        );
      case 'browser-unsupported':
        return (
          <BrowserUnsupportedDialog
            deviceName={overlay.deviceName}
            missing={overlay.missing}
            controls={controls}
          />
        );
      case 'session-ended':
        // Centred like the terminal's status card, which is the other place
        // the app tells the reader something happened to them rather than
        // asking them for something. One mark, two lines, one way out.
        return (
          <div class="dialog items-center text-center">
            <NoticeMark mark="cross" />
            <div class="flex flex-col gap-[5px]">
              <h2
                id="session-ended-title"
                class="text-[16px] font-semibold leading-[1.35] tracking-[-0.018em] text-ink"
              >
                Session ended
              </h2>
              <p
                id="session-ended-description"
                class="text-[12.5px] leading-[1.55] text-meta text-balance"
              >
                Your session has expired or been revoked. Sign in again to continue.
              </p>
            </div>
            <button
              type="button"
              class="btn-primary mt-[6px] w-full"
              {...{ [OVERLAY_AUTOFOCUS_ATTRIBUTE]: '' }}
              onClick={() => controls.dismiss()}
            >
              Back to login
            </button>
          </div>
        );
    }
  }

  return (
    <Portal>
      <For each={entries()}>
        {(entry) => (
          <OverlayLayer
            entry={entry}
            shape={panelShape(entry.overlay)}
            onExited={() => setEntries((current) => current.filter((item) => item !== entry))}
            onDismiss={() => props.onClose(entry.overlay)}
          >
            {renderOverlay(entry)}
          </OverlayLayer>
        )}
      </For>
    </Portal>
  );
};

export default OverlayHost;

interface LayerProps {
  readonly entry: Entry;
  readonly shape: PanelShape;
  readonly children: Element;
  onExited(): void;
  onDismiss(): void;
}

/** A finger that moves further than this between press and lift was panning. */
const TOUCH_SLOP_PX = 10;

/**
 * One backdrop and panel. Owns its entrance, its exit, and focus custody for
 * its own lifetime; it does not decide *whether* it is open — navigation does.
 */
const OverlayLayer: Component<LayerProps> = (props) => {
  let backdropEl!: HTMLDivElement;
  let panelEl!: HTMLDivElement;
  let modal: ModalHandle | null = null;
  /** A touch on the backdrop dismisses on release, if it did not become a pan. */
  let backdropTouch: { readonly id: number; readonly x: number; readonly y: number } | null = null;
  let enterBackdrop: ReturnType<typeof animate> | null = null;
  let enterPanel: ReturnType<typeof animate> | null = null;
  const exitMotion: ReturnType<typeof animate>[] = [];
  /**
   * The palette is opened hundreds of times a day, and it is there to be typed
   * into: it appears and leaves in the frame that asked for it. A landing
   * spring on it kept the panel travelling under the first keystrokes for a
   * quarter of a second, which is motion on the one surface that should feel
   * like part of the keyboard.
   */
  const instant = props.entry.overlay.k === 'command-palette';
  /** A sheet below the frame's width: it rises from the bottom edge and returns to it. */
  const risesFromEdge =
    props.shape.anchor === 'sheet' &&
    !window.matchMedia(`(min-width: ${FRAME_BREAKPOINT})`).matches;

  /** Hands focus back along the entry's chain, if it is still inside this layer or lost. */
  function returnFocus(): void {
    const active = document.activeElement;
    if (active !== null && active !== document.body && !backdropEl.contains(active)) return;
    focusTarget(props.entry.returnTo)?.focus();
  }

  onSettled(() => {
    props.entry.panel = panelEl;
    props.entry.layer = backdropEl;
    modal = openModal(backdropEl);
    backdropEl.style.zIndex = String(100 + modal.depth);

    // Focus the control the dialog nominated, else whatever is first, else the
    // panel itself: a dialog that only explains (the shortcut list) has nothing
    // to focus, and focus left on the row behind it would let Enter act on the
    // screen under the dialog. Deferred a microtask so it runs once the body
    // has rendered its fields.
    queueMicrotask(() => {
      const nominated = panelEl.querySelector<HTMLElement>(`[${OVERLAY_AUTOFOCUS_ATTRIBUTE}]`);
      (nominated ?? focusableWithin(panelEl)[0] ?? panelEl).focus();
    });
    if (instant) return;

    enterBackdrop = animate(backdropEl, { opacity: [0, 1] }, fadeTransition(0.12));
    if (risesFromEdge) {
      // Its own height is exactly as far as it has to travel to clear the edge.
      enterPanel = animate(
        panelEl,
        { y: [panelEl.offsetHeight, 0] },
        springTransition(SHEET_SPRING),
      );
      hintMotion([panelEl], enterPanel, 'transform');
      return;
    }
    // The panel lands rather than fades: a spring with a trace of overshoot is
    // the difference between a surface that arrived and one that was drawn.
    // Only its geometry springs — opacity is over in a third of the time, so
    // the panel is solid well before it stops moving.
    enterPanel = animate(
      panelEl,
      { opacity: [0, 1], y: [12, 0], scale: [0.97, 1] },
      {
        y: springTransition(SURFACE_SPRING),
        scale: springTransition(SURFACE_SPRING),
        opacity: fadeTransition(0.1),
      },
    );
    hintMotion([panelEl], enterPanel);
  });

  createEffect(
    () => props.entry.exiting(),
    (exiting) => {
      if (!exiting) return;
      // Leaving starts now: the layer stops taking the keyboard and the
      // pointer, the surface underneath gets them back, and focus returns
      // without waiting for the fade.
      backdropEl.inert = true;
      modal?.release();
      returnFocus();
      if (instant) {
        queueMicrotask(() => props.onExited());
        return;
      }

      enterBackdrop?.stop();
      enterPanel?.stop();
      // A sheet goes back down the way the house sheet does, its backdrop
      // fading with it so the page is not uncovered under a panel still there.
      const travel = risesFromEdge ? sheetExit() : null;
      const backdropExit = animate(backdropEl, { opacity: 0 }, travel ?? fadeTransition(0.1));
      // Nothing springs on the way out. A dismissal the user asked for should
      // be gone, not negotiated with, and a spring on an already-transparent
      // panel only holds its compositor layer open for the extra frames.
      const panelExit =
        travel === null
          ? animate(panelEl, { opacity: 0, y: 6, scale: 0.985 }, fadeTransition(0.12))
          : animate(panelEl, { y: panelEl.offsetHeight }, travel);
      exitMotion.push(backdropExit, panelExit);
      hintMotion([panelEl], panelExit);

      const finish = (): void => props.onExited();
      void Promise.allSettled([backdropExit.finished, panelExit.finished]).then(finish, finish);
    },
  );

  onCleanup(() => {
    props.entry.panel = null;
    props.entry.layer = null;
    modal?.release();
    enterBackdrop?.stop();
    enterPanel?.stop();
    for (const motion of exitMotion) motion.stop();
    // Reclaim focus only if nothing else has taken it. A dialog that opened
    // another one must not pull focus back out of its replacement.
    if (document.activeElement === document.body) focusTarget(props.entry.returnTo)?.focus();
  });

  function canDismissFromBackdrop(): boolean {
    return props.entry.dismissible && !props.entry.busy() && !props.entry.exiting();
  }

  return (
    <div
      ref={backdropEl}
      class={[
        'fixed inset-0 grid bg-black/62 backdrop-blur-[3px]',
        {
          'items-start justify-items-center p-5 pt-[min(14vh,120px)]': props.shape.anchor === 'top',
          'place-items-center p-5': props.shape.anchor === 'center',
          'items-end justify-items-center pt-3 frame:(place-items-center p-5)':
            props.shape.anchor === 'sheet',
        },
      ]}
      onPointerDown={(event) => {
        const onBackdrop = event.target === event.currentTarget;
        // A press inside a dialog that is up belongs to the dialog. A press on
        // the backdrop, or anywhere at all once the layer is leaving, can still
        // be held when the layer is gone, and its click must not reach what the
        // layer covered.
        if (!onBackdrop && !props.entry.exiting()) return;
        claimPress();
        // Only the primary button of the primary pointer dismisses: a
        // right-click or a second finger on the dim area is not "close".
        if (!onBackdrop || !event.isPrimary || event.button !== 0 || !canDismissFromBackdrop())
          return;
        // A finger may be starting a scroll; it dismisses when it lifts in
        // place. A mouse dismisses on the press, as a click outside does.
        if (event.pointerType === 'touch' || event.pointerType === 'pen') {
          backdropTouch = { id: event.pointerId, x: event.clientX, y: event.clientY };
          return;
        }
        props.onDismiss();
      }}
      onPointerUp={(event) => {
        const touch = backdropTouch;
        backdropTouch = null;
        if (touch === null || touch.id !== event.pointerId) return;
        if (Math.hypot(event.clientX - touch.x, event.clientY - touch.y) > TOUCH_SLOP_PX) return;
        if (event.target !== event.currentTarget || !canDismissFromBackdrop()) return;
        props.onDismiss();
      }}
      onPointerCancel={() => {
        backdropTouch = null;
      }}
    >
      <div
        ref={panelEl}
        role="dialog"
        aria-modal="true"
        aria-labelledby={props.shape.labelledBy}
        aria-describedby={props.shape.describedBy}
        // Focusable from script only: the fallback when the dialog holds
        // nothing else that can take focus.
        tabindex="-1"
        class={[
          'w-full outline-none rounded-lg border border-solid border-line2 bg-panel text-body shadow-over',
          props.shape.widthClass,
          props.shape.padClass,
          props.shape.anchor === 'sheet'
            ? 'max-h-full overflow-y-auto overscroll-contain rounded-b-none border-b-0 pb-[max(20px,env(safe-area-inset-bottom))] frame:(max-h-[calc(100dvh-40px)] rounded-b-lg border-b pb-5)'
            : 'overflow-hidden',
        ]}
      >
        {props.children}
      </div>
    </div>
  );
};
