import { createLogger } from '@merkur/logger';
import type { Device, MachineUsage } from '@merkur/shared';
import { Effect } from 'effect';
import {
  type Accessor,
  action,
  createMemo,
  createOptimistic,
  createSignal,
  onCleanup,
  until,
  useContext,
} from 'solid-js';

import { createLinkTokenEffect, deleteDevice, fetchServerRelease, renameDevice } from '../api';
import type { DeviceListStatus } from '../hooks/device-events-atoms';
import {
  accountTelemetryAtom,
  applyLocalDeviceChange,
  billingChangedAtom,
  browserPresenceAtom,
  browserSessionsChangedAtom,
  type DeviceEventsStreamFailure,
  deviceCursorAtom,
  deviceEventsAttemptsAtom,
  deviceEventsErrorAtom,
  deviceEventsRejectedTokenAtom,
  deviceEventsRotatedTokenAtom,
  deviceEventsStreamFailureAtom,
  deviceListStatusAtom,
  devicesAtom,
  deviceUserIdAtom,
  hasDeviceSnapshotAtom,
  publishDeviceEventsError,
  secretsChangedAtom,
  startDeviceEvents,
  stopDeviceEvents,
} from '../hooks/device-events-atoms';
import { deviceEventsAtom } from '../hooks/device-events-recovery';
import { RegistryContext, useAtomMount, useAtomValue } from '../lib/atom-solid';
import { clearCachedDeviceList } from '../lib/device-list-cache';
import { createLinkCommandRefresh } from './link-command-refresh';

const logger = createLogger('web');
const LINK_TOKEN_REFRESH_MARGIN_MS = 5_000;

interface StartDeviceListOptions {
  readonly refreshLink?: boolean;
}

export type { DeviceListStatus };
export type LinkCommandStatus = 'loading' | 'ready' | 'refreshing' | 'limited' | 'error';
export interface DeviceOperation {
  readonly deviceId: string;
  readonly kind: 'rename' | 'remove';
}

interface DeviceListControllerOptions {
  setAccessToken(next: string): void;
  onSessionRejected(): void;
  /** Another browser of this account signed in or was revoked. */
  onBrowserSessionsChanged(): void;
  /** The account's secret profiles or a box's delivery changed. */
  onSecretsChanged(): void;
  /** The account's plan may have changed: Paddle said so, or the stream came back. */
  onBillingChanged(): void;
  onAccountTelemetryChanged(enabled: boolean | null | undefined): void;
  /**
   * A device-events attempt ended owing the screen a frame.
   *
   * Reporting needs the account's telemetry consent and an access token, so the
   * loop publishes the fact and the app controller — which holds both — decides
   * whether it leaves this browser.
   */
  reportStreamFailure(kind: DeviceEventsStreamFailure['kind']): void;
}

export interface DeviceListController {
  readonly browserPresence: Accessor<readonly string[] | null>;
  readonly devices: Accessor<Device[]>;
  readonly deviceError: Accessor<string>;
  readonly deviceListStatus: Accessor<DeviceListStatus>;
  /** Stream attempts this page has begun; zero means the loop never ran. */
  readonly deviceListAttempts: Accessor<number>;
  readonly deviceOperation: Accessor<DeviceOperation | null>;
  readonly linkCommand: Accessor<string>;
  readonly machineUsage: Accessor<MachineUsage | null>;
  readonly linkCommandStatus: Accessor<LinkCommandStatus>;
  readonly serverRelease: Accessor<string | null>;
  start(token: string, userId: string, opts?: StartDeviceListOptions): Promise<void>;
  stop(): void;
  pauseLinkRefresh(): void;
  /** Drop the in-memory list and the persisted last-known cache (logout). */
  clearDevices(): void;
  refreshLink(token: string): Promise<void>;
  /** Whether the machine was removed; a failure is already on the list. */
  removeDevice(token: string, deviceId: string): Promise<boolean>;
  /** Whether the machine was renamed; a failure is already on the list. */
  renameDevice(token: string, deviceId: string, name: string): Promise<boolean>;
}

