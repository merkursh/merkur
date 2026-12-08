import { type Device, hasExactKeys, readNonEmptyStringField } from '@merkur/shared';
import { createSignal, onSettled } from 'solid-js';
import {
  isConnectionsNotification,
  notificationMachineId,
  notificationTarget,
} from '../notification-route';

interface NotificationMessageQueue extends EventTarget {
  readonly controller: MessageEventSource | null;
  startMessages(): void;
}

interface NotificationDestinationOptions {
  /** Null until this account's machine snapshot is confirmed. */
  readonly devices: () => readonly Device[] | null;
  readonly requested: (deviceId: string) => void;
  readonly open: (device: Device) => void;
  readonly unavailable: (device: Device | null) => void;
  /** Opens Settings, Boxes, at its subscriptions: a connection's renewal came due or it expired. */
  readonly openConnections: () => void;
  readonly location: Pick<Location, 'origin' | 'pathname' | 'search' | 'hash'>;
  readonly history: Pick<History, 'replaceState' | 'state'>;
  readonly events: EventTarget;
  readonly messages: NotificationMessageQueue | null;
}

/** A notification owns one destination across boot, authentication and list recovery. */
export function createNotificationDestination(options: NotificationDestinationOptions) {
  const [error, setError] = createSignal('');
  let pendingId: string | null = null;
  /** Connections was asked for and the signed-in shell has not shown it yet. */
  let pendingConnections = false;

  function takeAddress(): void {
    const { pathname, search, hash } = options.location;
    if (pathname !== '/' && pathname !== '/index.html') return;
    if (isConnectionsNotification(hash)) {
      options.history.replaceState(options.history.state, '', `${pathname}${search}`);
      requestConnections();
      return;
    }
    if (!hash.startsWith('#machine=')) return;
    const id = notificationMachineId(hash);
    options.history.replaceState(options.history.state, '', `${pathname}${search}`);
    if (id === null) return;
    requestMachine(id);
  }

  function requestMachine(id: string): void {
    pendingId = id;
    pendingConnections = false;
    setError('');
    options.requested(id);
    refresh();
  }

  function requestConnections(): void {
    pendingConnections = true;
    pendingId = null;
    setError('');
    refresh();
  }

  function receiveMessage(event: Event): void {
    if (
      !(event instanceof MessageEvent) ||
      event.source === null ||
      event.source !== options.messages?.controller ||
      event.origin !== options.location.origin
    )
      return;
    const message: unknown = event.data;
    if (!hasExactKeys(message, ['kind', 'url']) || message.kind !== 'notification_destination')
      return;
    const url = readNonEmptyStringField(message, 'url');
    if (url === null) return;
    const target = notificationTarget(url, options.location.origin);
    if (target === null) return;
    if (isConnectionsNotification(target.hash)) {
      requestConnections();
      return;
    }
    const id = notificationMachineId(target.hash);
    if (id !== null) requestMachine(id);
  }

  // Taking the address requests a machine, which writes state, and the body
  // that creates this is an owned scope where Solid refuses writes: the address
  // is taken, and the listeners installed, once the owner has settled.
  onSettled(() => {
    takeAddress();
    const { events, messages } = options;
    events.addEventListener('hashchange', takeAddress);
    // The platform retains boot-time messages until this listener is installed.
    messages?.addEventListener('message', receiveMessage);
    messages?.startMessages();
    return () => {
      events.removeEventListener('hashchange', takeAddress);
      messages?.removeEventListener('message', receiveMessage);
    };
  });

  function refresh(): void {
    const devices = options.devices();
    // Both wait for the signed-in shell, which the device snapshot stands for.
    if (devices === null) return;
    if (pendingConnections) {
      pendingConnections = false;
      options.openConnections();
      return;
    }
    if (pendingId === null) return;
    const id = pendingId;
    pendingId = null;
    const device = devices.find((entry) => entry.id === id);
    if (device === undefined || device.status === 'offline') {
      setError(
        device === undefined
          ? 'The notified machine is no longer linked to this account.'
          : `${device.name} is offline.`,
      );
      options.unavailable(device ?? null);
      return;
    }
    options.open(device);
  }

  return {
    error,
    hasPending: () => pendingId !== null || pendingConnections,
    refresh,
    cancel() {
      pendingId = null;
      pendingConnections = false;
      setError('');
    },
  };
}
