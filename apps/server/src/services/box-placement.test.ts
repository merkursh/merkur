import { beforeEach, expect, test } from 'bun:test';
import { Effect, Result } from 'effect';
import type { Kysely } from 'kysely';

import { DatabaseService } from '../db/client';
import { createMigratedKyselyDatabase } from '../db/migrate';
import type { DatabaseSchema } from '../db/types';
import { insertTestSubscription } from './billing-test-fixture';
import { BoxHostError, type BoxHostService, BoxHostServiceTag } from './box-host-service';
import {
  insertTestBoxHosts,
  NO_CONNECTOR_JOBS,
  NO_STORE_CALLS,
  TEST_LINK,
  testCapacity,
} from './box-host-test-fixture';
import { boxHostLinks, createPlacedBox, type PlacedBox } from './box-placement';
import { BoxPoolsError } from './entitlement';

let db: Kysely<DatabaseSchema>;

beforeEach(async () => {
  db = await createMigratedKyselyDatabase<DatabaseSchema>(':memory:');
  await insertTestBoxHosts(db);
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
  await insertTestSubscription(db, 'alice');
});

function host(open: readonly string[], asked: string[]): BoxHostService {
  return {
    openHostIds: () => Effect.succeed(open),
    capacity: () => Effect.succeed(testCapacity(16)),
    createLinked: (hostId, boxId) =>
      Effect.sync(() => {
        asked.push(hostId);
        return { boxId, hostId, sealedLinkCode: 'S'.repeat(80) };
      }),
    start: () => Effect.die(new Error('unexpected start')),
    stop: () => Effect.die(new Error('unexpected stop')),
    saveSnapshot: () => Effect.die(new Error('unexpected saveSnapshot')),
    snapshots: () => Effect.die(new Error('unexpected snapshots')),
    removeSnapshot: () => Effect.die(new Error('unexpected removeSnapshot')),
    ...NO_CONNECTOR_JOBS,
    ...NO_STORE_CALLS,
    remove: () => Effect.die(new Error('unexpected remove')),
  };
}

function place(box: PlacedBox, boxHost: BoxHostService) {
  return Effect.runPromise(
    Effect.result(createPlacedBox(box)).pipe(
      Effect.provideService(DatabaseService, db),
      Effect.provideService(BoxHostServiceTag, boxHost),
    ),
  );
}

const BOX = {
  boxId: 'fern-gate',
  userId: 'alice',
  size: 'small',
  linkToken: 'token',
  links: new Map([
    ['host-a', 'A'.repeat(2_091)],
    ['host-b', 'B'.repeat(2_091)],
    ['host-c', 'C'.repeat(2_091)],
  ]),
} as const;

test('a box from a snapshot goes to its host even once that host is closed', async () => {
  const asked: string[] = [];
  // host-a is closed: no longer open to new boxes, but it keeps the snapshot.
  const created = await place(
    { ...BOX, snapshot: { id: 'snap-1', hostId: 'host-a' } },
    host(['host-b', 'host-c'], asked),
  );
  if (Result.isSuccess(created)) expect(created.success.hostId).toBe('host-a');
  expect(Result.isSuccess(created)).toBe(true);
  expect(asked).toEqual(['host-a']);
  expect(await db.selectFrom('boxes').select('host_id').execute()).toEqual([{ host_id: 'host-a' }]);
});

test('when no open host can report its room, the create fails with that host error', async () => {
  const asked: string[] = [];
  const boxHost: BoxHostService = {
    ...host(['host-a', 'host-b'], asked),
    capacity: () => Effect.fail(new BoxHostError({ operation: 'capacity', message: 'down' })),
  };
  const result = await place({ ...BOX, snapshot: null }, boxHost);
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) expect(result.failure).toBeInstanceOf(BoxHostError);
  expect(asked).toEqual([]);
  expect(await db.selectFrom('boxes').select('id').execute()).toEqual([]);
});

