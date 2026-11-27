import { beforeEach, expect, test } from 'bun:test';
import { Effect, Result } from 'effect';
import type { Kysely } from 'kysely';

import { DatabaseService } from '../db/client';
import { createMigratedKyselyDatabase } from '../db/migrate';
import type { DatabaseSchema } from '../db/types';
import { BoxHostError, type BoxHostService, BoxHostServiceTag } from './box-host-service';
import { insertTestBoxHosts, TEST_LINK } from './box-host-test-fixture';
import { boxHostLinks, createPlacedBox, type PlacedBox } from './box-placement';

let db: Kysely<DatabaseSchema>;

beforeEach(async () => {
  db = await createMigratedKyselyDatabase<DatabaseSchema>(':memory:');
  await insertTestBoxHosts(db);
});

function host(open: readonly string[], asked: string[]): BoxHostService {
  return {
    openHostIds: () => Effect.succeed(open),
    freeThreads: () => Effect.succeed(16),
    createLinked: (hostId, boxId) =>
      Effect.sync(() => {
        asked.push(hostId);
        return { boxId, hostId, sealedLinkCode: 'S'.repeat(40) };
      }),
    start: () => Effect.die(new Error('unexpected start')),
    saveSnapshot: () => Effect.die(new Error('unexpected saveSnapshot')),
    snapshots: () => Effect.die(new Error('unexpected snapshots')),
    removeSnapshot: () => Effect.die(new Error('unexpected removeSnapshot')),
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
    freeThreads: () => Effect.fail(new BoxHostError({ operation: 'capacity', message: 'down' })),
  };
  const result = await place({ ...BOX, snapshot: null }, boxHost);
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) expect(result.failure).toBeInstanceOf(BoxHostError);
  expect(asked).toEqual([]);
  expect(await db.selectFrom('boxes').select('id').execute()).toEqual([]);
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