export function createDeviceListController(
  options: DeviceListControllerOptions,
): DeviceListController {
  // The device list, its status, its error, and the boot barrier all live in
  // the atom registry, written by the recovery loop and read here. Solid keeps
  // only the state the loop has no opinion about.
  const registry = useContext(RegistryContext);
  const listedDevices = useAtomValue(() => devicesAtom);
  /**
   * The list as shown: what the registry holds, with a rename or removal this
   * browser has sent shown at once. The guess is held until the registry
   * itself says the same, and rolled back in place if the server refuses.
   */
  const [devices, setDevices] = createOptimistic<Device[]>(() => listedDevices());
  const browserPresence = useAtomValue(() => browserPresenceAtom);
  const deviceError = useAtomValue(() => deviceEventsErrorAtom);
  const deviceListStatus = useAtomValue(() => deviceListStatusAtom);
  const deviceListAttempts = useAtomValue(() => deviceEventsAttemptsAtom);
  // Mount rather than read: the loop is an atom whose value nothing renders.
  useAtomMount(() => deviceEventsAtom);
  // Registered before the subscriptions below, so it runs once they are closed: ending the
  // stream sets the atoms they watch, and Solid refuses a write to state while its owner goes.
  onCleanup(endStream);

  // A rotated credential belongs to the whole app, not just the device list.
  onCleanup(
    registry.subscribe(deviceEventsRotatedTokenAtom, (next) => {
      if (next === null) return;
      options.setAccessToken(next);
      if (linkAccessToken !== null) void renewLink(next);
    }),
  );
  onCleanup(
    registry.subscribe(deviceEventsStreamFailureAtom, (failure) => {
      if (failure !== null) options.reportStreamFailure(failure.kind);
    }),
  );

  onCleanup(
    registry.subscribe(deviceEventsRejectedTokenAtom, (token) => {
      if (token !== null) options.onSessionRejected();
    }),
  );
  onCleanup(
    registry.subscribe(browserSessionsChangedAtom, () => options.onBrowserSessionsChanged()),
  );
  onCleanup(registry.subscribe(secretsChangedAtom, () => options.onSecretsChanged()));
  onCleanup(
    registry.subscribe(billingChangedAtom, () => {
      options.onBillingChanged();
      // The plan sets how many machines the list may link, and whether it has a command at all.
      if (linkAccessToken !== null) void renewLink(linkAccessToken);
    }),
  );

  onCleanup(
    registry.subscribe(accountTelemetryAtom, (next) => options.onAccountTelemetryChanged(next)),
  );

  /** The rename or removal in flight; one at a time, and it clears itself as it settles. */
  const [deviceOperation, setDeviceOperation] = createOptimistic<DeviceOperation | null>(null);
  const [linkCommand, setLinkCommand] = createSignal('');
  const [machineUsage, setMachineUsage] = createSignal<MachineUsage | null>(null);
  let currentMachineUsage: MachineUsage | null = null;
  let linkAccessToken: string | null = null;
  let machineIds = '';
  const [linkCommandStatus, setLinkCommandStatus] = createSignal<LinkCommandStatus>('loading');
  const signedInUser = useAtomValue(() => deviceUserIdAtom);
  /**
   * The release the server runs, for the update badge: asked once per signed-in
   * account, best-effort, and null until it answers or when it cannot.
   */
  const serverRelease = createMemo<string | null>(
    () => {
      if (signedInUser() === null) return null;
      return fetchServerRelease().catch((error: unknown) => {
        logger.warn('server_release_fetch_failed', { error: String(error) });
        return null;
      });
    },
    { loadingValue: null },
  );
  let startGeneration = 0;
  // Solid 2 defers a setter's visibility to the next flush, so a signal read is
  // not a safe guard for control flow that writes and re-reads within a tick.
  // These plain mirrors carry the synchronous truth; the signals stay the
  // render-facing state.
  let currentLinkCommand = '';

  function publishLinkCommand(command: string): void {
    currentLinkCommand = command;
    setLinkCommand(command);
  }

  const linkRefresh = createLinkCommandRefresh({
    refreshMarginMs: LINK_TOKEN_REFRESH_MARGIN_MS,
    createToken: (accessToken) => Effect.runPromise(createLinkTokenEffect(accessToken)),
    onToken: (token) => {
      currentMachineUsage = token.machineUsage;
      setMachineUsage(token.machineUsage);
    },
    onCommand: (command) => {
      publishLinkCommand(command);
      setLinkCommandStatus(atMachineLimit() ? 'limited' : command.length > 0 ? 'ready' : 'loading');
    },
    onAutoRefreshError: (error) => {
      logger.warn('link_command_auto_refresh_failed', { error: String(error) });
      setLinkCommandStatus('error');
      reportLinkCommandFailure();
    },
  });

  function atMachineLimit(): boolean {
    return (
      currentMachineUsage !== null &&
      currentMachineUsage.limit !== null &&
      currentMachineUsage.used >= currentMachineUsage.limit
    );
  }

  // Presence/rename updates cost no requests; additions and removals invalidate
  // account capacity in every open browser, including a local unlink.
  onCleanup(
    registry.subscribe(devicesAtom, (next) => {
      const ids = JSON.stringify(next.map((device) => device.id).sort());
      if (ids === machineIds) return;
      machineIds = ids;
      if (linkAccessToken === null) return;
      linkRefresh.stop();
      publishLinkCommand('');
      void renewLink(linkAccessToken);
    }),
  );

  // A link-command failure is not a device-stream failure: it publishes the
  // message without taking the list offline.
  function reportLinkCommandFailure(): void {
    registry.set(
      deviceEventsErrorAtom,
      'Unable to refresh the link command. Check your connection, then try again.',
    );
  }

  async function start(
    token: string,
    userId: string,
    opts: StartDeviceListOptions = {},
  ): Promise<void> {
    startGeneration = nextGeneration(startGeneration);
    const generation = startGeneration;
    try {
      // Keep the current (hydrated or previous) list on screen; the live
      // snapshot replaces it in place instead of flashing an empty list.
      pauseLinkRefresh();
      publishLinkCommand('');
      setLinkCommandStatus('loading');
      const ready = startDeviceEvents(registry, token, userId);
      if (opts.refreshLink !== false) {
        linkAccessToken = token;
        // Fire-and-forget: the link command must not gate the device-list paint.
        void linkRefresh.refresh(token).catch((error: unknown) => {
          logger.warn('link_command_refresh_failed', { error: String(error) });
          setLinkCommandStatus('error');
          reportLinkCommandFailure();
        });
      }
      await ready;
      if (generation !== startGeneration) return;
      // Nothing to retract here any more: a published error holds the list
      // offline until something clears it, and the only thing entitled to is
      // the stream itself — which does, on the `open` that proves the endpoint
      // accepts this credential.
      logger.info('device_events_started');
    } catch (error) {
      // An account ending or a replacement start retires this initial wait.
      // Its rejection must not publish an error into a later lifetime.
      if (generation !== startGeneration) return;
      logger.warn('device_events_start_failed', { error: String(error) });
      publishDeviceEventsError(
        registry,
        'Unable to start live machine updates. Check your connection, then try again.',
      );
      throw error;
    }
  }

  function endStream(): void {
    startGeneration = nextGeneration(startGeneration);
    linkAccessToken = null;
    linkRefresh.stop();
    stopDeviceEvents(registry);
  }

  function stop(): void {
    endStream();
    pauseLinkRefresh();
    // A save can be pending before the stream states consent, so stopping must
    // notify the owner even when the atom was already unknown.
    options.onAccountTelemetryChanged(undefined);
  }

  function pauseLinkRefresh(): void {
    linkAccessToken = null;
    linkRefresh.stop();
    publishLinkCommand('');
    setLinkCommandStatus('loading');
  }

  function clearDevices(): void {
    pauseLinkRefresh();
    currentMachineUsage = null;
    setMachineUsage(null);
    registry.set(browserPresenceAtom, null);
    registry.set(hasDeviceSnapshotAtom, false);
    registry.set(devicesAtom, []);
    // A retained cursor would let the next account's first open answer
    // `resume` onto an empty list.
    registry.set(deviceCursorAtom, null);
    registry.set(deviceUserIdAtom, null);
    // The account this belonged to is gone, and so is anything it was told.
    publishDeviceEventsError(registry, '');
    clearCachedDeviceList();
  }

  /** Asks for the link command and machine count again. A failure is shown, and answered with its error. */
  async function renewLink(token: string): Promise<{ readonly error: unknown } | null> {
    linkAccessToken = token;
    setLinkCommandStatus(currentLinkCommand.length > 0 ? 'refreshing' : 'loading');
    try {
      const applied = await linkRefresh.refresh(token);
      if (applied) {
        setLinkCommandStatus(
          atMachineLimit() ? 'limited' : currentLinkCommand.length > 0 ? 'ready' : 'error',
        );
        registry.set(deviceEventsErrorAtom, '');
      }
      return null;
    } catch (error) {
      logger.warn('link_command_refresh_failed', { error: String(error) });
      setLinkCommandStatus('error');
      reportLinkCommandFailure();
      return { error };
    }
  }

  async function refreshLink(token: string): Promise<void> {
    const failure = await renewLink(token);
    if (failure !== null) throw failure.error;
  }

  /** The request's own outcome: the list says the failure, and the row is back to retry. */
  async function sent(
    request: Promise<void>,
    failure: 'device_delete_failed' | 'device_rename_failed',
    deviceId: string,
  ): Promise<boolean> {
    try {
      await request;
      return true;
    } catch (error) {
      logger.warn(failure, { error: String(error), deviceId });
      return false;
    }
  }

  const removal = action(function* (token: string, deviceId: string) {
    setDeviceOperation({ deviceId, kind: 'remove' });
    setDevices((shown) => shown.filter((device) => device.id !== deviceId));
    const removed: boolean = yield sent(
      deleteDevice(token, deviceId),
      'device_delete_failed',
      deviceId,
    );
    if (!removed) {
      registry.set(
        deviceEventsErrorAtom,
        'Unable to remove that machine. Check your connection, then try again.',
      );
      return false;
    }
    // Rebased on the registry, which device events may have moved meanwhile.
    applyLocalDeviceChange(
      registry,
      registry.get(devicesAtom).filter((device) => device.id !== deviceId),
    );
    registry.set(deviceEventsErrorAtom, '');
    // Held until the registry's list reaches the screen, so the guess is never
    // dropped for a frame before the truth replaces it.
    yield until(() => !listedDevices().some((device) => device.id === deviceId));
    return true;
  });

  const rename = action(function* (token: string, deviceId: string, name: string) {
    setDeviceOperation({ deviceId, kind: 'rename' });
    setDevices((shown) =>
      shown.map((device) => (device.id === deviceId ? { ...device, name } : device)),
    );
    const renamed: boolean = yield sent(
      renameDevice(token, deviceId, name),
      'device_rename_failed',
      deviceId,
    );
    if (!renamed) {
      registry.set(
        deviceEventsErrorAtom,
        'Unable to rename that machine. Check your connection, then try again.',
      );
      return false;
    }
    applyLocalDeviceChange(
      registry,
      registry
        .get(devicesAtom)
        .map((device) => (device.id === deviceId ? { ...device, name } : device)),
    );
    registry.set(deviceEventsErrorAtom, '');
    yield until(() =>
      listedDevices().some((device) => device.id === deviceId && device.name === name),
    );
    return true;
  });

  function removeDevice(token: string, deviceId: string): Promise<boolean> {
    if (deviceOperation() !== null) return Promise.resolve(false);
    return removal(token, deviceId);
  }

  function renameLinkedDevice(token: string, deviceId: string, name: string): Promise<boolean> {
    if (deviceOperation() !== null) return Promise.resolve(false);
    return rename(token, deviceId, name);
  }

  return {
    browserPresence,
    devices,
    deviceError,
    deviceListStatus,
    deviceListAttempts,
    deviceOperation,
    linkCommand,
    machineUsage,
    linkCommandStatus,
    serverRelease,
    start,
    stop,
    pauseLinkRefresh,
    clearDevices,
    refreshLink,
    removeDevice,
    renameDevice: renameLinkedDevice,
  };
}

function nextGeneration(current: number): number {
  return current >= Number.MAX_SAFE_INTEGER ? 1 : current + 1;
}
