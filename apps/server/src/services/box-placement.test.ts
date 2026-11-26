import { beforeEach, expect, test } from 'bun:test';
import { Effect, Result } from 'effect';
import type { Kysely } from 'kysely';

import { DatabaseService } from '../db/client';
import { createMigratedKyselyDatabase } from '../db/migrate';
import type { DatabaseSchema } from '../db/types';
import { BoxHostError, type BoxHostService, BoxHostServiceTag } from './box-host-service';
import { insertTestBoxHosts } from './box-host-test-fixture';
import { createPlacedBox, type PlacedBox } from './box-placement';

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
        return { boxId, sealedLinkCode: 'S'.repeat(40) };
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
  linkKeyCiphertext: 'C'.repeat(2_091),
} as const;

test('a box from a snapshot goes to its host even once that host is closed', async () => {
  const asked: string[] = [];
  // host-a is closed: no longer open to new boxes, but it keeps the snapshot.
  const created = await place(
    { ...BOX, snapshot: { id: 'snap-1', hostId: 'host-a' } },
    host(['host-b', 'host-c'], asked),
  );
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
