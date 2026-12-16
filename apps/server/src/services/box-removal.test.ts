import { beforeEach, describe, expect, test } from 'bun:test';
import type { Logger } from '@merkur/logger';
import { Effect } from 'effect';
import type { Kysely } from 'kysely';

import { DatabaseService } from '../db/client';
import { createMigratedKyselyDatabase } from '../db/migrate';
import { withDatabaseTransaction } from '../db/transaction';
import type { DatabaseSchema } from '../db/types';
import { BoxHostError, type BoxHostService, BoxHostServiceTag } from './box-host-service';
import {
  insertTestBoxHosts,
  NO_CONNECTOR_JOBS,
  NO_STORE_CALLS,
  testCapacity,
} from './box-host-test-fixture';
import {
  BoxNameHeldError,
  drainBoxRemovalsEffect,
  queueBoxRemovals,
  requireBoxNameFree,
} from './box-removal';
import type { RemovalOwner } from './data-hold';

let db: Kysely<DatabaseSchema>;

beforeEach(async () => {
  db = await createMigratedKyselyDatabase<DatabaseSchema>(':memory:');
  await insertTestBoxHosts(db);
});

/** Records each box on `host`, as placement does before asking a host. */
async function place(boxIds: readonly string[], host = 'host-a'): Promise<void> {
  await db
    .insertInto('boxes')
    .values(boxIds.map((id) => ({ id, host_id: host, size: 'small', created_at: 0 })))
    .onConflict((conflict) => conflict.column('id').doNothing())
    .execute();
}

async function queue(
  boxIds: readonly string[],
  now: number,
  owner: RemovalOwner = { userId: null, reason: 'erasure' },
): Promise<void> {
  await place(boxIds);
  await Effect.runPromise(
    withDatabaseTransaction(db, (trx) =>
      Effect.promise(() => queueBoxRemovals(trx, boxIds, now, owner)),
    ),
  );
}

function pending(): Promise<string[]> {
  return db
    .selectFrom('box_removals')
    .select('box_id')
    .orderBy('requested_at', 'asc')
    .execute()
    .then((rows) => rows.map((row) => row.box_id));
}

async function drain(refuse: ReadonlySet<string> = new Set()) {
  const removed: string[] = [];
  const hosts: string[] = [];
  const logs: string[] = [];
  const push = (message: string): void => {
    logs.push(message);
  };
  const logger: Logger = { info: push, warn: push, error: push };
  const boxHost: BoxHostService = {
    openHostIds: () => Effect.succeed(['host-a', 'host-b']),
    capacity: () => Effect.succeed(testCapacity(16)),
    createLinked: () => Effect.die(new Error('unexpected createLinked')),
    start: () => Effect.die(new Error('unexpected start')),
    stop: () => Effect.die(new Error('unexpected stop')),
    saveSnapshot: () => Effect.die(new Error('unexpected saveSnapshot')),
    snapshots: () => Effect.die(new Error('unexpected snapshots')),
    removeSnapshot: () => Effect.die(new Error('unexpected removeSnapshot')),
    ...NO_CONNECTOR_JOBS,
    ...NO_STORE_CALLS,
    remove: (hostId, boxId) =>
      refuse.has(boxId)
        ? Effect.fail(new BoxHostError({ operation: 'remove', message: 'down', status: 502 }))
        : Effect.sync(() => {
            removed.push(boxId);
            hosts.push(hostId);
          }),
  };
  await Effect.runPromise(
    drainBoxRemovalsEffect(logger).pipe(
      Effect.provideService(DatabaseService, db),
      Effect.provideService(BoxHostServiceTag, boxHost),
    ),
  );
  return { removed, logs, hosts };
}

