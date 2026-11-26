import { beforeEach, describe, expect, test } from 'bun:test';
import type { Logger } from '@merkur/logger';
import { SNAPSHOT_BYTES_PER_POOL, SNAPSHOTS_PER_POOL } from '@merkur/shared/api-schema';
import { Effect, Layer, Result } from 'effect';
import type { Kysely } from 'kysely';

import { DatabaseService } from '../db/client';
import { createMigratedKyselyDatabase } from '../db/migrate';
import type { DatabaseSchema } from '../db/types';
import {
  BoxHostError,
  type BoxHostService,
  BoxHostServiceTag,
  type HostSnapshot,
} from './box-host-service';
import {
  accountPools,
  createBoxSnapshotService,
  maintainSnapshotsEffect,
  SnapshotTooLargeError,
} from './box-snapshot-service';
import type { DeviceService } from './device-service';
import { createFakeDeviceService } from './session-test-fixture';

let db: Kysely<DatabaseSchema>;

beforeEach(async () => {
  db = await createMigratedKyselyDatabase<DatabaseSchema>(':memory:');
  await db
    .insertInto('box_hosts')
    .values([
      { id: 'host-a', origin: 'https://a.test' },
      { id: 'host-b', origin: 'https://b.test' },
      { id: 'host-c', origin: 'https://c.test' },
    ])
    .execute();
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
  await db
    .insertInto('box_access')
    .values({ user_id: 'alice', status: 'approved', requested_at: 0 })
    .execute();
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
}

function fakeHost(): FakeHost {
  const kept = new Map<string, HostSnapshot>();
  const saves: Array<{ hostId: string; boxId: string; allowedBytes: number }> = [];
  const refuse = new Set<string>();
  const host = { nextBytes: 1_000_000_000 };
  const unexpected = () => Effect.die(new Error('unexpected box host call'));
  const service: BoxHostService = {
    openHostIds: () => Effect.succeed(['host-a']),
    createLinked: unexpected,
    start: unexpected,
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
      const snapshot = {
        id: snapshotId,
        size: 'standard' as const,
        bytes: host.nextBytes,
        stored: false,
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
  };
  return {
    service,
    kept,
    saves,
    refuse,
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
    host.kept.set(saved.id, { ...kept, stored: true });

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
    host.kept.set(saved.id, { id: saved.id, size: 'standard', bytes: 999_000_000, stored: true });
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
});
