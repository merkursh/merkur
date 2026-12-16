import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Effect, Layer } from 'effect';
import type { Kysely } from 'kysely';
import { DatabaseService } from '../../db/client';
import { createMigratedKyselyDatabase } from '../../db/migrate';
import type { DatabaseSchema } from '../../db/types';
import { createLogger } from '../../logger';
import type { runServerProgram } from '../../runtime';
import { insertTestSubscription } from '../../services/billing-test-fixture';
import {
  BoxHostError,
  type BoxHostService,
  BoxHostServiceTag,
  BoxHostUnconfiguredError,
} from '../../services/box-host-service';
import {
  insertTestBoxHosts,
  NO_CONNECTOR_JOBS,
  NO_STORE_CALLS,
  TEST_LINK,
  testCapacity,
} from '../../services/box-host-test-fixture';
import {
  type DeviceEventsService,
  DeviceEventsServiceTag,
} from '../../services/device-events-service';
import { type DeviceService, DeviceServiceTag } from '../../services/device-service';
import { createDeviceEventsSseLifetime } from '../sse';
import { deviceRoutesPlugin } from './device-routes';

/** A link request to each test host, the ciphertexts told apart by their filler. */
const LINKS = ['host-a', 'host-b', 'host-c'].map((hostId, index) => ({
  hostId,
  ciphertext: 'AEI'.charAt(index).repeat(2_091),
}));

let db: Kysely<DatabaseSchema>;
beforeEach(async () => {
  db = await createMigratedKyselyDatabase<DatabaseSchema>(':memory:');
  await insertTestBoxHosts(db);
  await db
    .insertInto('users')
    .values({
      id: 'user-1',
      username: 'machine-test',
      opaque_registration_record: 'A'.repeat(256),
      root_public_key: 'A'.repeat(3456),
      root_key_commitment: 'A'.repeat(86),
      root_epoch: 1,
      root_envelope_nonce: 'A'.repeat(16),
      root_envelope_ciphertext: 'A'.repeat(64),
      // Signed up now: the account is in its trial.
      created_at: Date.now(),
    })
    .execute();
});
afterEach(async () => {
  await db.destroy();
});

