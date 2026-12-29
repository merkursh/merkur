import { OUT_EASE } from '@merkur/quicksilver/motion';
import { COLORS } from '@merkur/quicksilver/tokens';
import type { Device, MachineUsage } from '@merkur/shared';
import { animate, stagger } from 'motion';
import {
  type Component,
  createEffect,
  createMemo,
  createSignal,
  For,
  flush,
  Match,
  onCleanup,
  onSettled,
  Show,
  Switch,
  untrack,
} from 'solid-js';

import type {
  DeviceListStatus,
  DeviceOperation,
  LinkCommandStatus,
} from '../app/createDeviceListController';
import HoldButton from '../components/HoldButton';
import MerkurOrb from '../components/MerkurOrb';
import StatusGlyph, { type MachineStatus } from '../components/StatusGlyph';
import { tooltip } from '../components/tooltip';
import { createClipWatch } from '../components/truncated';
import { createKeybinds } from '../hooks/createKeybinds';
import { ariaBool } from '../lib/aria';
import { stepIndex } from '../lib/keybinds';
import {
  hintMotion,
  motionDuration,
  NAV_SPRING,
  revealDisclosure,
  springTransition,
} from '../lib/motion';
import { createOwnedTimeout } from '../lib/owned-scheduled-callback';
import { formatExactTime, formatLastSeenCompact } from '../lib/relative-time';
import { rovingFocus } from '../lib/roving-focus';

/** Per-row entrance step, and the total the whole cascade may occupy. */
const ROW_STAGGER_MAX_S = 0.03;
const ROW_CASCADE_BUDGET_S = 0.09;

/**
 * How long a status keeps being presented as current after the stream carrying
 * it stops being live.
 *
 * A reconnect — a foregrounded tab, a network change, a stream the server
 * rotated — is normally answered within a few hundred milliseconds by a
 * zero-byte `resume` that confirms every row. Greying the whole list out for
 * that would make an ordinary blink look like an outage. Past this, the list no
 * longer has anyone telling it these machines are up, and says so.
 */
const PRESENCE_STALE_GRACE_MS = 4_000;

/** How often "last seen" figures are recomputed while the list is on screen. */
const LAST_SEEN_TICK_MS = 30_000;

interface Props {
  connecting: boolean;
  devices: Device[];
  error: string;
  /** Whether this screen's route is the one on show, so its keys are live. */
  keysActive: boolean;
  listStatus: DeviceListStatus;
  linkCommand: string;
  machineUsage: MachineUsage | null;
  linkCommandStatus: LinkCommandStatus;
  operation: DeviceOperation | null;
  selectedDeviceId: string | null;
  serverRelease: string | null;
  onSelect: (device: Device) => void;
  onLogout: () => void;
  onOpenCreateBox: () => void;
  onOpenRename: (device: Device) => void;
  onRemoveDevice: (device: Device) => Promise<void>;
  onOpenLinkApproval: () => void;
  onStartDevice: (deviceId: string) => Promise<boolean>;
  onOpenSettings: () => void;
  onRefreshLink: () => void;
}

/**
 * Whether a row's status is being confirmed, and if not, whether anything is
 * still trying to.
 *
 * The glyph looks the same for the last two — a list that has not been
 * confirmed must not assert a machine is up, whoever is working on confirming
 * it — but they are not the same sentence. A reload starts a stream and reaches
 * its first frame a few hundred milliseconds later; saying "paused" across that
 * window announces a fault to describe a startup, which is exactly what the
 * grace below exists to stop a reconnect doing.
 */
type RowPresence = 'confirmed' | 'checking' | 'paused';

/** The state in words, for the glyph's accessible name. */
function statusLabel(status: MachineStatus, presence: RowPresence): string {
  const word =
    status === 'working'
      ? 'Working'
      : status === 'online'
        ? 'Online'
        : status === 'degraded'
          ? 'Down'
          : 'Off';
  if (status === 'working' || presence === 'confirmed') return word;
  return presence === 'checking'
    ? `${word} — last known, checking now`
    : `${word} — not confirmed, live updates are paused`;
}

