import { beforeEach, describe, expect, test } from 'bun:test';
import { LAPSED_DAYS } from '@merkur/shared/api-schema';
import { Effect } from 'effect';
import type { Kysely } from 'kysely';

import { DatabaseService } from '../db/client';
import { createMigratedKyselyDatabase } from '../db/migrate';
import type { DatabaseSchema } from '../db/types';
import type { Logger } from '../logger';
import { recordingMail, type SentMail } from './auth-service-fixture';
import { sweepLapsedPlansEffect } from './billing-lapse';
import { insertTestSubscription } from './billing-test-fixture';
import { BoxHostError, type BoxHostService, BoxHostServiceTag } from './box-host-service';
import { insertTestBoxHosts, NO_CONNECTOR_JOBS, NO_STORE_CALLS } from './box-host-test-fixture';
import { type DeviceService, DeviceServiceTag } from './device-service';
import { createFakeDeviceService } from './session-test-fixture';

const DAY = 86_400_000;
const logger: Logger = { info() {}, warn() {}, error() {} };

let db: Kysely<DatabaseSchema>;
let stopped: string[];
let refuseStop: Set<string>;
let deleted: string[];
let saved: string[];
let archived: string[];
let mail: SentMail[];

beforeEach(async () => {
  db = await createMigratedKyselyDatabase<DatabaseSchema>(':memory:');
  await insertTestBoxHosts(db);
  stopped = [];
  refuseStop = new Set();
  deleted = [];
  saved = [];
  archived = [];
  mail = [];
  await db
    .insertInto('users')
    .values({
      id: 'alice',
      username: 'alice@example.test',
      opaque_registration_record: 'record',
      root_public_key: 'root-public-key',
      root_key_commitment: 'root-key-commitment',
      root_epoch: 1,
      root_envelope_nonce: 'nonce',
      root_envelope_ciphertext: 'ciphertext',
      created_at: 1,
    })
    .execute();
  await insertTestSubscription(db, 'alice', { extraPools: 1 });
  for (const box of ['box-1', 'box-2']) {
    await db
      .insertInto('boxes')
      .values({ id: box, host_id: 'host-a', user_id: 'alice', size: 'standard', created_at: 0 })
      .execute();
    await db
      .insertInto('daemons')
      .values({
        id: `${box}-daemon`,
        user_id: 'alice',
        name: box,
        platform: 'linux',
        daemon_identity_public_key: `${box}-key`,
        daemon_identity_p256_public_key: `${box}-p256`,
        identity_seal_backend: 'software',
        daemon_identity_key_commitment: `${box}-commitment`,
        daemon_binding_json: '{}',
        last_seen: null,
        version: null,
        box_id: box,
      })
      .execute();
  }
  await db
    .insertInto('box_snapshots')
    .values({
      id: 'snapshotone',
      user_id: 'alice',
      host_id: 'host-a',
      name: 'before upgrade',
      box_size: 'standard',
      bytes: 1,
      source_box_id: 'box-1',
      created_at: 1,
      stored_at: 2,
      base_guid: '1111',
    })
    .execute();
});

async function lapse(daysAgo: number): Promise<void> {
  await db
    .updateTable('subscriptions')
    .set({ status: 'canceled', ended_at: Date.now() - daysAgo * DAY })
    .execute();
}

function sweep() {
  const unexpected = () => Effect.die(new Error('unexpected box host call'));
  const boxHost: BoxHostService = {
    openHostIds: unexpected,
    freeThreads: unexpected,
    createLinked: unexpected,
    start: unexpected,
    stop: (_hostId, boxId) =>
      refuseStop.has(boxId)
        ? Effect.fail(new BoxHostError({ operation: 'stop', message: 'down' }))
        : Effect.sync(() => void stopped.push(boxId)),
    saveSnapshot: (_hostId, boxId, snapshotId) =>
      Effect.sync(() => {
        saved.push(boxId);
        return { id: snapshotId, size: 'standard' as const, bytes: 5, base: null };
      }),
    snapshots: unexpected,
    removeSnapshot: unexpected,
    remove: unexpected,
    ...NO_CONNECTOR_JOBS,
    ...NO_STORE_CALLS,
    archiveSnapshot: (_hostId, snapshotId) => Effect.sync(() => void archived.push(snapshotId)),
  };
  const devices: DeviceService = {
    ...createFakeDeviceService(null),
    deleteDevice: (_userId, deviceId) =>
      Effect.promise(async () => {
        deleted.push(deviceId);
        await db.deleteFrom('daemons').where('id', '=', deviceId).execute();
      }),
  };
  return Effect.runPromise(
    sweepLapsedPlansEffect(logger, recordingMail(mail)).pipe(
      Effect.provideService(DatabaseService, db),
      Effect.provideService(BoxHostServiceTag, boxHost),
      Effect.provideService(DeviceServiceTag, devices),
    ),
  );
}

const queuedBoxes = async () =>
  (
    await db.selectFrom('box_removals').select(['box_id', 'reason']).orderBy('box_id').execute()
  ).map((row) => `${row.box_id}:${row.reason}`);

const finals = () =>
  db
    .selectFrom('box_snapshots')
    .select(['id', 'source_box_id', 'expires_at', 'archived_at'])
    .where('final', '=', 1)
    .orderBy('source_box_id')
    .execute();

/** The host has copied every final snapshot off itself, as its sweep does. */
const storeFinals = () =>
  db
    .updateTable('box_snapshots')
    .set({ stored_at: Date.now(), base_guid: '1111' })
    .where('final', '=', 1)
    .execute();