describe('device routes', () => {
  test('unlink preserves its box handle on host failures and deletes once the box is removed', async () => {
    // The box host client reports a box it no longer has as removed; its own
    // test pins that an exact 404 is the only refusal read that way.
    for (const failure of [
      new BoxHostError({ operation: 'remove', message: 'unreachable', status: 503 }),
      new BoxHostUnconfiguredError({ operation: 'remove', hostId: 'host-a' }),
      null,
    ]) {
      let deleted = false;
      await db
        .insertInto('boxes')
        .values({ id: 'exact-box', host_id: 'host-a', size: 'small', created_at: 0 })
        .onConflict((conflict) => conflict.column('id').doNothing())
        .execute();
      const app = deviceRoutesPlugin({
        sellsPlans: true,
        deviceEventsLifetime: createDeviceEventsSseLifetime(),
        runServerProgram: makeRunServerProgram(
          {
            ...unexpectedDeviceService(),
            resolveBox: () => Effect.succeed({ boxId: 'exact-box', ambiguousBoxId: null }),
            deleteDevice: () =>
              Effect.sync(() => {
                deleted = true;
              }),
          },
          {
            openHostIds: () => Effect.succeed(['host-a']),
            capacity: () => Effect.succeed(testCapacity(16)),
            createLinked: () => Effect.die('unexpected create'),
            start: () => Effect.die('unexpected start'),
            stop: () => Effect.die('unexpected stop'),
            saveSnapshot: () => Effect.die(new Error('unexpected saveSnapshot')),
            snapshots: () => Effect.die(new Error('unexpected snapshots')),
            removeSnapshot: () => Effect.die(new Error('unexpected removeSnapshot')),
            ...NO_CONNECTOR_JOBS,
            ...NO_STORE_CALLS,
            remove: (hostId) =>
              hostId !== 'host-a'
                ? Effect.die('removed on the wrong host')
                : failure === null
                  ? Effect.void
                  : Effect.fail(failure),
          },
        ),
        authorizeRequest: async () => ({
          userId: 'user-1',
          delegationId: 'delegation-1',
          delegationExpiresAt: Date.now() + 60000,
        }),
        logger: createLogger('device-routes-test'),
        trustedProxyHops: 0,
      });
      const response = await app.handle(
        new Request('https://merkur.test/api/devices/daemon-1', { method: 'DELETE' }),
      );
      const removed = failure === null;
      expect(response.status).toBe(removed ? 204 : 503);
      expect(deleted).toBe(removed);
      if (!removed) expect(await response.json()).toEqual({ error: 'box_host_unavailable' });
      // The box is forgotten only once its host confirmed it gone.
      const placed = await db.selectFrom('boxes').select('id').execute();
      expect(placed.length).toBe(removed ? 0 : 1);
    }
  });

  test('refuses a box name whose previous box is still queued for destruction', async () => {
    await insertTestSubscription(db, 'user-1', { extraQuarters: 36 });
    const created: string[] = [];
    const app = deviceRoutesPlugin({
      sellsPlans: true,
      deviceEventsLifetime: createDeviceEventsSseLifetime(),
      runServerProgram: makeRunServerProgram(
        {
          ...unexpectedDeviceService(),
          createLinkToken: () =>
            Effect.succeed({ token: 'A'.repeat(52), command: 'link', expiresAt: Date.now() }),
        },
        {
          openHostIds: () => Effect.succeed(['host-a']),
          capacity: () => Effect.succeed(testCapacity(16)),
          createLinked: (hostId, boxId) =>
            Effect.sync(() => {
              created.push(boxId);
              return { boxId, hostId, sealedLinkCode: 'S'.repeat(80) };
            }),
          start: () => Effect.die('unexpected start'),
          stop: () => Effect.die('unexpected stop'),
          saveSnapshot: () => Effect.die(new Error('unexpected saveSnapshot')),
          snapshots: () => Effect.die(new Error('unexpected snapshots')),
          removeSnapshot: () => Effect.die(new Error('unexpected removeSnapshot')),
          ...NO_CONNECTOR_JOBS,
          ...NO_STORE_CALLS,
          remove: () => Effect.die('unexpected remove'),
        },
      ),
      authorizeRequest: async () => ({
        userId: 'user-1',
        delegationId: 'delegation-1',
        delegationExpiresAt: Date.now() + 60_000,
      }),
      logger: createLogger('device-routes-test'),
      trustedProxyHops: 0,
    });
    const create = (boxId: string) =>
      app.handle(
        new Request('https://merkur.test/api/boxes', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            boxId,
            size: 'standard',
            snapshotId: null,
            links: LINKS,
          }),
        }),
      );
    await db
      .insertInto('box_removals')
      .values({ box_id: 'calm-harbor', requested_at: 1 })
      .execute();

    const refused = await create('calm-harbor');
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: 'box_removal_pending' });
    expect(created).toEqual([]);

    expect((await create('bright-river')).status).toBe(200);
    await db.deleteFrom('box_removals').execute();
    expect((await create('calm-harbor')).status).toBe(200);
    expect(created).toEqual(['bright-river', 'calm-harbor']);

    // A row another account kept after its box went still holds the name, so
    // no later box ever shares its ID.
    await db
      .insertInto('users')
      .values({
        id: 'user-2',
        username: 'other-account',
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
        user_id: 'user-2',
        name: 'Stale',
        platform: 'linux',
        daemon_identity_public_key: 'key',
        daemon_identity_p256_public_key: 'p256',
        identity_seal_backend: 'software',
        daemon_identity_key_commitment: 'commitment',
        daemon_binding_json: '{}',
        last_seen: 1,
        version: null,
        box_id: 'quiet-meadow',
      })
      .execute();
    const held = await create('quiet-meadow');
    expect(held.status).toBe(409);
    expect(await held.json()).toEqual({ error: 'box_name_taken' });
    expect(created).toEqual(['bright-river', 'calm-harbor']);
  });

  test('a new box goes to the open host with the most room that admits it, and records it', async () => {
    await insertTestSubscription(db, 'user-1', { extraQuarters: 36 });
    const asked: string[] = [];
    const answers = new Map<string, 'capacity' | 'down' | 'ok'>();
    let open = ['host-a', 'host-b', 'host-c'];
    // Unreserved vCPUs each host reports; a missing one cannot report at all.
    const free = new Map([
      ['host-a', 4],
      ['host-b', 20],
      ['host-c', 12],
    ]);
    const app = boxApp({
      openHostIds: () => Effect.sync(() => open),
      capacity: (hostId) =>
        Effect.suspend(() => {
          const vcpus = free.get(hostId);
          return vcpus === undefined
            ? Effect.fail(new BoxHostError({ operation: 'capacity', message: 'unreachable' }))
            : Effect.succeed(testCapacity(vcpus));
        }),
      createLinked: (hostId, boxId) =>
        Effect.suspend(() => {
          asked.push(`${hostId}:${boxId}`);
          const answer = answers.get(hostId) ?? 'ok';
          return answer === 'ok'
            ? Effect.succeed({ boxId, hostId, sealedLinkCode: 'S'.repeat(80) })
            : Effect.fail(
                new BoxHostError({
                  operation: 'createLinked',
                  message: answer === 'capacity' ? 'box_capacity' : 'unreachable',
                  status: 503,
                }),
              );
        }),
      start: () => Effect.die('unexpected start'),
      stop: () => Effect.die('unexpected stop'),
      saveSnapshot: () => Effect.die(new Error('unexpected saveSnapshot')),
      snapshots: () => Effect.die(new Error('unexpected snapshots')),
      removeSnapshot: () => Effect.die(new Error('unexpected removeSnapshot')),
      ...NO_CONNECTOR_JOBS,
      ...NO_STORE_CALLS,
      remove: () => Effect.die('unexpected remove'),
    });
    const placed = () => db.selectFrom('boxes').select(['id', 'host_id']).orderBy('id').execute();
    const queued = () => db.selectFrom('box_removals').select('box_id').execute();

    // Most room first; a refusal for capacity passes to the next.
    answers.set('host-b', 'capacity');
    expect((await createBox(app, 'amber-field')).status).toBe(200);
    expect(asked).toEqual(['host-b:amber-field', 'host-c:amber-field']);
    expect(await placed()).toEqual([{ id: 'amber-field', host_id: 'host-c' }]);

    // A host that cannot report its room is not asked.
    asked.length = 0;
    free.delete('host-b');
    answers.delete('host-b');
    expect((await createBox(app, 'aspen-row')).status).toBe(200);
    expect(asked).toEqual(['host-c:aspen-row']);
    free.set('host-b', 20);
    answers.set('host-b', 'capacity');

    // Every host full: refused, and the name is free again.
    answers.set('host-a', 'capacity');
    answers.set('host-c', 'capacity');
    const full = await createBox(app, 'birch-lane');
    expect(full.status).toBe(409);
    expect(await full.json()).toEqual({ error: 'box_capacity' });
    expect((await placed()).map((row) => row.id)).toEqual(['amber-field', 'aspen-row']);

    // A host that fails otherwise may have made the box: it is owed removal there.
    answers.set('host-c', 'down');
    expect((await createBox(app, 'cedar-hill')).status).not.toBe(200);
    expect(await placed()).toContainEqual({ id: 'cedar-hill', host_id: 'host-c' });
    expect(await queued()).toEqual([{ box_id: 'cedar-hill' }]);

    // Every host closed: nothing is asked and no box is recorded.
    open = [];
    asked.length = 0;
    const closed = await createBox(app, 'dune-path');
    expect(closed.status).toBe(503);
    expect(await closed.json()).toEqual({ error: 'box_host_unavailable' });
    expect(asked).toEqual([]);
    expect((await placed()).map((row) => row.id)).not.toContain('dune-path');
  });

  test('each host is sent only the request sealed to its own key, and named in the answer', async () => {
    await insertTestSubscription(db, 'user-1', { extraQuarters: 36 });
    const sent: string[] = [];
    const app = boxApp({
      openHostIds: () => Effect.succeed(['host-a', 'host-b', 'host-c']),
      capacity: (hostId) => Effect.succeed(testCapacity(hostId === 'host-b' ? 30 : 10)),
      createLinked: (hostId, boxId, _size, _token, ciphertext) =>
        Effect.sync(() => {
          sent.push(`${hostId}:${ciphertext.charAt(0)}`);
          return { boxId, hostId, sealedLinkCode: 'S'.repeat(80) };
        }),
      start: () => Effect.die('unexpected start'),
      stop: () => Effect.die('unexpected stop'),
      saveSnapshot: () => Effect.die(new Error('unexpected saveSnapshot')),
      snapshots: () => Effect.die(new Error('unexpected snapshots')),
      removeSnapshot: () => Effect.die(new Error('unexpected removeSnapshot')),
      ...NO_CONNECTOR_JOBS,
      ...NO_STORE_CALLS,
      remove: () => Effect.die('unexpected remove'),
    });
    const created = await createBox(app, 'elm-court');
    expect(created.status).toBe(200);
    expect(await created.json()).toEqual({
      boxId: 'elm-court',
      hostId: 'host-b',
      sealedLinkCode: 'S'.repeat(80),
    });
    expect(sent).toEqual(['host-b:E']);

    // The host with the most room has no request from the browser: it is not asked.
    sent.length = 0;
    const only = await createBox(app, 'fir-lane', [
      { hostId: 'host-c', ciphertext: 'I'.repeat(2_091) },
    ]);
    expect(only.status).toBe(200);
    expect(sent).toEqual(['host-c:I']);

    // Two requests for one host are refused before anything is asked.
    sent.length = 0;
    const twice = await createBox(app, 'gum-row', [
      { hostId: 'host-a', ciphertext: 'A'.repeat(2_091) },
      { hostId: 'host-a', ciphertext: 'E'.repeat(2_091) },
    ]);
    expect(twice.status).toBe(400);
    expect(await twice.json()).toEqual({ error: 'box_links_invalid' });
    expect(sent).toEqual([]);
  });

  test('the hosts list serves every open host with its certified link key', async () => {
    await insertTestSubscription(db, 'user-1', { extraQuarters: 36 });
    const app = boxApp({
      openHostIds: () => Effect.succeed(['host-a', 'host-c']),
      capacity: () => Effect.die('unexpected capacity'),
      createLinked: () => Effect.die('unexpected create'),
      start: () => Effect.die('unexpected start'),
      stop: () => Effect.die('unexpected stop'),
      saveSnapshot: () => Effect.die(new Error('unexpected saveSnapshot')),
      snapshots: () => Effect.die(new Error('unexpected snapshots')),
      removeSnapshot: () => Effect.die(new Error('unexpected removeSnapshot')),
      ...NO_CONNECTOR_JOBS,
      ...NO_STORE_CALLS,
      remove: () => Effect.die('unexpected remove'),
    });
    const response = await app.handle(new Request('https://merkur.test/api/boxes/hosts'));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      hosts: ['host-a', 'host-c'].map((id) => ({
        id,
        linkKey: TEST_LINK.link_key,
        linkKeySignature: TEST_LINK.link_key_signature,
      })),
    });
  });

  test('creates a bearer link token from an exact empty request body', async () => {
    const createdFor: string[] = [];
    const deviceService: DeviceService = {
      ...unexpectedDeviceService(),
      createLinkToken: (userId) =>
        Effect.sync(() => {
          createdFor.push(userId);
          return {
            token: 'A'.repeat(52),
            command: 'merkur link "https://merkur.test"',
            expiresAt: Date.now() + 60_000,
          };
        }),
    };
    const app = deviceRoutesPlugin({
      sellsPlans: true,
      deviceEventsLifetime: createDeviceEventsSseLifetime(),
      runServerProgram: makeRunServerProgram(deviceService),
      authorizeRequest: async () => ({
        userId: 'user-1',
        delegationId: 'delegation-1',
        delegationExpiresAt: Date.now() + 60_000,
      }),
      logger: createLogger('device-routes-test'),
      trustedProxyHops: 1,
    });

    const response = await app.handle(
      new Request('https://merkur.test/api/link-token', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }),
    );

    expect(response.status).toBe(200);
    expect(createdFor).toEqual(['user-1']);
    // Only the command crosses the wire; the token is inside it.
    const body = await response.json();
    expect(Object.keys(body as object)).toEqual(['command', 'expiresAt', 'machineUsage']);
    expect(body).toMatchObject({ machineUsage: { used: 0, limit: 3 } });
  });

  test('withholds the command at capacity and restores it after unlinking', async () => {
    for (let index = 0; index < 3; index++) {
      await db
        .insertInto('daemons')
        .values({
          id: `machine-${index}`,
          user_id: 'user-1',
          name: `Machine ${index}`,
          platform: 'linux',
          daemon_identity_public_key: `key-${index}`,
          daemon_identity_p256_public_key: `p256-${index}`,
          identity_seal_backend: 'software',
          daemon_identity_key_commitment: `commitment-${index}`,
          daemon_binding_json: '{}',
          last_seen: 1,
          version: null,
          box_id: null,
        })
        .execute();
    }
    let issued = 0;
    const app = deviceRoutesPlugin({
      sellsPlans: true,
      deviceEventsLifetime: createDeviceEventsSseLifetime(),
      runServerProgram: makeRunServerProgram({
        ...unexpectedDeviceService(),
        createLinkToken: () =>
          Effect.sync(() => {
            issued++;
            return {
              token: 'A'.repeat(52),
              command: 'link command',
              expiresAt: Date.now() + 60000,
            };
          }),
      }),
      authorizeRequest: async () => ({
        userId: 'user-1',
        delegationId: 'delegation-1',
        delegationExpiresAt: Date.now() + 60000,
      }),
      logger: createLogger('device-routes-test'),
      trustedProxyHops: 1,
    });
    const request = () =>
      app.handle(
        new Request('https://merkur.test/api/link-token', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        }),
      );
    const full = await request();
    expect(full.status).toBe(200);
    expect(await full.json()).toEqual({
      command: null,
      expiresAt: null,
      machineUsage: { used: 3, limit: 3 },
    });
    expect(issued).toBe(0);
    await db.deleteFrom('daemons').where('id', '=', 'machine-0').execute();
    expect(await (await request()).json()).toMatchObject({
      command: 'link command',
      machineUsage: { used: 2, limit: 3 },
    });
    expect(issued).toBe(1);
    await db.updateTable('users').set({ privileged_at: 1 }).where('id', '=', 'user-1').execute();
    expect(await (await request()).json()).toMatchObject({
      command: 'link command',
      machineUsage: { used: 2, limit: null },
    });
  });

  test('rejects non-empty link-token bodies and exposes no retired direct-link route', async () => {
    const app = deviceRoutesPlugin({
      sellsPlans: true,
      deviceEventsLifetime: createDeviceEventsSseLifetime(),
      runServerProgram: makeRunServerProgram(unexpectedDeviceService()),
      authorizeRequest: async () => ({
        userId: 'user-1',
        delegationId: 'delegation-1',
        delegationExpiresAt: Date.now() + 60_000,
      }),
      logger: createLogger('device-routes-test'),
      trustedProxyHops: 1,
    });

    const invalidBody = await app.handle(
      new Request('https://merkur.test/api/link-token', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pairingId: 'retired' }),
      }),
    );
    expect(invalidBody.status).toBe(422);

    const retiredRoute = await app.handle(
      new Request('https://merkur.test/api/devices/link', { method: 'POST' }),
    );
    expect(retiredRoute.status).toBe(404);
  });
});