test("a box takes room in its account's pools, and one that does not fit is never placed", async () => {
  const asked: string[] = [];
  const boxHost = host(['host-a'], asked);
  // Ultra's one pool: two Small boxes fill it, a third does not fit.
  for (const boxId of ['small-1', 'small-2', 'small-3']) {
    const result = await place({ ...BOX, boxId, snapshot: null }, boxHost);
    if (boxId === 'small-3') {
      expect(Result.isFailure(result) && result.failure instanceof BoxPoolsError).toBe(true);
    } else {
      expect(Result.isSuccess(result)).toBe(true);
    }
  }
  expect(asked).toEqual(['host-a', 'host-a']);
  expect(
    (await db.selectFrom('boxes').select(['id', 'user_id', 'size']).orderBy('id').execute()).map(
      (row) => row.id,
    ),
  ).toEqual(['small-1', 'small-2']);
  // A Large needs two pools; with one extra it still does not fit beside the two Smalls.
  await db.updateTable('subscriptions').set({ extra_quarters: 4 }).execute();
  const large = await place({ ...BOX, boxId: 'large-1', size: 'large', snapshot: null }, boxHost);
  expect(Result.isFailure(large) && large.failure instanceof BoxPoolsError).toBe(true);
  // A lapsed subscription holds no pools; an operator account needs none.
  await db.updateTable('subscriptions').set({ status: 'canceled', extra_quarters: 36 }).execute();
  const lapsed = await place({ ...BOX, boxId: 'small-4', snapshot: null }, boxHost);
  expect(Result.isFailure(lapsed) && lapsed.failure instanceof BoxPoolsError).toBe(true);
  await db.updateTable('users').set({ privileged_at: 1 }).execute();
  expect(
    Result.isSuccess(
      await place({ ...BOX, boxId: 'large-2', size: 'large', snapshot: null }, boxHost),
    ),
  ).toBe(true);
});

test('Pro holds the room it buys, a quarter pool at a time', async () => {
  await db.updateTable('subscriptions').set({ plan: 'pro', extra_quarters: 0 }).execute();
  const boxHost = host(['host-a'], []);
  const none = await place({ ...BOX, boxId: 'mini-1', size: 'mini', snapshot: null }, boxHost);
  expect(Result.isFailure(none) && none.failure instanceof BoxPoolsError).toBe(true);
  await db.updateTable('subscriptions').set({ extra_quarters: 1 }).execute();
  const mini = await place({ ...BOX, boxId: 'mini-1', size: 'mini', snapshot: null }, boxHost);
  expect(Result.isSuccess(mini)).toBe(true);
  const small = await place({ ...BOX, boxId: 'small-1', size: 'small', snapshot: null }, boxHost);
  expect(Result.isFailure(small) && small.failure instanceof BoxPoolsError).toBe(true);
});

test('a trial holds no box room', async () => {
  await db.deleteFrom('subscriptions').execute();
  const boxHost = host(['host-a'], []);
  const mini = await place({ ...BOX, boxId: 'mini-1', size: 'mini', snapshot: null }, boxHost);
  expect(Result.isFailure(mini) && mini.failure instanceof BoxPoolsError).toBe(true);
});

test("Ultra's pool takes four Mini boxes", async () => {
  const boxHost = host(['host-a'], []);
  for (const boxId of ['mini-1', 'mini-2', 'mini-3', 'mini-4']) {
    const placed = await place({ ...BOX, boxId, size: 'mini', snapshot: null }, boxHost);
    expect(Result.isSuccess(placed)).toBe(true);
  }
  const fifth = await place({ ...BOX, boxId: 'mini-5', size: 'mini', snapshot: null }, boxHost);
  expect(Result.isFailure(fifth) && fifth.failure instanceof BoxPoolsError).toBe(true);
});

test("the hosts offered are the open ones, or a snapshot's own host even once closed", async () => {
  const links = (snapshotHost: string | null, open: readonly string[]) =>
    Effect.runPromise(
      boxHostLinks(snapshotHost).pipe(
        Effect.provideService(DatabaseService, db),
        Effect.provideService(BoxHostServiceTag, host(open, [])),
      ),
    );
  const row = (id: string) => ({
    id,
    linkKey: TEST_LINK.link_key,
    linkKeySignature: TEST_LINK.link_key_signature,
  });
  expect(await links(null, ['host-b', 'host-c'])).toEqual([row('host-b'), row('host-c')]);
  expect(await links('host-a', ['host-b'])).toEqual([row('host-a')]);
  expect(await links(null, [])).toEqual([]);
});

test('the database refuses a link key or certificate of the wrong shape', async () => {
  const base = {
    origin: 'https://z.test',
    certificate: (await db.selectFrom('box_hosts').select('certificate').executeTakeFirstOrThrow())
      .certificate,
  };
  for (const [index, link] of [
    { link_key: 'A'.repeat(2_090), link_key_signature: TEST_LINK.link_key_signature },
    { link_key: `${'A'.repeat(2_090)}B`, link_key_signature: TEST_LINK.link_key_signature },
    { link_key: `${'A'.repeat(2_090)}+`, link_key_signature: TEST_LINK.link_key_signature },
    { link_key: TEST_LINK.link_key, link_key_signature: 'A'.repeat(6_171) },
    { link_key: TEST_LINK.link_key, link_key_signature: `${'A'.repeat(6_169)}B` },
  ].entries()) {
    await expect(
      db
        .insertInto('box_hosts')
        .values({ id: `z-${index}`, ...base, origin: `https://z${index}.test`, ...link })
        .execute(),
    ).rejects.toThrow();
  }
});
