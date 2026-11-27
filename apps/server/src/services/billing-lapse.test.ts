import { beforeEach, describe, expect, test } from 'bun:test';
import { LAPSED_BOX_DAYS, LAPSED_SNAPSHOT_DAYS } from '@merkur/shared/api-schema';
import { Effect } from 'effect';
import type { Kysely } from 'kysely';

import { DatabaseService } from '../db/client';
import { createMigratedKyselyDatabase } from '../db/migrate';
import type { DatabaseSchema } from '../db/types';
import type { Logger } from '../logger';
import { sweepLapsedPlansEffect } from './billing-lapse';
import { insertTestSubscription } from './billing-test-fixture';
import { BoxHostError, type BoxHostService, BoxHostServiceTag } from './box-host-service';
import { insertTestBoxHosts, NO_CONNECTOR_JOBS } from './box-host-test-fixture';
import { type DeviceService, DeviceServiceTag } from './device-service';
import { createFakeDeviceService } from './session-test-fixture';

const DAY = 86_400_000;
const logger: Logger = { info() {}, warn() {}, error() {} };

let db: Kysely<DatabaseSchema>;
let stopped: string[];
let refuseStop: Set<string>;
let deleted: string[];

beforeEach(async () => {
  db = await createMigratedKyselyDatabase<DatabaseSchema>(':memory:');
  await insertTestBoxHosts(db);
  stopped = [];
  refuseStop = new Set();
  deleted = [];
  await db
    .insertInto('users')
    .values({
      id: 'alice',
      username: 'alice',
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
    saveSnapshot: unexpected,
    snapshots: unexpected,
    removeSnapshot: unexpected,
    remove: unexpected,
    ...NO_CONNECTOR_JOBS,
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
    sweepLapsedPlansEffect(logger).pipe(
      Effect.provideService(DatabaseService, db),
      Effect.provideService(BoxHostServiceTag, boxHost),
      Effect.provideService(DeviceServiceTag, devices),
    ),
  );
}

const queuedBoxes = async () =>
  (await db.selectFrom('box_removals').select('box_id').orderBy('box_id').execute()).map(
    (row) => row.box_id,
  );

describe('a lapsed plan', () => {
  test('a live plan, or an operator account, is never swept', async () => {
    await sweep();
    await db.updateTable('users').set({ privileged_at: 1 }).execute();
    await lapse(LAPSED_SNAPSHOT_DAYS + 1);
    await sweep();
    expect([stopped, deleted, await queuedBoxes()]).toEqual([[], [], []]);
  });

  test('stops every box once, and again only after a stop the host refused', async () => {
    await lapse(0);
    refuseStop.add('box-2');
    await sweep();
    expect(stopped).toEqual(['box-1']);
    refuseStop.clear();
    await sweep();
    await sweep();
    expect(stopped).toEqual(['box-1', 'box-1', 'box-2']);
    expect(await queuedBoxes()).toEqual([]);
    // Subscribing again clears the lapse: nothing more happens.
    await db
      .updateTable('subscriptions')
      .set({ status: 'active', ended_at: null, boxes_stopped_at: null })
      .execute();
    await sweep();
    expect(stopped).toHaveLength(3);
  });

  test("boxes beyond a live plan's pools are stopped, and stopped anew after they fit", async () => {
    // Two Standard boxes in two pools fit; one pool does not hold them.
    await sweep();
    expect(stopped).toEqual([]);
    await db.updateTable('subscriptions').set({ extra_pools: 0 }).execute();
    await sweep();
    await sweep();
    expect(stopped).toEqual(['box-1', 'box-2']);
    expect(await queuedBoxes()).toEqual([]);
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

  test(`removes the boxes after ${LAPSED_BOX_DAYS} days and the snapshots after ${LAPSED_SNAPSHOT_DAYS}`, async () => {
    await lapse(LAPSED_BOX_DAYS + 1);
    await sweep();
    expect(deleted).toEqual(['box-1-daemon', 'box-2-daemon']);
    expect(await queuedBoxes()).toEqual(['box-1', 'box-2']);
    expect(await db.selectFrom('box_snapshots').select('id').execute()).toHaveLength(1);
    // A box already queued is not removed twice.
    await sweep();
    expect(deleted).toHaveLength(2);

    await lapse(LAPSED_SNAPSHOT_DAYS + 1);
    await sweep();
    expect(await db.selectFrom('box_snapshots').select('id').execute()).toEqual([]);
    expect(await db.selectFrom('snapshot_removals').select('snapshot_id').execute()).toEqual([
      { snapshot_id: 'snapshotone' },
    ]);
  });
});