describe('box removal queue', () => {
  test('an empty queue never asks the host', async () => {
    expect(await drain()).toEqual({ removed: [], logs: [], hosts: [] });
  });

  test('each box is destroyed on its own host and then forgotten', async () => {
    await place(['box-b'], 'host-b');
    await queue(['box-a', 'box-b'], 1);
    expect((await drain()).hosts).toEqual(['host-a', 'host-b']);
    expect(await db.selectFrom('boxes').select('id').execute()).toEqual([]);
  });

  describe("a transfer's boxes", () => {
    beforeEach(async () => {
      await db
        .insertInto('users')
        .values({
          id: 'held',
          username: 'held',
          opaque_registration_record: 'record',
          root_public_key: 'root-public-key',
          root_key_commitment: 'held-commitment',
          root_epoch: 1,
          root_envelope_nonce: 'nonce',
          root_envelope_ciphertext: 'ciphertext',
          created_at: 1,
          data_requested_at: 1,
          transition_ends_at: Date.now() + 86_400_000,
        })
        .execute();
      await queue(['by-reset'], 2, { userId: 'held', reason: 'reset' });
      await queue(['by-owner'], 3, { userId: 'held', reason: 'owner' });
      await db.updateTable('boxes').set({ user_id: 'held' }).execute();
    });

    test('a reset removal waits while the box is unsaved; the owner’s own does not', async () => {
      expect((await drain()).removed).toEqual(['by-owner']);
      expect(await pending()).toEqual(['by-reset']);
    });

    test('a reset removal goes once the box is saved and its export is ready', async () => {
      await drain();
      await db
        .insertInto('box_snapshots')
        .values({
          id: 'saved-reset',
          user_id: 'held',
          host_id: 'host-a',
          name: 'by-reset, for export',
          box_size: 'small',
          bytes: 1,
          source_box_id: 'by-reset',
          created_at: 2,
          stored_at: 3,
          final: 1,
          expires_at: 1,
        })
        .execute();
      expect((await drain()).removed).toEqual([]);
      await db
        .insertInto('data_exports')
        .values({
          id: 'export-reset',
          user_id: 'held',
          snapshot_id: 'saved-reset',
          name: 'by-reset, for export',
          host_id: 'host-a',
          requested_at: 3,
          ready_at: 4,
        })
        .execute();
      expect((await drain()).removed).toEqual(['by-reset']);
    });

    test('nothing waits once the retrieval period is over, ready or not', async () => {
      await drain();
      await db
        .updateTable('users')
        .set({ retrieval_ends_at: 5 })
        .where('id', '=', 'held')
        .execute();
      expect((await drain()).removed).toEqual(['by-reset']);
      expect(await pending()).toEqual([]);
    });
  });

  test('a box no host was recorded for is owed nothing and never asks a host', async () => {
    await Effect.runPromise(
      withDatabaseTransaction(db, (trx) =>
        Effect.promise(() =>
          queueBoxRemovals(trx, ['box-nowhere'], 1, { userId: null, reason: 'erasure' }),
        ),
      ),
    );
    expect((await drain()).removed).toEqual([]);
    expect(await pending()).toEqual([]);
  });

  test('queued boxes are destroyed oldest first and leave the queue once the host confirms', async () => {
    await queue(['box-b'], 2);
    await queue(['box-a'], 1);
    // Queued again by a second reset: one row, its first request time.
    await queue(['box-b'], 3);

    const { removed } = await drain();

    expect(removed).toEqual(['box-a', 'box-b']);
    expect(await pending()).toEqual([]);
  });

  test('a box the host refuses stays queued and does not hold up the rest', async () => {
    await queue(['box-down', 'box-a'], 1);

    const first = await drain(new Set(['box-down']));
    expect(first.removed).toEqual(['box-a']);
    expect(first.logs).toContain('box_removal_failed');
    expect(await pending()).toEqual(['box-down']);

    // The host is back: the next pass finishes the job.
    expect((await drain()).removed).toEqual(['box-down']);
    expect(await pending()).toEqual([]);
  });

  test('a name is refused to a new box only while its removal is owed', async () => {
    await queue(['box-a'], 1);
    await expect(checkName('box-a')).rejects.toMatchObject({
      _tag: 'BoxRemovalPendingError',
      boxId: 'box-a',
    });
    await expect(checkName('box-other')).resolves.toBeUndefined();
    await drain();
    await expect(checkName('box-a')).resolves.toBeUndefined();
  });

  test('a name any device row still carries is refused to a new box', async () => {
    await db
      .insertInto('users')
      .values({
        id: 'user-1',
        username: 'box-owner',
        opaque_registration_record: 'A'.repeat(256),
        root_public_key: 'A'.repeat(3456),
        root_key_commitment: 'A'.repeat(86),
        root_epoch: 1,
        root_envelope_nonce: 'A'.repeat(16),
        root_envelope_ciphertext: 'A'.repeat(64),
        created_at: 1,
      })
      .execute();
    await db
      .insertInto('daemons')
      .values({
        id: 'daemon-stale',
        user_id: 'user-1',
        name: 'Stale',
        platform: 'linux',
        daemon_identity_public_key: 'key',
        daemon_identity_p256_public_key: 'p256',
        identity_seal_backend: 'software',
        daemon_identity_key_commitment: 'commitment',
        daemon_binding_json: '{}',
        last_seen: 1,
        version: null,
        box_id: 'box-a',
      })
      .execute();

    await expect(checkName('box-a')).rejects.toEqual(new BoxNameHeldError({ boxId: 'box-a' }));
    await db.deleteFrom('daemons').execute();
    await expect(checkName('box-a')).resolves.toBeUndefined();
  });

  test('a name a box on any host still has is refused to a new box', async () => {
    await place(['box-a'], 'host-b');
    await expect(checkName('box-a')).rejects.toEqual(new BoxNameHeldError({ boxId: 'box-a' }));
  });
});

function checkName(boxId: string): Promise<void> {
  return Effect.runPromise(
    requireBoxNameFree(boxId).pipe(Effect.provideService(DatabaseService, db)),
  );
}