const DeviceList: Component<Props> = (props) => {
  let sectionEl!: HTMLElement;
  const [openMenuDeviceId, setOpenMenuDeviceId] = createSignal<string | null>(null);
  const [copyState, setCopyState] = createSignal<'idle' | 'command' | 'error'>('idle');
  const [startingDeviceId, setStartingDeviceId] = createSignal<string | null>(null);

  async function startDevice(deviceId: string): Promise<void> {
    setStartingDeviceId(deviceId);
    setOpenMenuDeviceId(null);
    try {
      await props.onStartDevice(deviceId);
    } finally {
      // The row returns to online through the device stream, not from here.
      setStartingDeviceId(null);
    }
  }
  const copyFeedbackTimeout = createOwnedTimeout(
    (callback, delayMs) => window.setTimeout(callback, delayMs),
    (handle) => window.clearTimeout(handle),
  );
  onCleanup(() => copyFeedbackTimeout.cancel());

  // Whether anything is currently confirming the statuses on screen. A list
  // hydrated from the persisted cache starts unconfirmed however recent it
  // looks — it is a record of what was true when the app was last open, which
  // on a phone can be days.
  const [presenceVerified, setPresenceVerified] = createSignal(props.listStatus === 'live');
  const presenceGrace = createOwnedTimeout(
    (callback, delayMs) => window.setTimeout(callback, delayMs),
    (handle) => window.clearTimeout(handle),
  );
  onCleanup(() => presenceGrace.cancel());
  // Plain mirror, not the signal: this decides control flow inside the same
  // tick as the write above it, and Solid 2 defers a setter's visibility.
  let everVerified = props.listStatus === 'live';

  createEffect(
    () => props.listStatus,
    (status) => {
      if (status === 'live') {
        presenceGrace.cancel();
        everVerified = true;
        setPresenceVerified(true);
        return;
      }
      // Nothing has ever confirmed this list, so there is nothing to hold.
      if (!everVerified) {
        setPresenceVerified(false);
        return;
      }
      if (!presenceGrace.isArmed()) {
        presenceGrace.arm(() => setPresenceVerified(false), PRESENCE_STALE_GRACE_MS);
      }
    },
  );

  // Only `offline` means nobody is confirming these rows. Every other
  // unconfirmed status has a stream opening behind it, including the one a
  // reload starts with, so the row says it is checking rather than paused.
  const rowPresence = createMemo<RowPresence>(() =>
    presenceVerified() ? 'confirmed' : props.listStatus === 'offline' ? 'paused' : 'checking',
  );

  // "4 m" has to keep being true while the screen sits open. One coarse ticker
  // for the whole list, armed only while a row could be showing one.
  const [nowMs, setNowMs] = createSignal(Date.now());
  const lastSeenTick = createOwnedTimeout(
    (callback, delayMs) => window.setTimeout(callback, delayMs),
    (handle) => window.clearTimeout(handle),
  );
  onCleanup(() => lastSeenTick.cancel());
  createEffect(
    () => props.devices.length > 0,
    (hasRows) => {
      if (!hasRows) {
        lastSeenTick.cancel();
        return;
      }
      const tick = (): void => {
        setNowMs(Date.now());
        lastSeenTick.arm(tick, LAST_SEEN_TICK_MS);
      };
      lastSeenTick.arm(tick, LAST_SEEN_TICK_MS);
      return () => lastSeenTick.cancel();
    },
  );

  const isConnecting = (device: Device): boolean =>
    props.connecting && props.selectedDeviceId === device.id;
  const operationFor = (device: Device): DeviceOperation['kind'] | null =>
    props.operation?.deviceId === device.id ? props.operation.kind : null;

  /**
   * Whether this browser already has something in flight for the row. A busy
   * row keeps the cursor — its button is `aria-disabled`, never `disabled`,
   * which would drop focus to the body and the highlight with it, so `j` would
   * start again from the top — and answers no second press until it is done.
   */
  const rowBusy = (device: Device): boolean =>
    isConnecting(device) || operationFor(device) !== null || startingDeviceId() === device.id;

  function activateRow(device: Device): void {
    if (rowBusy(device)) return;
    if (device.status === 'offline') void startDevice(device.id);
    else props.onSelect(device);
  }

  /**
   * Which glyph the row's status column carries.
   *
   * Anything this browser has in flight — a connect, a start, a rename, a
   * removal — outranks the machine's own presence, because it is the newer fact
   * and the one the reader is waiting on.
   */
  function rowStatus(device: Device): MachineStatus {
    if (isConnecting(device) || startingDeviceId() === device.id || operationFor(device) !== null) {
      return 'working';
    }
    return device.status;
  }

  /**
   * What the row says under the name: what this machine is, or what is
   * happening to it. The platform and the daemon build are the two facts that
   * do not change from second to second, which is what makes them worth a
   * permanent line; everything transient is in the glyph and the figure.
   */
  function rowSubtitle(device: Device): string {
    if (startingDeviceId() === device.id) return 'Starting…';
    // `isConnecting` is this browser's own connect attempt; `degraded` is the
    // daemon's link to the server. Distinct words for distinct facts.
    if (isConnecting(device)) return 'Connecting…';
    const operation = operationFor(device);
    if (operation === 'rename') return 'Renaming…';
    if (operation === 'remove') return 'Removing…';
    const custody = { hardware: 'hardware key', software: 'key on disk' }[
      device.identitySealBackend
    ];
    return `${device.platform}${device.version === null ? '' : ` · ${device.version}`} · ${custody}`;
  }

  /**
   * The row's right-hand figure: how long ago this machine was last heard from.
   *
   * A machine that is up right now is being seen, and its figure is small
   * rather than absent — one column, one meaning, read straight down. An em
   * dash is the only other value, and it means the server has never heard from
   * this daemon at all.
   */
  function rowAge(device: Device): string {
    return device.lastSeen === null ? '—' : formatLastSeenCompact(device.lastSeen, nowMs());
  }

  /**
   * What the row's figure and update chip abbreviate, in words: the row
   * button's description, so it is read with the row rather than kept in a
   * tooltip on a span nobody can focus.
   */
  function rowFacts(device: Device): string {
    const facts: string[] = [];
    if (device.lastSeen !== null) facts.push(`Last seen ${formatExactTime(device.lastSeen)}.`);
    if (hasUpdateAvailable(device)) {
      facts.push(
        `Runs ${device.version}. It updates to ${props.serverRelease} on its next connection.`,
      );
    }
    return facts.join(' ');
  }

  /**
   * The row button's tooltip: the name and caption whole, only while either is
   * cut off. The facts are not in it: the cursor visits rows all day, and a
   * label rising over every row it rests on is noise on the most used surface
   * in the app. The facts are the row's `aria-description` for a screen reader,
   * and the figure and the update chip carry them for a pointer that asks.
   */
  function rowTooltip(device: Device, clipped: boolean): string {
    return clipped ? `${device.name} — ${rowSubtitle(device)}` : '';
  }

  async function copyToClipboard(
    value: string,
    elementId: string,
    copied: 'command',
  ): Promise<void> {
    if (value.length === 0) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopyState(copied);
    } catch {
      const element = document.getElementById(elementId);
      if (element !== null) {
        // `y` works with the panel folded, and a selection inside a closed
        // `<details>` is a selection nobody can see or copy by hand.
        const details = element.closest('details');
        if (details !== null && !details.open) details.open = true;
        const selection = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(element);
        selection?.removeAllRanges();
        selection?.addRange(range);
      }
      setCopyState('error');
    }
    copyFeedbackTimeout.arm(() => setCopyState('idle'), 1_800);
  }

  const copyLinkCommand = (): Promise<void> =>
    copyToClipboard(props.linkCommand, 'link-command', 'command');

  const linkCommandBusy = (): boolean =>
    props.linkCommandStatus === 'loading' || props.linkCommandStatus === 'refreshing';

  /**
   * Re-issues the link command, once at a time. The Refresh button stays
   * focusable while it works (`aria-disabled`, never `disabled`), so this is
   * the guard that keeps a second press, or `R`, from issuing another.
   */
  function refreshLink(): void {
    if (linkCommandBusy()) return;
    props.onRefreshLink();
  }

  /**
   * What `y` and `R` did, for a screen reader, and for anyone with the panel
   * folded, where the button that shows the outcome is not on screen. Read
   * from the same state the buttons show, into one region mounted with the
   * screen, so each change is heard.
   */
  const linkAnnouncement = (): string => {
    if (copyState() === 'command') return 'Link command copied';
    if (copyState() === 'error') return 'Copy failed, command selected';
    return props.linkCommandStatus === 'refreshing' ? 'Refreshing the link command' : '';
  };

  const duplicateCounts = createMemo(() => {
    const counts = new Map<string, number>();
    for (const device of props.devices) {
      const key = deviceKey(device);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  });

  const hasDuplicate = (device: Device): boolean =>
    (duplicateCounts().get(deviceKey(device)) ?? 0) > 1;

  // A daemon runs exactly the server's release and converges on its next connection, so any
  // difference is an update that machine has not taken yet (offline, or mid-swap).
  const hasUpdateAvailable = (device: Device): boolean =>
    device.version !== null &&
    props.serverRelease !== null &&
    device.version !== props.serverRelease;

  createEffect(
    () => openMenuDeviceId(),
    (openId) => {
      if (openId === null) return;

      const closeFromOutside = (event: PointerEvent): void => {
        const target = event.target;
        if (!(target instanceof Element)) return;
        const menuRoot = target.closest<HTMLElement>('[data-device-menu-root]');
        if (menuRoot?.dataset.deviceMenuRoot !== openId) setOpenMenuDeviceId(null);
      };
      const closeFromEscape = (event: KeyboardEvent): void => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        setOpenMenuDeviceId(null);
        document.getElementById(`device-menu-button-${openId}`)?.focus();
      };
      // Tab out of the menu, or anything else that hands focus to a control
      // outside it, closes it: a menu left open behind the focus also holds
      // the pointer's cursor still (`moveCursorTo`). A null `relatedTarget` is
      // focus leaving the window, or a Safari click that focuses nothing; the
      // reader has not gone anywhere, so the menu stays.
      const closeFromFocusOut = (event: FocusEvent): void => {
        const root = document.querySelector(`[data-device-menu-root="${CSS.escape(openId)}"]`);
        if (root === null || !(event.target instanceof Node) || !root.contains(event.target)) {
          return;
        }
        const next = event.relatedTarget;
        if (next instanceof Node && !root.contains(next)) setOpenMenuDeviceId(null);
      };

      document.addEventListener('pointerdown', closeFromOutside);
      document.addEventListener('keydown', closeFromEscape);
      document.addEventListener('focusout', closeFromFocusOut);
      return () => {
        document.removeEventListener('pointerdown', closeFromOutside);
        document.removeEventListener('keydown', closeFromEscape);
        document.removeEventListener('focusout', closeFromFocusOut);
      };
    },
  );

  /** Whether the row's menu is unavailable: a connect or another change is running. */
  const menuUnavailable = (device: Device): boolean =>
    isConnecting(device) || props.operation !== null;

  /** Whether the open menu hangs above its trigger rather than below it. */
  const [menuAbove, setMenuAbove] = createSignal(false);

  /**
   * Opens a row's menu and focuses the item `pick` chooses once it is in the
   * document. Deferred a microtask because the menu is not rendered until the
   * write above it flushes.
   *
   * The menu hangs below its trigger inside the scrolling pane, which clips it
   * on the last rows. It is measured against the pane before the first frame
   * paints, and one that would run past the pane's bottom opens upwards when
   * there is room above. Layout sizes, not the box on screen: the entrance
   * animation scales the menu, and its first frame is smaller than the menu.
   */
  function openMenu(deviceId: string, pick: (menu: HTMLElement) => HTMLElement | null): void {
    setMenuAbove(false);
    setOpenMenuDeviceId(deviceId);
    queueMicrotask(() => {
      const menu = document.getElementById(`device-menu-${deviceId}`);
      if (menu === null) return;
      const root = menu.parentElement;
      const pane = menu.closest<HTMLElement>('.app-pane');
      if (root !== null && pane !== null) {
        const rootBox = root.getBoundingClientRect();
        const paneBox = pane.getBoundingClientRect();
        const height = menu.offsetHeight;
        if (rootBox.bottom + height > paneBox.bottom && rootBox.top - height >= paneBox.top) {
          setMenuAbove(true);
          flush();
        }
      }
      pick(menu)?.focus();
    });
  }

  function toggleMenu(device: Device): void {
    if (menuUnavailable(device)) return;
    if (openMenuDeviceId() === device.id) {
      setOpenMenuDeviceId(null);
      return;
    }
    openMenu(device.id, (menu) => menu.querySelector<HTMLElement>('[role="menuitem"]'));
  }

  /**
   * `x` aims rather than acts: it opens the row's menu on its remove control,
   * and holding there — `x` again, Enter or Space — is what removes. The same
   * two steps the pointer takes, and the same confirmation.
   */
  function aimRemove(device: Device): void {
    if (menuUnavailable(device)) return;
    openMenu(device.id, () => document.getElementById(`device-remove-${device.id}`));
  }

  function removeDevice(device: Device): void {
    // Closed, and committed, before the removal starts: an action holds every
    // write made in the frame it starts in until it settles.
    setOpenMenuDeviceId(null);
    flush();
    // The control that confirmed unmounts with the menu, and the menu's trigger
    // is unavailable while the removal runs. The row's own button stays focusable
    // through it, so the cursor stays on this row until its departure passes
    // the cursor on.
    sectionEl
      .querySelector<HTMLButtonElement>(`[data-device-row="${CSS.escape(device.id)}"] button`)
      ?.focus();
    void props.onRemoveDevice(device);
  }

  // The arrows, Home and End, and the one Tab stop are `rovingFocus` on the
  // menu. The open menu also owns `j`/`k` for as long as it is open, and says
  // so by stopping propagation before the app's keyboard layer sees the press.
  // Keys it does not handle keep bubbling on purpose: `r` and `x` mean the
  // same thing here as they do on the row behind it.
  function onMenuKeyDown(event: KeyboardEvent): void {
    const delta = event.key === 'j' ? 1 : event.key === 'k' ? -1 : null;
    if (delta === null) return;
    const menu = event.currentTarget as HTMLElement;
    const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
    const nextIndex = stepIndex(
      items.length,
      items.indexOf(document.activeElement as HTMLButtonElement),
      delta,
    );
    if (nextIndex === null) return;
    event.preventDefault();
    event.stopPropagation();
    items[nextIndex]?.focus();
  }

  // The row cursor *is* DOM focus. Each row contributes its first enabled
  // control: the row's own button, which connects or starts the machine and is
  // only ever busy, never disabled, so a row mid-operation keeps its place in
  // the walk and `Enter`/`Space` stay native. A row on its way out is skipped.
  function rowFocusTargets(): HTMLButtonElement[] {
    const rows = Array.from(
      sectionEl.querySelectorAll<HTMLElement>('[data-device-row]:not([data-departing])'),
    );
    const targets: HTMLButtonElement[] = [];
    for (const row of rows) {
      const target = row.querySelector<HTMLButtonElement>('button:not(:disabled)');
      if (target !== null) targets.push(target);
    }
    return targets;
  }

  function moveCursor(delta: 1 | -1): void {
    const targets = rowFocusTargets();
    const current = focusedTarget();
    const nextIndex = stepIndex(
      targets.length,
      current === null ? -1 : targets.indexOf(current),
      delta,
    );
    if (nextIndex === null) return;
    targets[nextIndex]?.focus();
  }

  function jumpCursor(edge: 'first' | 'last'): void {
    const targets = rowFocusTargets();
    (edge === 'first' ? targets[0] : targets.at(-1))?.focus();
  }

  // Hover moves the cursor instead of drawing a second highlight — the same
  // bargain the command palette makes: exactly one row is "here", and the
  // pointer and `j`/`k` are two ways of saying which. `pointermove` rather than
  // `pointerenter`, so a row arriving under a still pointer (a cascade, a
  // status change resizing a row above) cannot take the cursor away from the
  // keys; it moves only when the pointer does.
  function moveCursorTo(row: HTMLElement): void {
    // An open menu owns focus until it closes. Pulling focus to the row behind
    // it on a stray pointer move would dismiss it mid-aim.
    if (openMenuDeviceId() !== null) return;
    if (cursorRowId() === row.dataset.deviceRow) return;
    // Hovered means on screen, so there is nothing to scroll into view and a
    // scroll here would only fight the pointer.
    row.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
  }

  function focusedTarget(): HTMLButtonElement | null {
    const active = document.activeElement;
    return active instanceof HTMLButtonElement && sectionEl.contains(active) ? active : null;
  }

  // The cursor is DOM focus, and the row tint is how it shows: mirror focus
  // into a signal so the row can wear the same highlight the pointer gets on
  // hover, instead of an outline drawn inside it. `focusin`/`focusout` bubble,
  // so one pair of listeners on the section covers every row and every control
  // inside one — including an open actions menu, which is still that row.
  const [cursorRowId, setCursorRowId] = createSignal<string | null>(null);

  // The row focus was last in, kept after focus leaves for a dialog: the dialog
  // hands focus back to that row's actions button when it closes, so a row
  // that departs meanwhile has to wait for that hand-back to pass it on.
  let lastFocusRowId: string | null = null;

  onSettled(() => {
    const onFocusIn = (event: FocusEvent): void => {
      const target = event.target;
      const row =
        target instanceof Element ? target.closest<HTMLElement>('[data-device-row]') : null;
      const id = row?.dataset.deviceRow ?? null;
      if (id !== null) lastFocusRowId = id;
      setCursorRowId(id);
    };
    const onFocusOut = (event: FocusEvent): void => {
      // A move within the list is answered by the `focusin` that follows.
      const next = event.relatedTarget;
      if (next instanceof Node && sectionEl.contains(next)) return;
      setCursorRowId(null);
    };

    sectionEl.addEventListener('focusin', onFocusIn);
    sectionEl.addEventListener('focusout', onFocusOut);
    return () => {
      sectionEl.removeEventListener('focusin', onFocusIn);
      sectionEl.removeEventListener('focusout', onFocusOut);
    };
  });

  /** The machine the cursor is on, which is the row containing focus. */
  function cursorDevice(): Device | null {
    const row = focusedTarget()?.closest<HTMLElement>('[data-device-row]');
    const id = row?.dataset.deviceRow;
    return props.devices.find((device) => device.id === id) ?? null;
  }

  function withCursorDevice(act: (device: Device) => void): () => void {
    return () => {
      const device = cursorDevice();
      if (device !== null) act(device);
    };
  }

  // A list without a cursor makes every row action a dead key, so the list
  // takes one as soon as it has rows and the route is showing.
  //
  // Deferred a microtask because the effect runs on the same turn as the write
  // that grew the list, before `For` has put the rows in the document — the
  // same reason `openMenu` defers reaching for its first menu item. And only
  // taken when nothing inside the list already holds focus, so it cannot yank
  // focus back from a header button the user just tabbed to — nor out of a
  // dialog open over the list, which the list changing under it (a machine
  // another browser removed) used to do, parking the cursor on the first row.
  //
  // Not where no pointer is fine: on a phone the cursor is a tint nobody
  // asked for on a row nobody touched, and there are no keys to act on it.
  createEffect(
    () => props.keysActive && props.devices.length > 0,
    (ready) => {
      if (!ready || !window.matchMedia('(any-pointer: fine)').matches) return;
      queueMicrotask(() => {
        const active = document.activeElement;
        if (active instanceof Element && sectionEl.contains(active)) return;
        if (active?.closest('[aria-modal="true"]') != null) return;
        // Prefer the machine this browser is connected to. Returning from a
        // terminal, that is the row the highlight belongs on and the one
        // `Enter` should reconnect; parking the cursor on the first row would
        // put the highlight somewhere the user never chose.
        const targets = rowFocusTargets();
        const selectedId = props.selectedDeviceId;
        const selected =
          selectedId === null
            ? undefined
            : targets.find(
                (target) =>
                  target.closest<HTMLElement>('[data-device-row]')?.dataset.deviceRow ===
                  selectedId,
              );
        (selected ?? targets[0])?.focus();
      });
    },
  );

  createKeybinds({
    title: 'Machines',
    active: () => props.keysActive,
    bindings: [
      { keys: 'j', label: 'Next machine', keyOnly: true, run: () => moveCursor(1) },
      { keys: 'k', label: 'Previous machine', keyOnly: true, run: () => moveCursor(-1) },
      { keys: 'g g', label: 'First machine', keyOnly: true, run: () => jumpCursor('first') },
      { keys: 'G', label: 'Last machine', keyOnly: true, run: () => jumpCursor('last') },
      {
        keys: 'o',
        label: 'Connect to machine',
        keyOnly: true,
        run: withCursorDevice(activateRow),
      },
      {
        keys: 's',
        label: 'Start machine',
        keyOnly: true,
        run: withCursorDevice((device) => {
          if (!rowBusy(device)) void startDevice(device.id);
        }),
      },
      {
        keys: 'r',
        label: 'Rename machine',
        keyOnly: true,
        run: withCursorDevice(openRename),
      },
      {
        keys: 'x',
        label: 'Remove machine, then hold',
        keyOnly: true,
        run: withCursorDevice(aimRemove),
      },
      { keys: 'n', label: 'New box', run: () => props.onOpenCreateBox() },
      { keys: 'a', label: 'Approve link code', run: () => props.onOpenLinkApproval() },
      { keys: 'y', label: 'Copy link command', run: () => void copyLinkCommand() },
      { keys: 'R', label: 'Refresh link command', run: refreshLink },
    ],
  });

  function openRename(device: Device): void {
    setOpenMenuDeviceId(null);
    // Focus the trigger before the overlay opens. The overlay host captures
    // the active element to restore focus to on close, and the menu item that
    // holds focus right now unmounts with the menu.
    document.getElementById(`device-menu-button-${device.id}`)?.focus();
    props.onOpenRename(device);
  }

  // True only while the section-wide fade below is still running.
  let entranceFading = true;

  // Screen entrance. Only the section animates opacity: nested opacity
  // animations multiply, so the rails and rows below move on transform alone
  // and inherit this one fade.
  onSettled(() => {
    const entrance = animate(
      sectionEl,
      {
        opacity: [0, 1],
        transform: ['translateY(14px)', 'translateY(0px)'],
      },
      {
        duration: motionDuration(0.18),
        ease: OUT_EASE,
      },
    );
    hintMotion([sectionEl], entrance);
    const clearFading = (): void => {
      entranceFading = false;
    };
    entrance.finished.then(clearFading, clearFading);

    const railTargets = Array.from(sectionEl.querySelectorAll<HTMLElement>('[data-rail-fade]'));
    const railMotion = animate(
      railTargets,
      {
        transform: ['translateY(8px)', 'translateY(0px)'],
      },
      {
        duration: motionDuration(0.16),
        ease: OUT_EASE,
        delay: stagger(motionDuration(0.025, 0)),
      },
    );
    hintMotion(railTargets, railMotion);

    return () => {
      entrance.stop();
      railMotion.stop();
    };
  });

  // Rows cannot be wired at mount: on a cold start the list is still a
  // skeleton then, so querying rows there finds nothing. Cascade them once,
  // the first render that actually has devices.
  let rowsAnimated = false;
  let rowMotion: ReturnType<typeof animate> | null = null;
  onCleanup(() => rowMotion?.stop());

  // Every machine this list has shown, by id rather than by row: a row is
  // re-created whenever its record is replaced, and a status change must not
  // read as a machine arriving.
  const shownDeviceIds = new Set<string>();
  const arrivalMotions = new Set<ReturnType<typeof animate>>();
  onCleanup(() => {
    for (const motion of arrivalMotions) motion.stop();
  });

  /**
   * A machine linked while the list is on screen is the moment the reader ran
   * the setup command for, so it arrives the way the first rows did and then
   * carries an accent wash for a moment, so the eye finds it wherever it
   * landed. Only the wash outlasts the entrance, and it never moves anything.
   */
  function arrive(rows: HTMLElement[]): void {
    const entrance = animate(
      rows,
      { opacity: [0, 1], transform: ['translateX(-8px)', 'translateX(0px)'] },
      { duration: motionDuration(0.14), ease: OUT_EASE },
    );
    hintMotion(rows, entrance);
    const wash = animate(
      rows,
      { backgroundColor: [COLORS.accentsoft, 'rgba(127, 90, 240, 0)'] },
      { duration: motionDuration(0.7), ease: OUT_EASE, delay: motionDuration(0.14, 0) },
    );
    for (const motion of [entrance, wash]) {
      arrivalMotions.add(motion);
      const settle = (): void => {
        arrivalMotions.delete(motion);
      };
      motion.finished.then(settle, settle);
    }
    const clearWash = (): void => {
      for (const row of rows) row.style.backgroundColor = '';
    };
    wash.finished.then(clearWash, clearWash);
  }

  createEffect(
    () => props.devices,
    (devices) => {
      if (devices.length === 0) return;
      if (rowsAnimated) {
        const arrivals: HTMLElement[] = [];
        for (const device of devices) {
          if (shownDeviceIds.has(device.id)) continue;
          shownDeviceIds.add(device.id);
          const row = sectionEl.querySelector(`[data-device-row="${CSS.escape(device.id)}"]`);
          if (row instanceof HTMLElement) arrivals.push(row);
        }
        if (arrivals.length > 0) arrive(arrivals);
        return;
      }
      const rows = Array.from(sectionEl.querySelectorAll<HTMLElement>('.device-row'));
      if (rows.length === 0) return;

      rowsAnimated = true;
      for (const device of devices) shownDeviceIds.add(device.id);
      // A fixed per-row step makes the cascade scale with the machine count: at
      // 30ms a ten-machine list finished 270ms after the first row, so the list
      // felt slower the more you owned. Divide a fixed budget across the rows
      // instead, so the whole cascade always lands within it.
      const rowStagger = Math.min(
        ROW_STAGGER_MAX_S,
        ROW_CASCADE_BUDGET_S / Math.max(1, rows.length - 1),
      );
      // Cached devices render during the section fade, so rows move on transform
      // alone to avoid multiplying it. On a cold start they arrive after that
      // fade has finished and need their own, or they pop in at full opacity.
      rowMotion = animate(
        rows,
        entranceFading
          ? { transform: ['translateX(-8px)', 'translateX(0px)'] }
          : { opacity: [0, 1], transform: ['translateX(-8px)', 'translateX(0px)'] },
        {
          duration: motionDuration(0.14),
          ease: OUT_EASE,
          delay: stagger(motionDuration(rowStagger, 0)),
        },
      );
      hintMotion(rows, rowMotion);
    },
  );

  /**
   * Machines that have left the list but are still leaving the screen, each
   * with the slot it held. A removed row used to vanish in one frame and every
   * row under it jumped up into the hole; now it stays where it was while it
   * fades, and the rows below slide into its place once it has gone. The list
   * of record never waits on this: `props.devices` is already without it.
   */
  const departing = new Map<string, { readonly device: Device; readonly index: number }>();
  /** Ids whose exit is under way, so each row leaves once. */
  const leaving = new Set<string>();
  /** Each running exit, by id, so a row that comes back can be stopped mid-exit. */
  const departureMotions = new Map<string, ReturnType<typeof animate>>();
  /** The rows below a departure, sliding into its place. */
  const slideMotions = new Set<ReturnType<typeof animate>>();
  const dialogWatches = new Set<MutationObserver>();
  let disposed = false;
  onCleanup(() => {
    disposed = true;
    for (const motion of departureMotions.values()) motion.stop();
    for (const motion of slideMotions) motion.stop();
    for (const watch of dialogWatches) watch.disconnect();
  });
  const [departuresSettled, setDeparturesSettled] = createSignal(0);
  // The list as first shown: the baseline the next departure is measured from.
  let shownRows: readonly Device[] = untrack(() => props.devices);

  const rows = createMemo((): readonly Device[] => {
    departuresSettled();
    const devices = props.devices;
    const live = new Set(devices.map((device) => device.id));
    for (const id of departing.keys()) {
      if (live.has(id)) departing.delete(id);
    }
    // Only a list on screen, past its first cascade, plays a departure; one
    // that is not showing simply drops the row.
    if (rowsAnimated && props.keysActive) {
      shownRows.forEach((device, index) => {
        if (!live.has(device.id) && !departing.has(device.id)) {
          departing.set(device.id, { device, index });
        }
      });
    } else {
      departing.clear();
    }
    const merged = [...devices];
    for (const entry of [...departing.values()].sort((a, b) => a.index - b.index)) {
      merged.splice(Math.min(entry.index, merged.length), 0, entry.device);
    }
    shownRows = merged;
    return merged;
  });

  createEffect(rows, () => {
    // Back while still leaving: a removal this browser showed at once, which
    // the server refused. The row returns to its place as it was.
    for (const id of leaving) {
      if (!departing.has(id)) restoreDeparting(id);
    }
    for (const id of departing.keys()) {
      if (leaving.has(id)) continue;
      const row = sectionEl.querySelector(`[data-device-row="${CSS.escape(id)}"]`);
      if (!(row instanceof HTMLElement)) continue;
      leaving.add(id);
      depart(id, row);
    }
  });

  /** Hands the cursor to the nearest row that is staying: below first, else above. */
  function focusNeighbour(row: HTMLElement): void {
    const all = Array.from(sectionEl.querySelectorAll<HTMLElement>('[data-device-row]'));
    const at = all.indexOf(row);
    const order = [...all.slice(at + 1), ...all.slice(0, Math.max(0, at)).reverse()];
    for (const candidate of order) {
      if (candidate.hasAttribute('data-departing')) continue;
      const target = candidate.querySelector<HTMLButtonElement>('button:not(:disabled)');
      if (target === null) continue;
      target.focus({ preventScroll: true });
      return;
    }
  }

  function depart(id: string, row: HTMLElement): void {
    // Out of the walk and out of reach of the pointer, but not inert: a dialog
    // that closes hands focus back into this row, and that hand-back has to
    // land for the cursor to be passed on from here.
    row.dataset.departing = '';
    row.style.pointerEvents = 'none';
    if (row.contains(document.activeElement)) focusNeighbour(row);
    const exit = animate(
      row,
      { opacity: 0, transform: 'translateX(-8px)' },
      { duration: motionDuration(0.14), ease: OUT_EASE },
    );
    hintMotion([row], exit);
    departureMotions.set(id, exit);
    const finished = (): void => {
      departureMotions.delete(id);
      settleDeparture(id, row);
    };
    exit.finished.then(finished, finished);
  }

  /** Stops a row's exit and puts it back: it is in the list again. */
  function restoreDeparting(id: string): void {
    leaving.delete(id);
    // A stopped animation leaves `finished` unsettled, so the exit never settles.
    departureMotions.get(id)?.stop();
    departureMotions.delete(id);
    const row = sectionEl.querySelector(`[data-device-row="${CSS.escape(id)}"]`);
    if (!(row instanceof HTMLElement)) return;
    delete row.dataset.departing;
    row.style.pointerEvents = '';
    const back = animate(
      row,
      { opacity: 1, transform: 'translateX(0px)' },
      { duration: motionDuration(0.14), ease: OUT_EASE },
    );
    hintMotion([row], back);
  }

  /** Calls `then` once no modal surface is left in the document. */
  function afterDialogs(then: () => void): void {
    const watch = new MutationObserver(() => {
      if (document.querySelector('[aria-modal="true"]') !== null) return;
      watch.disconnect();
      dialogWatches.delete(watch);
      then();
    });
    dialogWatches.add(watch);
    watch.observe(document.body, { childList: true, subtree: true });
  }

  function settleDeparture(id: string, row: HTMLElement): void {
    if (disposed) return;
    // The cursor was on this row when a dialog took focus — its rename dialog,
    // open while another browser removed the machine. It returns focus here as
    // it closes, so the row waits for that and then passes the cursor on,
    // rather than leaving it nowhere.
    if (lastFocusRowId === id && document.querySelector('[aria-modal="true"]') !== null) {
      afterDialogs(() => settleDeparture(id, row));
      return;
    }
    if (
      row.contains(document.activeElement) ||
      (lastFocusRowId === id && document.activeElement === document.body)
    ) {
      focusNeighbour(row);
    }
    leaving.delete(id);
    if (!departing.delete(id)) return;
    shownDeviceIds.delete(id);
    shownRows = shownRows.filter((device) => device.id !== id);

    const survivors = Array.from(
      sectionEl.querySelectorAll<HTMLElement>('[data-device-row]:not([data-departing])'),
    );
    const before = survivors.map((survivor) => survivor.getBoundingClientRect().top);
    setDeparturesSettled((count) => count + 1);
    // Apply the removal now, so the rows below can be measured in their new
    // places and started from their old ones before the frame is painted.
    flush();
    survivors.forEach((survivor, index) => {
      if (!survivor.isConnected) return;
      const delta = (before[index] ?? 0) - survivor.getBoundingClientRect().top;
      if (Math.abs(delta) < 0.5) return;
      const slide = animate(survivor, { y: [delta, 0] }, springTransition(NAV_SPRING));
      hintMotion([survivor], slide, 'transform');
      slideMotions.add(slide);
      const settle = (): void => {
        slideMotions.delete(slide);
      };
      slide.finished.then(settle, settle);
    });
  }

  return (
    <section ref={sectionEl} id="device-list" class="app-frame">
      <header
        class="flex h-14 shrink-0 items-center gap-2 border-b border-solid border-line1 pl-4 pr-3"
        data-rail-fade
      >
        {/* The mark and the name, both shared elements of the sign-in
            entrance and the sign-out exit: the orb and the wordmark on the
            sign-in card travel to these two slots rather than fading out and
            in, and travel back when the session ends. */}
        {/* At rest here, on its still frame. The splash and sign-in are seen
            once a visit and the mark moves there; this is the screen that stays
            open, and nothing on it moves without a cause. */}
        <span class="flex items-center gap-[10px]">
          <MerkurOrb size={22} class="vt-orb" reduced />
          <span class="wordmark-sm vt-wordmark">Merkur</span>
        </span>
        <span class="flex-1" />
        <button type="button" onClick={props.onOpenSettings} class="btn-quiet btn-sm">
          {/* A cog, not a circle with eight ticks around it — at 13px that
              reads as a sun, which is what a brightness control looks like. */}
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            class="h-[14px] w-[14px]"
            fill="none"
            stroke="currentColor"
            stroke-width="1.9"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2Z" />
            <circle cx="12" cy="12" r="3" />
          </svg>
          Settings
        </button>
        {/* The way out is one press from the home screen rather than three taps
            into a settings tab: it is the only action here that ends the
            session. */}
        <button
          ref={tooltip(() => 'Log out')}
          type="button"
          onClick={props.onLogout}
          aria-label="Log out"
          class="btn-icon h-[30px] w-[30px]"
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            class="h-[15px] w-[15px]"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path d="M15 4H8a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h7" />
            <path d="M10 12h11m0 0-3.5-3.5M21 12l-3.5 3.5" />
          </svg>
        </button>
      </header>

      <div
        class="app-pane"
        data-rail-fade
        aria-busy={ariaBool(
          props.listStatus === 'initial-loading' || props.listStatus === 'refreshing',
        )}
      >
        {/* No badge here, deliberately. Whether these rows are being confirmed
            is a fact about each row, and each row already carries it: an
            unconfirmed glyph keeps its outline and fades its fill, and it waits out
            `PRESENCE_STALE_GRACE_MS` first, so an ordinary reconnect changes
            nothing on screen. A header chip read the raw status instead, which
            made it the one voice with no grace — it announced every foregrounded
            tab and every network change for the ~150 ms a reopen takes, several
            times an hour, which is how an indicator teaches people not to read
            it. A fault that is not merely a reconnect publishes the message
            below, where an explanation belongs. */}
        <div class="flex items-center justify-between pb-1 pl-4 pr-3 pt-[14px]">
          <p class="eyebrow">Machines</p>
          <button
            ref={tooltip(() => 'New box')}
            type="button"
            onClick={props.onOpenCreateBox}
            aria-label="New box"
            class="btn-icon h-[26px] w-[26px] border-transparent"
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 16 16"
              class="h-[13px] w-[13px]"
              fill="none"
              stroke="currentColor"
              stroke-width="1.6"
              stroke-linecap="round"
            >
              <path d="M8 3.5v9M3.5 8h9" />
            </svg>
          </button>
        </div>

        <Switch>
          {/* The rows on screen, not the list of record, so the last machine
              to go still fades before the empty state takes its place. */}
          <Match when={rows().length > 0}>
            {/* 3px of padding so a row's 2px focus ring is not sheared by the
                scroller's own edge. */}
            <div class="flex flex-col px-[5px] py-[3px]">
              <For each={rows()}>
                {(device) => {
                  // The name and the caption cut off at a phone's width; the
                  // row's button, the one stop in the row, offers them whole.
                  const clip = createClipWatch();
                  return (
                    <div
                      data-device-row={device.id}
                      // A mouse, not a finger: a touch that scrolls the list
                      // passes over rows it is not choosing.
                      onPointerMove={(event) => {
                        if (event.pointerType === 'mouse') moveCursorTo(event.currentTarget);
                      }}
                      class={[
                        'device-row pr-3',
                        {
                          'is-cursor bg-cursor shadow-cursor': cursorRowId() === device.id,
                          // The row's entrance animation leaves an identity
                          // transform on it, and any transform but `none` makes
                          // the row a stacking context — which traps its own
                          // menu inside it, so the rows BELOW painted their
                          // last-seen figure and their own dots straight over
                          // the open menu. Raising the whole row for as long as
                          // it owns a menu lifts the menu with it.
                          'z-20': openMenuDeviceId() === device.id,
                        },
                      ]}
                    >
                      <button
                        ref={tooltip(() => rowTooltip(device, clip.clipped()))}
                        type="button"
                        // No focus ring: the row's own highlight is this button's
                        // focus indicator, and drawing both put a rectangle
                        // inside a bar that already says the same thing.
                        class="flex min-w-0 flex-1 cursor-pointer border-none bg-transparent p-0 text-left outline-none transition-opacity duration-fast active:opacity-75 aria-busy:cursor-wait aria-busy:active:opacity-100 motion-reduce:transition-none"
                        aria-busy={ariaBool(rowBusy(device))}
                        aria-disabled={ariaBool(rowBusy(device))}
                        // The figure and the chip abbreviate these; a screen
                        // reader, a keyboard and a phone get them here, where
                        // the tooltip is not.
                        aria-description={rowFacts(device) || undefined}
                        // ui-allow title: the suite finds a machine by this, so
                        // it stays; the browser's tooltip for it does not (see
                        // the cell below).
                        title={
                          device.status === 'offline'
                            ? `Start ${device.name}`
                            : `Connect to ${device.name}`
                        }
                        // One click does the obvious thing for the row's state:
                        // connect when it is reachable, start it when it is not. A
                        // stopped box otherwise looks dead, which is exactly how
                        // the reaper used to strand one.
                        //
                        // A degraded daemon connects rather than starts: its lease
                        // is still held, so the machine is running and starting it
                        // would POST against a box that is already up. Connecting
                        // while the carrier is away still fails with a 503 until it
                        // reattaches — the command is refused, not parked.
                        onClick={() => activateRow(device)}
                      >
                        {/* The whole face of the button, with an empty `title`
                          of its own: a descendant's title, even an empty one,
                          is the one the browser shows, so the row's title
                          stays for the suite without a native tooltip opening
                          beside the row's own. */}
                        <span
                          // ui-allow title: empty, to silence the row's own
                          // title under the pointer, not to show one.
                          title=""
                          class="grid min-w-0 flex-1 grid-cols-[14px_minmax(0,1fr)_auto] items-center gap-x-3 px-3 py-[9px]"
                        >
                          <StatusGlyph
                            status={rowStatus(device)}
                            confirmed={presenceVerified()}
                            label={statusLabel(rowStatus(device), rowPresence())}
                          />
                          <span class="flex min-w-0 flex-col gap-[2px]">
                            <span class="flex min-w-0 items-center gap-2">
                              <span ref={clip.watch} class="row-name">
                                {device.name}
                              </span>
                              <Show when={hasDuplicate(device)}>
                                <span class="chip-warn h-[17px] shrink-0 px-[6px] text-[10px]">
                                  duplicate
                                </span>
                              </Show>
                              <Show when={hasUpdateAvailable(device)}>
                                <span
                                  ref={tooltip(
                                    () =>
                                      `Runs ${device.version}. It updates to ${props.serverRelease} on its next connection.`,
                                  )}
                                  class="chip-accent h-[17px] shrink-0 px-[6px] text-[10px]"
                                >
                                  ↑ {props.serverRelease}
                                </span>
                              </Show>
                            </span>
                            <span ref={clip.watch} class="row-meta">
                              {rowSubtitle(device)}
                            </span>
                          </span>
                          <span
                            ref={tooltip(() =>
                              device.lastSeen === null
                                ? ''
                                : `Last seen ${formatExactTime(device.lastSeen)}`,
                            )}
                            class="row-num"
                          >
                            {rowAge(device)}
                          </span>
                        </span>
                      </button>

                      <div class="relative shrink-0" data-device-menu-root={device.id}>
                        <button
                          id={`device-menu-button-${device.id}`}
                          type="button"
                          aria-haspopup="menu"
                          aria-expanded={ariaBool(openMenuDeviceId() === device.id)}
                          aria-controls={`device-menu-${device.id}`}
                          aria-label={`Machine actions for ${device.name}`}
                          // Unavailable, not disabled: focus stays on it, and
                          // the reason is there to be read.
                          aria-disabled={ariaBool(menuUnavailable(device))}
                          aria-describedby={
                            isConnecting(device)
                              ? 'device-menu-connecting'
                              : props.operation !== null
                                ? 'device-menu-busy'
                                : undefined
                          }
                          // 16 px of glyph, 44 px of target: on a phone this is
                          // the only way to rename or remove, so the press area
                          // is the button's `after:`, as every `btn` has.
                          class="focusable relative grid h-6 w-4 cursor-pointer place-items-center border-none bg-transparent text-[14px] leading-none text-meta transition-[color,opacity] duration-tint hover:text-ink aria-disabled:(cursor-not-allowed opacity-45) motion-reduce:transition-none after:(content-empty absolute left-1/2 top-1/2 h-11 w-11 -translate-x-1/2 -translate-y-1/2)"
                          onClick={() => toggleMenu(device)}
                        >
                          ⋯
                        </button>
                        <Show when={openMenuDeviceId() === device.id}>
                          <div
                            ref={rovingFocus({ axis: 'vertical' })}
                            id={`device-menu-${device.id}`}
                            role="menu"
                            aria-label={`Actions for ${device.name}`}
                            onKeyDown={onMenuKeyDown}
                            class={[
                              'menu absolute right-0 z-10 animate-[menu-in_140ms_cubic-bezier(0.23,1,0.32,1)] motion-reduce:animate-none',
                              menuAbove()
                                ? 'bottom-6 origin-bottom-right'
                                : 'top-6 origin-top-right',
                            ]}
                          >
                            <button
                              type="button"
                              role="menuitem"
                              class="btn-menuitem"
                              onClick={() => openRename(device)}
                            >
                              Rename <span class="kbd keys-only">r</span>
                            </button>
                            <div class="menu-sep" />
                            {/* A destructive action is not a row. Rows are
                              navigation, and a row that deletes something must
                              not look like a row that opens something, so it
                              leaves the row vocabulary for a formed button
                              below the separator. */}
                            {/* No horizontal inset, and the same 9px of padding
                              the rows above use: a formed button with the
                              menu-item's own padding puts its key cap on the
                              same vertical line as theirs, which is the only
                              thing in a two-item menu the eye has to compare. */}
                            <div class="pt-1">
                              <HoldButton
                                id={`device-remove-${device.id}`}
                                role="menuitem"
                                holdKey="x"
                                class="btn-danger btn-sm w-full justify-between px-[9px]"
                                onConfirm={() => removeDevice(device)}
                              >
                                Hold to remove <span class="kbd keys-only">x</span>
                              </HoldButton>
                            </div>
                          </div>
                        </Show>
                      </div>
                    </div>
                  );
                }}
              </For>
            </div>
          </Match>

          <Match when={props.listStatus === 'initial-loading'}>
            <DeviceListSkeleton />
          </Match>

          {/* The two states with no rows are the two places the display
              register appears on this screen: a headline in the serif, and
              where nothing else on the screen says what comes next, a deck in
              meta in the same element. */}
          <Match when={props.listStatus === 'offline'}>
            <div class="flex min-h-[240px] flex-col items-center justify-center px-8 text-center">
              <p class="display-md max-w-[24ch]">
                <span class="headline-lead">Machines are unavailable.</span>{' '}
                <span class="headline-deck">They return with the connection.</span>
              </p>
            </div>
          </Match>

          <Match when={true}>
            <div class="flex min-h-[200px] flex-col items-center justify-center px-7 pb-9 pt-11 text-center">
              <p class="display-md max-w-[24ch]">
                <span class="headline-lead">Connect your first machine</span>
              </p>
            </div>
          </Match>
        </Switch>
      </div>

      {/* Below the rows, not above them: arriving above, it pushed every row
          down under the pointer. Here it takes its height from the bottom of
          the scroller, and the rows stay where they are. The region is mounted
          with the screen, so the message arriving in it is announced. */}
      <div role="alert" class="shrink-0 px-4">
        <Show when={props.error.length > 0}>
          <div class="alert-bad my-2">{props.error}</div>
        </Show>
      </div>
      <span class="sr-only" role="status">
        {linkAnnouncement()}
      </span>
      {/* The reasons a row's actions button is unavailable, for its
          `aria-describedby`; hidden, and read only through that. */}
      <span id="device-menu-busy" hidden>
        Another change is in progress
      </span>
      <span id="device-menu-connecting" hidden>
        Connecting to this machine
      </span>

      {/* The count comes with the link command, a round trip after the screen;
          its line is there from the start, so it takes no height from the rows. */}
      <div class="shrink-0 px-3 py-2 text-[11px] text-meta" role="status" data-machine-usage>
        <Show
          when={props.machineUsage}
          fallback={
            <span class="block h-[1lh]" aria-hidden="true">
              <Show when={props.linkCommandStatus === 'loading'}>
                <span class="skeleton-late inline-block">
                  <span class="bone-text-sub">{USAGE_BONES}</span>
                </span>
              </Show>
            </span>
          }
        >
          {(usage) => machineUsageText(usage())}
        </Show>
      </div>
      <AddMachineFooter
        planless={props.machineUsage?.limit === 0}
        copyState={copyState()}
        folded={props.devices.length > 0 || props.listStatus === 'initial-loading'}
        linkCommand={props.linkCommand}
        linkCommandStatus={props.linkCommandStatus}
        onApprove={props.onOpenLinkApproval}
        onCopyCommand={() => void copyLinkCommand()}
        onRefresh={refreshLink}
      />
    </section>
  );
};

