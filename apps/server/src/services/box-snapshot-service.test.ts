import { beforeEach, describe, expect, test } from 'bun:test';
import type { Logger } from '@merkur/logger';
import { SNAPSHOT_BYTES_PER_POOL, SNAPSHOTS_PER_POOL } from '@merkur/shared/api-schema';
import { Effect, Layer, Result } from 'effect';
import type { Kysely } from 'kysely';

import { DatabaseService } from '../db/client';
import { createMigratedKyselyDatabase } from '../db/migrate';
import type { DatabaseSchema } from '../db/types';
import { insertTestSubscription } from './billing-test-fixture';
import {
  BoxHostError,
  type BoxHostService,
  BoxHostServiceTag,
  type HostSnapshot,
} from './box-host-service';
import { insertTestBoxHosts, NO_CONNECTOR_JOBS, NO_STORE_CALLS } from './box-host-test-fixture';
import {
  createBoxSnapshotService,
  maintainSnapshotsEffect,
  SnapshotTooLargeError,
} from './box-snapshot-service';
import type { DeviceService } from './device-service';
import { accountPools } from './entitlement';
import { createFakeDeviceService } from './session-test-fixture';

let db: Kysely<DatabaseSchema>;

beforeEach(async () => {
  db = await createMigratedKyselyDatabase<DatabaseSchema>(':memory:');
  await insertTestBoxHosts(db);
  for (const id of ['alice', 'bob']) {
    await db
      .insertInto('users')
      .values({
        id,
        username: id,
        opaque_registration_record: 'record',
        root_public_key: 'root-public-key',
        root_key_commitment: 'root-key-commitment',
        root_epoch: 1,
        root_envelope_nonce: 'nonce',
        root_envelope_ciphertext: 'ciphertext',
        created_at: 0,
      })
      .execute();
  }
  await insertTestSubscription(db, 'alice');
});

interface FakeHost {
  readonly service: BoxHostService;
  /** What the host keeps, by snapshot id. */
  readonly kept: Map<string, HostSnapshot>;
  readonly saves: Array<{ hostId: string; boxId: string; allowedBytes: number }>;
  /** The stream length the next save measures. */
  nextBytes: number;
  /** Snapshots whose deletion the host refuses. */
  readonly refuse: Set<string>;
  /** Bases deleted from the host's store, by GUID. */
  readonly removedBases: string[];
  /** Snapshots brought back from the store. */
  readonly restored: string[];
}

function fakeHost(): FakeHost {
  const removedBases: string[] = [];
  const restored: string[] = [];
  const kept = new Map<string, HostSnapshot>();
  const saves: Array<{ hostId: string; boxId: string; allowedBytes: number }> = [];
  const refuse = new Set<string>();
  const host = { nextBytes: 1_000_000_000 };
  const unexpected = () => Effect.die(new Error('unexpected box host call'));
  const service: BoxHostService = {
    openHostIds: () => Effect.succeed(['host-a']),
    freeThreads: () => Effect.succeed(16),
    createLinked: unexpected,
    start: unexpected,
    stop: unexpected,
    remove: unexpected,
    saveSnapshot: (hostId, boxId, snapshotId, allowedBytes) => {
      saves.push({ hostId, boxId, allowedBytes });
      if (host.nextBytes > allowedBytes) {
        return Effect.fail(
          new BoxHostError({
            operation: 'saveSnapshot',
            message: 'snapshot_too_large',
            status: 409,
            tooLarge: { bytes: host.nextBytes, allowedBytes },
          }),
        );
      }
      const snapshot: HostSnapshot = {
        id: snapshotId,
        size: 'standard',
        bytes: host.nextBytes,
        base: null,
      };
      kept.set(snapshotId, snapshot);
      return Effect.succeed(snapshot);
    },
    snapshots: () => Effect.succeed([...kept.values()]),
    removeSnapshot: (_hostId, snapshotId) =>
      refuse.has(snapshotId)
        ? Effect.fail(new BoxHostError({ operation: 'removeSnapshot', message: 'down' }))
        : Effect.sync(() => {
            kept.delete(snapshotId);
          }),
    ...NO_CONNECTOR_JOBS,
    ...NO_STORE_CALLS,
    removeBase: (_hostId, base) =>
      Effect.sync(() => {
        removedBases.push(base);
      }),
    restoreSnapshot: (_hostId, snapshotId) =>
      Effect.sync(() => {
        restored.push(snapshotId);
        return { id: snapshotId, size: 'standard' as const, bytes: 1, base: '1111' };
      }),
  };
  return {
    service,
    kept,
    saves,
    refuse,
    removedBases,
    restored,
    get nextBytes() {
      return host.nextBytes;
    },
    set nextBytes(value: number) {
      host.nextBytes = value;
    },
  };
}

