import { createLogger } from '@merkur/logger';
import { type Accessor, action, createOptimistic, refresh } from 'solid-js';
import {
  deleteSnapshot,
  listSnapshots,
  renameSnapshot,
  type SaveSnapshotOutcome,
  type SnapshotListResponse,
  saveSnapshot,
} from '../api';
import type { ActiveBrowserAccount } from '../auth/account-workflow';
import { readForAccount, rememberAnswer, screenLifetime, startingFrom } from '../lib/skeleton-hold';

const logger = createLogger('box-snapshots');

const lastList = rememberAnswer<SnapshotListResponse>();

const SIGNED_OUT: SnapshotListResponse = {
  snapshots: [],
  allowance: { count: 0, bytes: 0, usedCount: 0, usedBytes: 0 },
  boxes: [],
};

/** What the account's snapshots are read and changed through. */
export interface BoxSnapshotsSource {
  account(): ActiveBrowserAccount | null;
  /** Run one request with the account's live access token, refreshing it once on a 401. */
  authorize<T>(signal: AbortSignal, request: (accessToken: string) => Promise<T>): Promise<T>;
  /** Hears that the account's snapshots changed elsewhere in this tab; returns the unsubscribe. */
  onChanged(listener: () => void): () => void;
  /** Tells every other reader in this tab that the snapshots changed. */
  changed(): void;
}

export interface BoxSnapshots {
  /** The list, as an async read: under `<Loading>` until it first lands, `<Errored>` if it fails. */
  readonly list: Accessor<SnapshotListResponse>;
  /** Ask again, keeping what is on screen until the answer lands. */
  refresh(): void;
  /** Saves a box as a snapshot; `null` when the request itself failed. */
  save(deviceId: string, name: string): Promise<SaveSnapshotOutcome | null>;
  /** Resolves whether the snapshot was renamed; the old name returns in place if not. */
  rename(snapshotId: string, name: string): Promise<boolean>;
  /** Resolves whether the snapshot was deleted; the row returns in place if not. */
  remove(snapshotId: string): Promise<boolean>;
}

function withoutSnapshot(list: SnapshotListResponse, snapshotId: string): SnapshotListResponse {
  const leaving = list.snapshots.find((snapshot) => snapshot.id === snapshotId);
  if (leaving === undefined) return list;
  return {
    ...list,
    snapshots: list.snapshots.filter((snapshot) => snapshot.id !== snapshotId),
    allowance: {
      ...list.allowance,
      usedCount: list.allowance.usedCount - 1,
      usedBytes: list.allowance.usedBytes - leaving.bytes,
    },
  };
}

/**
 * The account's snapshots, for the screen that shows them: created by it, read
 * while it is mounted, released with it. A delete or rename shows at once and
 * rolls back in place if the server refuses it; a save waits for the box host,
 * because only it knows the snapshot's size.
 */
export function createBoxSnapshots(source: () => BoxSnapshotsSource): BoxSnapshots {
  const [list, setList] = createOptimistic<SnapshotListResponse>(
    (previous) => {
      const { account, authorize } = source();
      return readForAccount(
        previous,
        account(),
        SIGNED_OUT,
        (_current, signal) => authorize(signal, (token) => listSnapshots(token, signal)),
        lastList,
      );
    },
    startingFrom(lastList, () => source().account()),
  );

  /** Ends every change in flight when the screen that asked for it goes. */
  const lifetime = {
    signal: screenLifetime(
      (listener) => source().onChanged(listener),
      () => refresh(list),
    ),
  };

  const settle = (done: Promise<void>): Promise<boolean> =>
    done.then(
      () => {
        source().changed();
        return true;
      },
      () => false,
    );

  const remove = action(function* (snapshotId: string) {
    lastList.forget();
    setList((current) => withoutSnapshot(current, snapshotId));
    const removed: boolean = yield settle(
      source().authorize(lifetime.signal, (token) =>
        deleteSnapshot(token, snapshotId, lifetime.signal),
      ),
    );
    refresh(list);
    return removed;
  });

  const rename = action(function* (snapshotId: string, name: string) {
    lastList.forget();
    setList((current) => ({
      ...current,
      snapshots: current.snapshots.map((snapshot) =>
        snapshot.id === snapshotId ? { ...snapshot, name } : snapshot,
      ),
    }));
    const renamed: boolean = yield settle(
      source().authorize(lifetime.signal, (token) =>
        renameSnapshot(token, snapshotId, name, lifetime.signal),
      ),
    );
    refresh(list);
    return renamed;
  });

  return {
    list,
    refresh: () => refresh(list),
    async save(deviceId, name) {
      try {
        const outcome = await source().authorize(lifetime.signal, (token) =>
          saveSnapshot(token, deviceId, name, lifetime.signal),
        );
        if (outcome.kind === 'saved') source().changed();
        refresh(list);
        return outcome;
      } catch (error) {
        logger.warn('snapshot_save_failed', { error: String(error) });
        return null;
      }
    },
    rename,
    remove,
  };
}