describe('a lapsed plan', () => {
  test('a live plan, or an operator account, is never swept', async () => {
    await sweep();
    await db.updateTable('users').set({ privileged_at: 1 }).execute();
    await lapse(LAPSED_DAYS + 1);
    await sweep();
    expect([stopped, deleted, saved, await queuedBoxes()]).toEqual([[], [], [], []]);
  });

  test('stops every box once, and again only after a stop the host refused', async () => {
    await lapse(0);
    refuseStop.add('box-2');
    await sweep();
    expect(stopped).toEqual(['box-1']);
    refuseStop.clear();
    await sweep();
    expect(stopped).toEqual(['box-1', 'box-1', 'box-2']);
    expect(await queuedBoxes()).toEqual([]);
  });

  test("boxes beyond a live plan's pools are stopped, and stopped anew after they fit", async () => {
    // Two Standard boxes in two pools fit; one pool does not hold them.
    await sweep();
    expect(stopped).toEqual([]);
    await db.updateTable('subscriptions').set({ extra_pools: 0 }).execute();
    await sweep();
    await sweep();
    expect(stopped).toEqual(['box-1', 'box-2']);
    // A plan still paid for keeps its boxes: nothing is saved or removed.
    expect([saved, await queuedBoxes()]).toEqual([[], []]);
    await db.updateTable('subscriptions').set({ extra_pools: 1 }).execute();
    await sweep();
    expect(
      (await db.selectFrom('subscriptions').select('boxes_stopped_at').executeTakeFirst())
        ?.boxes_stopped_at,
    ).toBeNull();
    await db.updateTable('subscriptions').set({ extra_pools: 0 }).execute();
    await sweep();
    expect(stopped).toHaveLength(4);
  });

  test('each box is saved as a final snapshot, and leaves the host only once all are stored', async () => {
    await lapse(0);
    await sweep();
    await sweep();
    expect(saved).toEqual(['box-1', 'box-2']);
    const ended = (await db.selectFrom('subscriptions').select('ended_at').executeTakeFirst())
      ?.ended_at;
    expect((await finals()).map((row) => row.expires_at)).toEqual([
      (ended ?? 0) + LAPSED_DAYS * DAY,
      (ended ?? 0) + LAPSED_DAYS * DAY,
    ]);
    // Saved once per ending, not again on the next pass.
    await sweep();
    expect(saved).toHaveLength(2);
    // Not stored yet: the boxes stay, and so does every snapshot on the host.
    expect([deleted, await queuedBoxes(), archived]).toEqual([[], [], []]);

    await storeFinals();
    await sweep();
    expect(deleted).toEqual(['box-1-daemon', 'box-2-daemon']);
    // Nothing is lost by removing them: their disks are stored, so no hold waits on them.
    expect(await queuedBoxes()).toEqual(['box-1:archived', 'box-2:archived']);
    expect(archived.sort()).toEqual(
      [...(await finals()).map((row) => row.id), 'snapshotone'].sort(),
    );
    expect(mail.map((sent) => [sent.kind, sent.to])).toEqual([
      ['plan-ended', 'alice@example.test'],
    ]);

    // Told once per ending.
    await sweep();
    expect(mail).toHaveLength(1);
  });

  test('subscribing again before the boxes leave keeps them', async () => {
    await lapse(0);
    await sweep();
    await sweep();
    await db
      .updateTable('subscriptions')
      .set({ status: 'active', ended_at: null, boxes_stopped_at: null })
      .execute();
    await storeFinals();
    await sweep();
    expect([deleted, await queuedBoxes(), archived, mail]).toEqual([[], [], [], []]);
  });

  test(`deletes every snapshot after ${LAPSED_DAYS} days, unless the account's data is held`, async () => {
    await db.deleteFrom('daemons').execute();
    await db.deleteFrom('boxes').execute();
    await lapse(LAPSED_DAYS + 1);
    await db
      .updateTable('users')
      .set({ data_requested_at: 1, transition_ends_at: Date.now() + DAY })
      .execute();
    await sweep();
    // Archived and told, but kept while the hold lasts.
    expect(archived).toEqual(['snapshotone']);
    expect(await db.selectFrom('box_snapshots').select('id').execute()).toHaveLength(1);

    await db.updateTable('users').set({ retrieval_ends_at: 1 }).execute();
    await sweep();
    expect(await db.selectFrom('box_snapshots').select('id').execute()).toEqual([]);
    expect(
      await db.selectFrom('snapshot_removals').select(['snapshot_id', 'reason']).execute(),
    ).toEqual([{ snapshot_id: 'snapshotone', reason: 'lapse' }]);
  });

  test('a final snapshot goes at its day even after subscribing again, once nothing holds it', async () => {
    await db
      .updateTable('box_snapshots')
      .set({ final: 1, expires_at: Date.now() - 1 })
      .where('id', '=', 'snapshotone')
      .execute();
    await db
      .updateTable('users')
      .set({ data_requested_at: 1, transition_ends_at: Date.now() + DAY })
      .execute();
    await sweep();
    expect(await db.selectFrom('box_snapshots').select('id').execute()).toHaveLength(1);

    await db.updateTable('users').set({ data_requested_at: null }).execute();
    await sweep();
    expect(await db.selectFrom('box_snapshots').select('id').execute()).toEqual([]);
  });
});