/** Alice's device `box-device` is the box `quiet-harbor`; every other device is a plain machine. */
const devices: DeviceService = {
  ...createFakeDeviceService(null),
  resolveBox: (_userId, deviceId) =>
    Effect.succeed({
      boxId: deviceId === 'box-device' ? 'quiet-harbor' : null,
      ambiguousBoxId: null,
    }),
};

function service(host: FakeHost) {
  return createBoxSnapshotService(db, {
    boxHost: host.service,
    devices,
    pools: (userId) => accountPools(db, userId),
    // The box `quiet-harbor` lives on `host-a`.
    hostOf: (boxId) => Effect.succeed(boxId === 'quiet-harbor' ? 'host-a' : null),
  });
}

describe('box snapshots', () => {
  test('a save is offered exactly the room the account has left, and recorded', async () => {
    const host = fakeHost();
    const snapshots = service(host);

    const saved = await Effect.runPromise(snapshots.save('alice', 'box-device', 'before upgrade'));

    expect(saved).toMatchObject({
      name: 'before upgrade',
      size: 'standard',
      bytes: 1_000_000_000,
      sourceBox: 'quiet-harbor',
      stored: false,
    });
    expect(saved.id).toMatch(/^[a-z2-7]{32}$/);
    // On the box's own host, which the snapshot then records.
    expect(host.saves).toEqual([
      { hostId: 'host-a', boxId: 'quiet-harbor', allowedBytes: SNAPSHOT_BYTES_PER_POOL },
    ]);
    expect(await Effect.runPromise(snapshots.placeOf('alice', saved.id))).toEqual({
      size: 'standard',
      hostId: 'host-a',
    });

    await Effect.runPromise(snapshots.save('alice', 'box-device', 'second'));
    expect(host.saves[1]?.allowedBytes).toBe(SNAPSHOT_BYTES_PER_POOL - 1_000_000_000);

    const listed = await Effect.runPromise(snapshots.list('alice'));
    expect(listed.allowance).toEqual({
      count: SNAPSHOTS_PER_POOL,
      bytes: SNAPSHOT_BYTES_PER_POOL,
      usedCount: 2,
      usedBytes: 2_000_000_000,
    });
  });

  test('too large carries both figures, and nothing is recorded', async () => {
    const host = fakeHost();
    host.nextBytes = SNAPSHOT_BYTES_PER_POOL + 1;
    const snapshots = service(host);

    const result = await Effect.runPromise(
      Effect.result(snapshots.save('alice', 'box-device', 'huge')),
    );

    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure).toBeInstanceOf(SnapshotTooLargeError);
      expect(result.failure).toMatchObject({
        bytes: SNAPSHOT_BYTES_PER_POOL + 1,
        allowedBytes: SNAPSHOT_BYTES_PER_POOL,
      });
    }
    expect((await Effect.runPromise(snapshots.list('alice'))).snapshots).toEqual([]);
  });

  test('the count is refused before the box host is asked', async () => {
    const host = fakeHost();
    host.nextBytes = 1;
    const snapshots = service(host);
    for (let index = 0; index < SNAPSHOTS_PER_POOL; index += 1) {
      await Effect.runPromise(snapshots.save('alice', 'box-device', `s${index}`));
    }

    const result = await Effect.runPromise(
      Effect.result(snapshots.save('alice', 'box-device', 'one more')),
    );

    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) expect(result.failure._tag).toBe('SnapshotCountError');
    expect(host.saves).toHaveLength(SNAPSHOTS_PER_POOL);
  });

  test('names are unique per account, on save and on rename', async () => {
    const snapshots = service(fakeHost());
    const first = await Effect.runPromise(snapshots.save('alice', 'box-device', 'clean'));
    await Effect.runPromise(snapshots.save('alice', 'box-device', 'dirty'));

    const again = await Effect.runPromise(
      Effect.result(snapshots.save('alice', 'box-device', 'clean')),
    );
    expect(Result.isFailure(again) && again.failure._tag).toBe('SnapshotNameTakenError');

    const renamed = await Effect.runPromise(
      Effect.result(snapshots.rename('alice', first.id, 'dirty')),
    );
    expect(Result.isFailure(renamed) && renamed.failure._tag).toBe('SnapshotNameTakenError');
  });

  test('an account without boxes, or a device that is not a box, saves nothing', async () => {
    const host = fakeHost();
    const snapshots = service(host);

    const bob = await Effect.runPromise(Effect.result(snapshots.save('bob', 'box-device', 'x')));
    expect(Result.isFailure(bob) && bob.failure._tag).toBe('SnapshotCountError');

    const laptop = await Effect.runPromise(Effect.result(snapshots.save('alice', 'laptop', 'x')));
    expect(Result.isFailure(laptop) && laptop.failure._tag).toBe('SnapshotSourceError');
    expect(host.saves).toEqual([]);
  });

  test('another account cannot read, rename or delete a snapshot', async () => {
    const snapshots = service(fakeHost());
    const saved = await Effect.runPromise(snapshots.save('alice', 'box-device', 'mine'));

    for (const attempt of [
      snapshots.placeOf('bob', saved.id),
      snapshots.rename('bob', saved.id, 'theirs'),
      snapshots.remove('bob', saved.id),
    ]) {
      const result = await Effect.runPromise(Effect.result(attempt));
      expect(Result.isFailure(result) && result.failure._tag).toBe('SnapshotNotFoundError');
    }
  });

  test('a delete frees the allowance at once and is carried out until the host confirms', async () => {
    const host = fakeHost();
    const snapshots = service(host);
    const saved = await Effect.runPromise(snapshots.save('alice', 'box-device', 'gone'));
    host.refuse.add(saved.id);

    await Effect.runPromise(snapshots.remove('alice', saved.id));
    expect((await Effect.runPromise(snapshots.list('alice'))).allowance.usedCount).toBe(0);

    const logs: string[] = [];
    const logger: Logger = {
      info: (message) => logs.push(message),
      warn: (message) => logs.push(message),
      error: (message) => logs.push(message),
    };
    const layers = Layer.mergeAll(
      Layer.succeed(DatabaseService, db),
      Layer.succeed(BoxHostServiceTag, host.service),
    );
    await Effect.runPromise(maintainSnapshotsEffect(logger).pipe(Effect.provide(layers)));
    expect(host.kept.has(saved.id)).toBe(true);
    expect(logs).toContain('snapshot_removal_failed');

    host.refuse.clear();
    await Effect.runPromise(maintainSnapshotsEffect(logger).pipe(Effect.provide(layers)));
    expect(host.kept.has(saved.id)).toBe(false);
    expect(await db.selectFrom('snapshot_removals').selectAll().execute()).toEqual([]);
  });

  test('a snapshot the host has copied off itself is recorded as stored', async () => {
    const host = fakeHost();
    const snapshots = service(host);
    const saved = await Effect.runPromise(snapshots.save('alice', 'box-device', 'safe'));
    const kept = host.kept.get(saved.id);
    if (kept === undefined) throw new Error('host kept nothing');
    host.kept.set(saved.id, { ...kept, base: '1111' });

    const logger: Logger = { info: () => {}, warn: () => {}, error: () => {} };
    await Effect.runPromise(
      maintainSnapshotsEffect(logger).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(DatabaseService, db),
            Layer.succeed(BoxHostServiceTag, host.service),
          ),
        ),
      ),
    );

    expect((await Effect.runPromise(snapshots.list('alice'))).snapshots[0]?.stored).toBe(true);
  });

  test('an operator account has no limits', async () => {
    await db.updateTable('users').set({ privileged_at: 1 }).where('id', '=', 'bob').execute();
    const snapshots = service(fakeHost());

    const listed = await Effect.runPromise(snapshots.list('bob'));

    expect(listed.allowance).toEqual({ count: null, bytes: null, usedCount: 0, usedBytes: 0 });
  });

  test('a save that is abandoned leaves no snapshot behind and owes the host a deletion', async () => {
    const host = fakeHost();
    // The box host takes its time; the request goes away first.
    host.service.saveSnapshot = () => Effect.never;
    const snapshots = service(host);

    await Effect.runPromise(
      snapshots
        .save('alice', 'box-device', 'abandoned')
        .pipe(Effect.timeoutOrElse({ duration: '10 millis', orElse: () => Effect.void })),
    );

    expect(await db.selectFrom('box_snapshots').selectAll().execute()).toEqual([]);
    expect((await db.selectFrom('snapshot_removals').selectAll().execute()).length).toBe(1);
  });

  test('a refused save releases its reservation, so the allowance is whole again', async () => {
    const host = fakeHost();
    host.nextBytes = SNAPSHOT_BYTES_PER_POOL + 1;
    const snapshots = service(host);

    await Effect.runPromise(Effect.result(snapshots.save('alice', 'box-device', 'huge')));

    expect((await Effect.runPromise(snapshots.list('alice'))).allowance.usedBytes).toBe(0);
  });

  test('a reservation no running save owns is deleted on the host and dropped', async () => {
    await db
      .insertInto('box_snapshots')
      .values({
        id: 'orphanreservation',
        user_id: 'alice',
        host_id: 'host-a',
        name: 'from before a restart',
        box_size: null,
        bytes: SNAPSHOT_BYTES_PER_POOL,
        source_box_id: 'quiet-harbor',
        created_at: 1,
        stored_at: null,
      })
      .execute();
    const host = fakeHost();
    const removed: string[] = [];
    host.service.removeSnapshot = (_hostId, snapshotId) =>
      Effect.sync(() => void removed.push(snapshotId));
    const logger: Logger = { info: () => {}, warn: () => {}, error: () => {} };

    const run = () =>
      Effect.runPromise(
        maintainSnapshotsEffect(logger).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(DatabaseService, db),
              Layer.succeed(BoxHostServiceTag, host.service),
            ),
          ),
        ),
      );
    await run();
    await run();

    expect(await db.selectFrom('box_snapshots').selectAll().execute()).toEqual([]);
    expect(removed).toEqual(['orphanreservation']);
  });

  test('the stored length replaces the estimate the save was measured at', async () => {
    const host = fakeHost();
    const snapshots = service(host);
    const saved = await Effect.runPromise(snapshots.save('alice', 'box-device', 'exact'));
    host.kept.set(saved.id, { id: saved.id, size: 'standard', bytes: 999_000_000, base: '1111' });
    const logger: Logger = { info: () => {}, warn: () => {}, error: () => {} };

    await Effect.runPromise(
      maintainSnapshotsEffect(logger).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(DatabaseService, db),
            Layer.succeed(BoxHostServiceTag, host.service),
          ),
        ),
      ),
    );

    const listed = await Effect.runPromise(snapshots.list('alice'));
    expect(listed.snapshots[0]).toMatchObject({ bytes: 999_000_000, stored: true });
  });

  test('a finished snapshot is never taken for an abandoned reservation', async () => {
    const host = fakeHost();
    const snapshots = service(host);
    const saved = await Effect.runPromise(snapshots.save('alice', 'box-device', 'kept'));
    const logger: Logger = { info: () => {}, warn: () => {}, error: () => {} };

    await Effect.runPromise(
      maintainSnapshotsEffect(logger).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(DatabaseService, db),
            Layer.succeed(BoxHostServiceTag, host.service),
          ),
        ),
      ),
    );

    expect(host.kept.has(saved.id)).toBe(true);
    expect(await db.selectFrom('snapshot_removals').selectAll().execute()).toEqual([]);
  });

  test('a final snapshot is listed with its day but counts against nothing', async () => {
    const snapshots = service(fakeHost());
    await Effect.runPromise(snapshots.save('alice', 'box-device', 'mine'));
    await db
      .insertInto('box_snapshots')
      .values({
        id: 'finalone',
        user_id: 'alice',
        host_id: 'host-a',
        name: 'quiet-harbor, plan ended',
        box_size: 'standard',
        bytes: 5_000_000_000,
        source_box_id: 'quiet-harbor',
        created_at: 2,
        stored_at: 3,
        final: 1,
        expires_at: 99,
        archived_at: 4,
      })
      .execute();

    const listed = await Effect.runPromise(snapshots.list('alice'));

    expect(listed.allowance.usedCount).toBe(1);
    expect(listed.allowance.usedBytes).toBe(1_000_000_000);
    expect(listed.snapshots.find((snapshot) => snapshot.id === 'finalone')).toMatchObject({
      final: true,
      place: 'store',
      expiresAt: 99,
    });
  });

  test('a stored copy records its base, and a base nothing names is deleted from the store', async () => {
    const host = fakeHost();
    const snapshots = service(host);
    const saved = await Effect.runPromise(snapshots.save('alice', 'box-device', 'based'));
    const kept = host.kept.get(saved.id);
    if (kept === undefined) throw new Error('host kept nothing');
    host.kept.set(saved.id, { ...kept, base: '4242' });
    const logger: Logger = { info: () => {}, warn: () => {}, error: () => {} };
    const maintain = () =>
      Effect.runPromise(
        maintainSnapshotsEffect(logger).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(DatabaseService, db),
              Layer.succeed(BoxHostServiceTag, host.service),
            ),
          ),
        ),
      );

    await maintain();
    expect(
      await db.selectFrom('box_snapshots').select('base_guid').where('id', '=', saved.id).execute(),
    ).toEqual([{ base_guid: '4242' }]);
    expect(await db.selectFrom('snapshot_bases').selectAll().execute()).toEqual([
      { host_id: 'host-a', guid: '4242' },
    ]);
    expect(host.removedBases).toEqual([]);

    await Effect.runPromise(snapshots.remove('alice', saved.id));
    await maintain();
    expect(host.removedBases).toEqual(['4242']);
    expect(await db.selectFrom('snapshot_bases').selectAll().execute()).toEqual([]);
  });

  test('a snapshot kept in the store only comes back onto its host before a box is made', async () => {
    const host = fakeHost();
    const snapshots = service(host);
    const saved = await Effect.runPromise(snapshots.save('alice', 'box-device', 'away'));
    await db
      .updateTable('box_snapshots')
      .set({ stored_at: 1, base_guid: '4242', archived_at: 2 })
      .where('id', '=', saved.id)
      .execute();

    await Effect.runPromise(snapshots.bringBack('alice', saved.id));
    await Effect.runPromise(snapshots.bringBack('alice', saved.id));

    expect(host.restored).toEqual([saved.id]);
    expect(
      (await Effect.runPromise(snapshots.list('alice'))).snapshots.find(
        (snapshot) => snapshot.id === saved.id,
      )?.place,
    ).toBe('host');
  });
});