export default DeviceList;

function deviceKey(device: Device): string {
  return `${device.name}/${device.platform}`;
}

/**
 * The bottom edge of the machine list: what the keys do here, and — folded
 * behind it — how to add a machine.
 *
 * Linking is a once-a-month action that used to occupy a fifth of the screen
 * permanently, so it shares the hint bar's line as a disclosure rather than
 * standing as a panel of its own. It opens itself when there are no machines,
 * because then it is not a secondary action, it is the only one.
 */
/** The link command's length on this origin, its one-use token (52 characters) left blank. */
const LINK_COMMAND_BONES = `curl -fsSL "${globalThis.location.origin}/install" | MERKUR_LINK_TOKEN=${'0'.repeat(52)} sh`;

/** The count's line before the count: the length most accounts' reads at. */
const USAGE_BONES = '2 / 25 machine slots used';

/** The account's machine count against its plan's slots, as the list's foot says it. */
function machineUsageText(usage: MachineUsage): string {
  if (usage.limit === null) return `${usage.used} machines · Unlimited`;
  if (usage.limit === 0) return `${usage.used} machines · No trial or plan`;
  return `${usage.used} / ${usage.limit} machine slots used`;
}

const AddMachineFooter: Component<{
  readonly copyState: 'idle' | 'command' | 'error';
  /** Machines on the list, or a list still on its way: only an account known to have none opens it. */
  readonly folded: boolean;
  readonly linkCommand: string;
  readonly linkCommandStatus: LinkCommandStatus;
  /** The account has no trial or plan left, so it links nothing (`machineUsage.limit` 0). */
  readonly planless: boolean;
  onApprove(): void;
  onCopyCommand(): void;
  onRefresh(): void;
}> = (props) => {
  let detailsEl!: HTMLDetailsElement;
  let panelEl!: HTMLDivElement;
  let reveal: ReturnType<typeof animate> | null = null;
  onCleanup(() => reveal?.stop());
  const [open, setOpen] = createSignal(() => !props.folded);
  let arrivesOpen = untrack(() => !props.folded);

  return (
    <details
      ref={detailsEl}
      class="shrink-0"
      open={!props.folded}
      data-rail-fade
      data-add-machine
      // With machines on the list, only the reader opens this. Without any it
      // opens itself as the screen's only action. If that was known when the
      // screen was drawn it arrives under the screen's own fade, which a
      // second fade would multiply.
      onToggle={() => {
        setOpen(detailsEl.open);
        const withScreen = arrivesOpen;
        arrivesOpen = false;
        if (!detailsEl.open || withScreen) return;
        reveal?.stop();
        reveal = revealDisclosure(panelEl);
      }}
    >
      {/* Named for what it opens, not for the key hints that share its line;
        inset ring, because the frame's `overflow: hidden` shears an outer one
        at the screen's bottom edge. */}
      <summary aria-label="Add a machine" class="focusable-inset cursor-pointer select-none">
        <div class="hintbar">
          {/* The hints teach keys; they are not part of the control. A click
            on one does not toggle the panel, and a screen reader skips them:
            the help sheet (`?`) lists the same keys. */}
          <span class="contents" aria-hidden="true" onClick={(event) => event.preventDefault()}>
            <Show
              when={props.folded}
              fallback={
                <span class="hint keys-only">
                  <span class="kbd">?</span> all
                </span>
              }
            >
              <span class="hint keys-only">
                <span class="kbd">j</span>
                <span class="kbd">k</span> move
              </span>
              <span class="hint keys-only">
                <span class="kbd">↵</span> connect
              </span>
              {/* Moving and connecting are what this screen is for, and `?` is how
                everything else is found. `n` stays bound and stays in the help
                sheet and the palette; making a box is not a thing anyone needs
                reminding of on every visit. */}
              <span class="hint keys-only">
                <span class="kbd">?</span> all
              </span>
            </Show>
          </span>
          {/* The chevron turns to point at what it opened. A disclosure whose
            marker never moves reads as a link to somewhere else, so the panel
            appearing below is a surprise rather than the thing it just did. */}
          {/* With the panel folded, `y` has no button on screen to show its
            outcome, so the label says it in its own cell, sized by the longer
            of the two. A failed copy opens the panel on the selected command
            instead. */}
          <span
            data-add-machine-summary
            class="ml-auto inline-flex items-center gap-[6px] text-[11.5px] font-medium text-body"
          >
            <span class="swap-inline">
              <span data-on={open() || props.copyState !== 'command'}>Add a machine</span>
              <span data-on={!open() && props.copyState === 'command'}>
                <svg
                  aria-hidden="true"
                  viewBox="0 0 16 16"
                  class="tick-draw h-3 w-3"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.9"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                >
                  <path pathLength="1" d="m3 8.5 3 3 7-7" />
                </svg>
                Copied
              </span>
            </span>
            <span
              class="add-machine-chevron text-[14px] leading-none text-faint"
              aria-hidden="true"
            >
              ›
            </span>
          </span>
        </div>
      </summary>

      {/* One sunken block, continuous with the hint bar above it. The spacing
        lives inside the panel, between the buttons and the boxes, rather than
        between the hint bar and the panel — put there it showed the page ground
        through as a black band across the bottom of the screen. */}
      <div ref={panelEl} class="flex flex-col gap-[10px] bg-sunken px-3 pb-[14px] pt-[6px]">
        {/* Six pixels, not eight: measured at 360px — the narrowest phone this
          has to hold — the four controls need 326 of the 334 available, and at
          eight the row wrapped and dropped Refresh onto a line of its own. */}
        <div class="flex flex-wrap items-center gap-[6px]">
          {/* "Approve", not "Approve code": in this panel the three controls read
            as the sequence they are, the dialog it opens says what is being
            approved, and the word buys the 35px that keeps the row on one line
            at 360px. */}
          <button type="button" onClick={props.onApprove} class="btn-ghost btn-sm">
            Approve
          </button>
          {/* Unavailable rather than absent until there is something to copy.
            Mounting them on arrival reflowed the whole row a second after the
            screen appeared, which moved the Refresh button out from under a
            pointer already travelling towards it. Every outcome shares the
            label's cell and none is wider than the label, so the tick arriving
            cannot widen the button and wrap Refresh off a 360px row.
            Unavailable, not disabled: it stays reachable and is described by
            whatever stands in the command's place (preparing, failed, the
            machine limit), and copying refuses an empty command. */}
          <button
            type="button"
            onClick={props.onCopyCommand}
            aria-disabled={ariaBool(props.linkCommand.length === 0)}
            aria-describedby={
              props.linkCommand.length > 0
                ? undefined
                : props.linkCommandStatus === 'limited'
                  ? 'link-command-limited'
                  : props.linkCommandStatus === 'error'
                    ? 'link-command-error'
                    : 'link-command-preparing'
            }
            class="btn-primary btn-sm"
          >
            <span class="swap-inline">
              <span data-on={props.copyState === 'idle'}>Copy command</span>
              <span data-on={props.copyState === 'command'}>
                <svg
                  aria-hidden="true"
                  viewBox="0 0 16 16"
                  class="tick-draw h-3 w-3"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.9"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                >
                  <path pathLength="1" d="m3 8.5 3 3 7-7" />
                </svg>
                Copied
              </span>
              <span data-on={props.copyState === 'error'}>Selected</span>
            </span>
          </button>
          {/* An icon, because four text labels do not fit a phone and this is
            the label worth losing: it is the least-used control here, it has a
            keybind, and re-issuing a link command is idempotent. The
            accessible name stays "Refresh" in every state — a name that
            changes to "Refreshing…" is a moving target for a screen reader and
            for the suite, and `aria-busy` says the same thing without moving
            anything. */}
          {/* Unavailable while the command is on its way, never `disabled`:
            the press that started a refresh must not drop focus to the page.
            `onRefresh` refuses a second one. */}
          <button
            type="button"
            onClick={props.onRefresh}
            aria-disabled={ariaBool(
              props.linkCommandStatus === 'loading' || props.linkCommandStatus === 'refreshing',
            )}
            ref={tooltip(() => 'Refresh the link command')}
            aria-label="Refresh"
            aria-busy={ariaBool(props.linkCommandStatus === 'refreshing')}
            class="btn-icon btn-chrome ml-auto h-[26px] w-[26px] shrink-0"
          >
            <Show
              when={props.linkCommandStatus === 'refreshing'}
              fallback={
                <svg
                  aria-hidden="true"
                  viewBox="0 0 24 24"
                  class="h-[13px] w-[13px]"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.9"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                >
                  <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
                  <path d="M21 3v5h-5" />
                  <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" />
                  <path d="M8 16H3v5" />
                </svg>
              }
            >
              <span class="spinner h-3 w-3" />
            </Show>
          </button>
        </div>

        {/* The box is drawn at its final size before the command exists. It sits
          under a `flex-1` list, so a footer that grows when the command lands —
          a network round trip after the screen appears — takes rows out of the
          list above it and slides them under the reader. A command of the same
          length, set in the same type, holds the box open behind it and is what
          the wait draws as bones, so both wrap to the same lines at every
          width. It stands beside `#link-command`, not in it: that is how the
          suite waits for a real command, and invisible text is text to
          `textContent`. Failure keeps its own box for the same reason — it must
          not be mistaken for a command that arrived — and takes the same
          room. */}
        <Show
          when={props.linkCommandStatus !== 'limited'}
          fallback={
            <p id="link-command-limited" class="text-[12px] leading-[1.5] text-meta" role="status">
              {props.planless
                ? 'Your trial has ended. Choose a plan in Settings to link machines and open sessions.'
                : 'Machine limit reached. Unlink a machine, or add a slot in Settings. Boxes do not count.'}
            </p>
          }
        >
          <div class="grid rounded-sm border border-solid border-line2 bg-panel font-mono text-[12px] leading-[1.5] [&>*]:[grid-area:1/1]">
            <Show
              when={props.linkCommandStatus !== 'error'}
              fallback={
                <div id="link-command-error" class="flex items-center px-3 py-[9px] text-badink">
                  Link command unavailable. Refresh to try again.
                </div>
              }
            >
              <code
                id="link-command"
                class="block cursor-text select-all whitespace-pre-wrap break-all px-3 py-[9px] font-mono text-[12px] leading-[1.5] text-body"
              >
                {props.linkCommand}
              </code>
            </Show>
            <span
              class="pointer-events-none select-none whitespace-pre-wrap break-all px-3 py-[9px]"
              aria-hidden="true"
            >
              <Show
                when={props.linkCommand.length === 0 && props.linkCommandStatus !== 'error'}
                fallback={<span class="invisible">{LINK_COMMAND_BONES}</span>}
              >
                <span class="skeleton-late bone-text-sub">{LINK_COMMAND_BONES}</span>
              </Show>
            </span>
          </div>

          {/* One command installs (or reinstalls) Merkur and links this machine.
          The account's link token rides in the installer's environment, never
          its arguments, so `ps` cannot show it; the machine then prints a link
          and a QR code to open here, and only the password is asked for. */}
          <p class="text-[11px] leading-[1.55] text-meta">
            Run it on the machine, then open the link it prints.
          </p>
        </Show>

        <Show
          when={
            props.linkCommand.length === 0 &&
            props.linkCommandStatus !== 'error' &&
            props.linkCommandStatus !== 'limited'
          }
        >
          <span id="link-command-preparing" class="sr-only" role="status">
            Preparing link command
          </span>
        </Show>
      </div>
    </details>
  );
};