function unexpectedDeviceService(): DeviceService {
  const unexpected = (name: string) =>
    Effect.die(new Error(`unexpected device service call: ${name}`));
  return {
    listDevices: () => unexpected('listDevices'),
    createLinkToken: () => unexpected('createLinkToken'),
    resolveBox: () => unexpected('resolveBox'),
    listAccountBoxes: () => unexpected('listAccountBoxes'),
    getDaemonSessionIdentity: () => unexpected('getDaemonSessionIdentity'),
    renameDevice: () => unexpected('renameDevice'),
    deleteDevice: () => unexpected('deleteDevice'),
    getDevice: () => unexpected('getDevice'),
    authenticateDaemonProof: () => unexpected('authenticateDaemonProof'),
    touchDaemon: () => unexpected('touchDaemon'),
    touchDaemonsSeen: () => unexpected('touchDaemonsSeen'),
  };
}

function makeRunServerProgram(
  deviceService: DeviceService,
  boxHost: BoxHostService = {
    openHostIds: () => Effect.succeed([]),
    capacity: () => Effect.succeed(testCapacity(16)),
    createLinked: () => Effect.die('unexpected create'),
    start: () => Effect.die('unexpected start'),
    stop: () => Effect.die('unexpected stop'),
    saveSnapshot: () => Effect.die(new Error('unexpected saveSnapshot')),
    snapshots: () => Effect.die(new Error('unexpected snapshots')),
    removeSnapshot: () => Effect.die(new Error('unexpected removeSnapshot')),
    ...NO_CONNECTOR_JOBS,
    ...NO_STORE_CALLS,
    remove: () => Effect.die('unexpected remove'),
  },
): typeof runServerProgram {
  const deviceEvents: DeviceEventsService = {
    publishDelta: () => Effect.void,
    readCursor: () => Effect.succeed({ epoch: 'feedfacefeedface', seq: 0 }),
    subscribe: () => Effect.succeed(Effect.void),
  };
  const layer = Layer.mergeAll(
    Layer.succeed(DatabaseService, db),
    Layer.succeed(DeviceServiceTag, deviceService),
    Layer.succeed(BoxHostServiceTag, boxHost),
    Layer.succeed(DeviceEventsServiceTag, deviceEvents),
  );
  return ((program) =>
    Effect.runPromise(
      Effect.provide(program as Effect.Effect<unknown, unknown, never>, layer),
    )) as typeof runServerProgram;
}

function boxApp(boxHost: BoxHostService) {
  return deviceRoutesPlugin({
    sellsPlans: true,
    deviceEventsLifetime: createDeviceEventsSseLifetime(),
    runServerProgram: makeRunServerProgram(
      {
        ...unexpectedDeviceService(),
        createLinkToken: () =>
          Effect.succeed({ token: 'A'.repeat(52), command: 'link', expiresAt: Date.now() }),
      },
      boxHost,
    ),
    authorizeRequest: async () => ({
      userId: 'user-1',
      delegationId: 'delegation-1',
      delegationExpiresAt: Date.now() + 60_000,
    }),
    logger: createLogger('device-routes-test'),
    trustedProxyHops: 0,
  });
}

function createBox(
  app: ReturnType<typeof boxApp>,
  boxId: string,
  links: readonly { readonly hostId: string; readonly ciphertext: string }[] = LINKS,
) {
  return app.handle(
    new Request('https://merkur.test/api/boxes', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        boxId,
        size: 'standard',
        snapshotId: null,
        links,
      }),
    }),
  );
}
