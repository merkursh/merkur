import { describe, expect, test } from 'bun:test';
import { Effect, Layer } from 'effect';
import { Elysia } from 'elysia';

import { createLogger } from '../../logger';
import type { runServerProgram } from '../../runtime';
import { BoxHostError } from '../../services/box-host-service';
import {
  type BoxSnapshotService,
  BoxSnapshotServiceTag,
  SnapshotNameTakenError,
  SnapshotNotFoundError,
  SnapshotTooLargeError,
} from '../../services/box-snapshot-service';
import { apiErrorPlugin } from '../api-errors';
import { snapshotRoutesPlugin } from './snapshot-routes';

const SNAPSHOT = {
  id: 'a'.repeat(32),
  name: 'before upgrade',
  size: 'standard' as const,
  bytes: 3_000_000_000,
  sourceBox: 'quiet-harbor',
  createdAt: 1,
  stored: false,
  place: 'host' as const,
  final: false,
  expiresAt: null,
};

function makeApp(snapshots: Partial<BoxSnapshotService>, signedIn = true) {
  const unexpected = () => Effect.die(new Error('unexpected snapshot call'));
  const service: BoxSnapshotService = {
    list: unexpected,
    save: unexpected,
    rename: unexpected,
    remove: unexpected,
    placeOf: unexpected,
    bringBack: unexpected,
    ...snapshots,
  };
  const layer = Layer.succeed(BoxSnapshotServiceTag, service);
  // SAFETY: the routes need only the snapshot service, which `layer` provides;
  // the runtime's wider context type is satisfied by what these routes use.
  const run = ((program) =>
    Effect.runPromise(
      // SAFETY: as above, `layer` provides every service these routes ask for.
      Effect.provide(program as Effect.Effect<unknown, unknown, never>, layer),
    )) as typeof runServerProgram;
  return new Elysia({ normalize: false }).use(apiErrorPlugin).use(
    snapshotRoutesPlugin({
      runServerProgram: run,
      authorizeRequest: async () =>
        signedIn
          ? { userId: 'user-1', delegationId: 'd-1', delegationExpiresAt: Date.now() + 60_000 }
          : null,
      logger: createLogger('snapshot-routes-test'),
    }),
  );
}

function save(name: string) {
  return new Request('http://merkur.test/api/devices/box-device/snapshots', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer token' },
    body: JSON.stringify({ name }),
  });
}

describe('snapshot routes', () => {
  test('a saved snapshot answers 201 with its record', async () => {
    const app = makeApp({ save: () => Effect.succeed(SNAPSHOT) });

    const answer = await app.handle(save('before upgrade'));

    expect(answer.status).toBe(201);
    expect(await answer.json()).toEqual(SNAPSHOT);
  });

  test('too large answers 409 with the size and the room left', async () => {
    const app = makeApp({
      save: () => Effect.fail(new SnapshotTooLargeError({ bytes: 31, allowedBytes: 12 })),
    });

    const answer = await app.handle(save('huge'));

    expect(answer.status).toBe(409);
    expect(await answer.json()).toEqual({
      error: 'snapshot_too_large',
      bytes: 31,
      allowedBytes: 12,
    });
  });

  test('a taken name, a missing snapshot and a down host each have their own answer', async () => {
    const taken = makeApp({ save: () => Effect.fail(new SnapshotNameTakenError({ name: 'x' })) });
    expect(await (await taken.handle(save('x'))).json()).toEqual({
      error: 'snapshot_name_taken',
    });

    const missing = makeApp({
      remove: () => Effect.fail(new SnapshotNotFoundError({ snapshotId: 'x' })),
    });
    const deleted = await missing.handle(
      new Request('http://merkur.test/api/snapshots/xxxxxxxx', {
        method: 'DELETE',
        headers: { authorization: 'Bearer token' },
      }),
    );
    expect(deleted.status).toBe(404);

    const down = makeApp({
      save: () => Effect.fail(new BoxHostError({ operation: 'saveSnapshot', message: 'down' })),
    });
    expect((await down.handle(save('x'))).status).toBe(503);
  });

  test('a name outside the allowed characters is refused before the service runs', async () => {
    const app = makeApp({});

    for (const name of ['', ' leading', 'trailing ', 'a/b', 'x'.repeat(49)]) {
      expect((await app.handle(save(name))).status).toBeGreaterThanOrEqual(400);
    }
  });

  test('a request without a session is refused', async () => {
    const app = makeApp({}, false);

    expect((await app.handle(save('x'))).status).toBe(401);
  });
});