/**
 * The list before it has any rows.
 *
 * Every box here is the box a real row will put in the same place: the same
 * grid, the same 14px status column, the same gaps, and two bars over line
 * boxes (`1lh`) of the type the name and the caption are set in. A skeleton
 * that only approximates a row is a shift with a loading animation on it, so
 * the first snapshot moved everything below it. Measuring the bars from the
 * type rather than from constants is what keeps them equal after someone
 * changes the type.
 *
 * The bars wait 400 ms, as every skeleton's do, so a list that answers at once
 * never flashes them, and then hold still. A pulse is an idle loop running
 * while nothing is happening, and it reads as progress the network is not
 * making.
 */
const DeviceListSkeleton: Component = () => (
  <div
    role="status"
    aria-label="Loading machines"
    class="skeleton-late flex flex-col px-[5px] py-[3px]"
  >
    <For each={[0, 1, 2]}>
      {(index) => (
        <div
          class="device-row pr-3"
          style={{ opacity: String(1 - index * 0.18) }}
          aria-hidden="true"
        >
          <span class="grid min-w-0 flex-1 grid-cols-[14px_minmax(0,1fr)_auto] items-center gap-x-3 px-3 py-[9px]">
            <span class="h-[9px] w-[9px] justify-self-center rounded-full bg-white/10" />
            <span class="flex min-w-0 flex-col gap-[2px]">
              {/* ui-allow truncate: a bone in the row's own type, with no text to cut off. */}
              <span class="row-name relative h-[1lh]">
                <span class="absolute inset-y-[3px] left-0 w-[42%] rounded bg-white/9" />
              </span>
              {/* ui-allow truncate: as above. */}
              <span class="row-meta relative h-[1lh]">
                <span class="absolute inset-y-[2px] left-0 w-[64%] rounded bg-white/5" />
              </span>
            </span>
            <span class="h-[9px] w-8 rounded bg-white/5" />
          </span>
          {/* The actions button's footprint, so the bars end where a real row's
              text does rather than running under it. */}
          <span class="h-6 w-4 shrink-0" />
        </div>
      )}
    </For>
  </div>
);
