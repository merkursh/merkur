import { beforeEach, describe, expect, test } from 'bun:test';
import { Effect, Result } from 'effect';
import type { Kysely } from 'kysely';

import { DatabaseService } from '../db/client';
import { createMigratedKyselyDatabase } from '../db/migrate';
import type { DatabaseSchema } from '../db/types';
import type { Logger } from '../logger';
import { type BillingService, BillingServiceTag } from './billing-service';
import { insertTestSubscription } from './billing-test-fixture';
import { type BoxHostService, BoxHostServiceTag, type HostExportState } from './box-host-service';
import { insertTestBoxHosts, NO_CONNECTOR_JOBS, NO_STORE_CALLS } from './box-host-test-fixture';
import { RETRIEVAL_MS, sourcesHeldSql, TRANSITION_MS } from './data-hold';
import {
  createDataRequestService,
  type DataRequestService,
  issueTicket,
  maintainDataRequestsEffect,
  readTicket,
  setInfeasibleTransition,
} from './data-request-service';
import { PaddleError } from './paddle-client';

const KEY = 'test-ticket-key';
const DAY = 86_400_000;

let db: Kysely<DatabaseSchema>;
let host: FakeHost;
let service: DataRequestService;
let endedPlans: string[];
let logs: string[];

interface FakeHost {
  readonly service: BoxHostService;
  /** What each export's next start answers. */
  readonly states: Map<string, HostExportState>;
  readonly started: string[];
  readonly saves: string[];
  readonly removedExports: string[];
}

function fakeHost(): FakeHost {
  const states = new Map<string, HostExportState>();
  const started: string[] = [];
  const saves: string[] = [];
  const removedExports: string[] = [];
  const unexpected = () => Effect.die(new Error('unexpected box host call'));
  return {
    states,
    started,
    saves,
    removedExports,
    service: {
      openHostIds: unexpected,
      freeVcpus: unexpected,
      createLinked: unexpected,
      start: unexpected,
      stop: unexpected,
      remove: unexpected,
      snapshots: unexpected,
      removeSnapshot: unexpected,
      saveSnapshot: (_hostId, boxId, snapshotId) =>
        Effect.sync(() => {
          saves.push(boxId);
          return { id: snapshotId, size: 'standard' as const, bytes: 9, base: null };
        }),
      ...NO_CONNECTOR_JOBS,
      ...NO_STORE_CALLS,
      startExport: (_hostId, exportId) =>
        Effect.sync(() => {
          started.push(exportId);
          return states.get(exportId) ?? { state: 'preparing' as const };
        }),
      removeExport: (_hostId, exportId) => Effect.sync(() => void removedExports.push(exportId)),
    },
  };
}

beforeEach(async () => {
  db = await createMigratedKyselyDatabase<DatabaseSchema>(':memory:');
  await insertTestBoxHosts(db);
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
  await insertTestSubscription(db, 'alice', { extraQuarters: 0 });
  await db
    .insertInto('boxes')
    .values({ id: 'box-1', host_id: 'host-a', user_id: 'alice', size: 'standard', created_at: 0 })
    .execute();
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
  host = fakeHost();
  endedPlans = [];
  logs = [];
  service = createDataRequestService(db, host.service, {
    ticketKey: KEY,
    endPlan: (userId) => Effect.sync(() => void endedPlans.push(userId)),
  });
});

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
const code = async (
  effect: Effect.Effect<unknown, { readonly _tag: string; readonly code?: string }>,
) => {
  const result = await Effect.runPromise(Effect.result(effect));
  return Result.isSuccess(result) ? 'ok' : (result.failure.code ?? result.failure._tag);
};

function maintain(paddleRefuses = false) {
  const push = (message: string) => void logs.push(message);
  const logger: Logger = { info: push, warn: push, error: push };
  const billing: Pick<BillingService, 'cancelAtPeriodEnd'> = {
    cancelAtPeriodEnd: (userId) =>
      paddleRefuses
        ? Effect.fail(
            new PaddleError({ operation: 'cancel', status: 503, code: null, message: 'down' }),
          )
        : Effect.sync(() => void endedPlans.push(userId)),
  };
  return run(
    maintainDataRequestsEffect(logger).pipe(
      Effect.provideService(DatabaseService, db),
      Effect.provideService(BoxHostServiceTag, host.service),
      // SAFETY: the pass reaches billing only to end a plan.
      Effect.provideService(BillingServiceTag, billing as BillingService),
    ),
  );
}

/** The account's last export to be ready, as the pass recorded it. */
const lastReady = async () =>
  (
    await db
      .selectFrom('data_exports')
      .select((eb) => eb.fn.max('ready_at').as('at'))
      .executeTakeFirstOrThrow()
  ).at ?? 0;

/** Passes until every box is saved and every export ready. */
async function prepareAll() {
  await maintain();
  await storeAll();
  await maintain();
  for (const id of host.started) host.states.set(id, { state: 'ready', bytes: 42 });
  await maintain();
}

/** The host has copied every snapshot the pass saved off itself. */
const storeAll = () =>
  db
    .updateTable('box_snapshots')
    .set({ stored_at: Date.now(), base_guid: '1111' })
    .where('stored_at', 'is', null)
    .execute();

describe('download tickets', () => {
  test('open one export for one account until they expire, and nothing else', () => {
    const ticket = issueTicket(KEY, 'alice', 'exportone', 1_000);
    expect(readTicket(KEY, 'exportone', ticket, 1_001)).toBe('alice');
    expect(readTicket(KEY, 'exporttwo', ticket, 1_001)).toBeNull();
    expect(readTicket('another-key', 'exportone', ticket, 1_001)).toBeNull();
    expect(readTicket(KEY, 'exportone', ticket, 1_000 + 10 * 60 * 1_000)).toBeNull();
    const [expires, , mac] = ticket.split('.');
    const forged = `${expires}.${Buffer.from('bob').toString('base64url')}.${mac}`;
    expect(readTicket(KEY, 'exportone', forged, 1_001)).toBeNull();
    expect(readTicket(KEY, 'exportone', 'garbage', 1_001)).toBeNull();
  });
});

describe('a data transfer', () => {
  test('holds the data from the request, never over a deletion the root key signed', async () => {
    // A request racing the deletion's revocation finds it scheduled and changes nothing.
    await db
      .updateTable('users')
      .set({ deletion_scheduled_at: Date.now() + DAY })
      .execute();
    expect(await code(service.request('alice'))).toBe('already_requested');
    await db.updateTable('users').set({ deletion_scheduled_at: null }).execute();

    const status = await run(service.request('alice'));
    expect(status.transitionEndsAt).toBe((status.requestedAt ?? 0) + TRANSITION_MS);
    expect(status.retrievalEndsAt).toBeNull();
    expect(await code(service.request('alice'))).toBe('already_requested');
  });

  test('the owner may extend the transition once, to any later day', async () => {
    const status = await run(service.request('alice'));
    const ends = status.transitionEndsAt ?? 0;
    expect(await code(service.extend('alice', ends - 1))).toBe('extension_invalid');
    // Past the seven months an operator may set: the period is the owner's to choose.
    const extended = await run(service.extend('alice', ends + 300 * DAY));
    expect([extended.transitionEndsAt, extended.transitionExtended]).toEqual([
      ends + 300 * DAY,
      true,
    ]);
    expect(await code(service.extend('alice', ends + 400 * DAY))).toBe('extension_used');
  });

  test("an operator's alternative period never shortens the owner's extension", async () => {
    const status = await run(service.request('alice'));
    const requestedAt = status.requestedAt ?? 0;
    await run(service.extend('alice', requestedAt + 200 * DAY));
    const set = await run(setInfeasibleTransition(db, 'alice', requestedAt + 90 * DAY, 'reason'));
    expect(set.until).toBe(requestedAt + 200 * DAY);
    const after = await run(service.status('alice'));
    expect([after.transitionEndsAt, after.infeasibleReason]).toEqual([
      requestedAt + 200 * DAY,
      'reason',
    ]);
  });

  test('saves each box, prepares every snapshot, and ends the transition at its deadline', async () => {
    await run(service.request('alice'));
    await maintain();
    expect(host.saves).toEqual(['box-1']);
    // The stored snapshot starts at once; the box's own copy waits until it is stored.
    expect(host.started).toHaveLength(1);
    expect((await run(service.status('alice'))).retrievalEndsAt).toBeNull();

    await storeAll();
    await maintain();
    expect(host.saves).toHaveLength(1);
    expect(host.started).toHaveLength(3);
    for (const id of host.started) host.states.set(id, { state: 'ready', bytes: 42 });
    await maintain();

    const status = await run(service.status('alice'));
    expect(status.items.map((item) => [item.state, item.bytes])).toEqual([
      ['ready', 42],
      ['ready', 42],
    ]);
    // Ready is not the end: the owner keeps their extension until the deadline.
    expect(status.retrievalEndsAt).toBeNull();

    // Ready before the deadline: the retrieval period runs from the deadline.
    const deadline = Date.now() - 1;
    await db
      .updateTable('data_exports')
      .set({ ready_at: deadline - DAY })
      .execute();
    await db.updateTable('users').set({ transition_ends_at: deadline }).execute();
    await maintain();
    expect((await run(service.status('alice'))).retrievalEndsAt).toBe(deadline + RETRIEVAL_MS);
  });

  test('the retrieval period waits for the last file, however late, and the sources wait with it', async () => {
    await run(service.request('alice'));
    await maintain();
    // The transition and the plan ended long ago, and nothing is ready yet.
    await db
      .updateTable('users')
      .set({ transition_ends_at: Date.now() - 40 * DAY })
      .execute();
    await db
      .updateTable('subscriptions')
      .set({ status: 'canceled', ended_at: Date.now() - 40 * DAY })
      .execute();
    await maintain();
    const held = () =>
      db
        .selectNoFrom(sourcesHeldSql('alice', Date.now()).as('held'))
        .executeTakeFirstOrThrow()
        .then((row) => Boolean(row.held));
    expect((await run(service.status('alice'))).retrievalEndsAt).toBeNull();
    expect(await held()).toBe(true);
    expect(await code(service.extend('alice', Date.now() + DAY))).toBe('transition_over');

    await prepareAll();
    const status = await run(service.status('alice'));
    expect(status.retrievalEndsAt).toBe((await lastReady()) + RETRIEVAL_MS);
    expect(status.retrievalEndsAt ?? 0).toBeGreaterThan(Date.now() + RETRIEVAL_MS - DAY);
    expect(await held()).toBe(false);
  });

  test('a ready export downloads with a ticket only its owner is given', async () => {
    await run(service.request('alice'));
    await maintain();
    const [exportId = ''] = host.started;
    expect(await code(service.ticket('alice', exportId))).toBe('DataExportNotFoundError');
    host.states.set(exportId, { state: 'ready', bytes: 42 });
    await maintain();
    expect(await code(service.ticket('bob', exportId))).toBe('DataExportNotFoundError');
    expect(await run(service.ticket('alice', exportId))).toMatch(/^\d+\.[\w-]+\.[\w-]+$/);
  });

  test('alerts the operator when exports stall past five days, even past the deadline', async () => {
    await run(service.request('alice'));
    await db
      .updateTable('users')
      .set({ data_requested_at: Date.now() - 6 * DAY })
      .execute();
    await maintain();
    expect(logs).toContain('data_request_overdue');

    logs.length = 0;
    await db
      .updateTable('users')
      .set({ transition_ends_at: Date.now() - DAY })
      .execute();
    await maintain();
    await maintain();
    expect(logs.filter((line) => line === 'data_request_overdue')).toHaveLength(2);
  });

  test('a confirmed switch ends the transition and the plan, and the downloads stay 30 days', async () => {
    await run(service.request('alice'));
    await maintain();
    const before = Date.now();
    await run(service.complete('alice'));
    expect(endedPlans).toEqual(['alice']);
    const status = await run(service.status('alice'));
    expect(status.completedAt).toBeGreaterThanOrEqual(before);
    expect(status.transitionEndsAt).toBe(status.completedAt);
    // The retrieval period starts once every file is ready.
    expect(status.retrievalEndsAt).toBeNull();
    expect(await code(service.extend('alice', Date.now() + DAY))).toBe('transition_over');
    await prepareAll();
    expect((await run(service.status('alice'))).retrievalEndsAt).toBe(
      Math.max(status.completedAt ?? 0, await lastReady()) + RETRIEVAL_MS,
    );
    const exportIds = (await db.selectFrom('data_exports').select('id').execute())
      .map((row) => row.id)
      .sort();

    // Still held: nothing is erased before the retrieval period ends.
    await maintain();
    expect(host.removedExports).toEqual([]);
    expect((await run(service.status('alice'))).requestedAt).not.toBeNull();
    // A second word changes nothing.
    await run(service.complete('alice'));
    expect(endedPlans).toEqual(['alice']);

    await db
      .updateTable('users')
      .set({ retrieval_ends_at: Date.now() - 1 })
      .execute();
    await maintain();
    expect(await db.selectFrom('data_exports').select('id').execute()).toEqual([]);
    expect([...host.removedExports].sort()).toEqual(exportIds);
    expect((await run(service.status('alice'))).requestedAt).toBeNull();
  });

  test('a switch Paddle would not end the plan for is not recorded, and is asked again', async () => {
    await run(service.request('alice'));
    const refusing = createDataRequestService(db, host.service, {
      ticketKey: KEY,
      endPlan: () => Effect.fail(new Error('paddle refused')),
    });
    expect(await code(refusing.complete('alice'))).toBe('InfrastructureError');
    const status = await run(service.status('alice'));
    expect([status.completedAt, status.retrievalEndsAt]).toEqual([null, null]);
  });

  test('a transfer is requested only while the plan runs', async () => {
    await db.updateTable('subscriptions').set({ status: 'canceled', ended_at: 1 }).execute();
    expect(await code(service.request('alice'))).toBe('no_plan');
    await db.deleteFrom('subscriptions').execute();
    expect(await code(service.request('alice'))).toBe('no_plan');
    expect((await run(service.status('alice'))).requestedAt).toBeNull();
  });

  test("the plan's end ends the transition, and the retrieval period runs from it once ready", async () => {
    const status = await run(service.request('alice'));
    await run(service.extend('alice', (status.transitionEndsAt ?? 0) + 60 * DAY));
    await prepareAll();
    await db.updateTable('data_exports').set({ ready_at: 1 }).execute();
    const endedAt = Date.now() - 1;
    await db.updateTable('subscriptions').set({ status: 'canceled', ended_at: endedAt }).execute();
    await maintain();
    const after = await run(service.status('alice'));
    expect([after.transitionEndsAt, after.retrievalEndsAt]).toEqual([
      endedAt,
      endedAt + RETRIEVAL_MS,
    ]);
  });

  test('the files go when the retrieval period ends, even while Paddle refuses the plan end', async () => {
    await run(service.request('alice'));
    await maintain();
    const [exportId = ''] = host.started;
    await db
      .updateTable('users')
      .set({ retrieval_ends_at: Date.now() - 1 })
      .execute();
    await maintain(true);
    expect(host.removedExports).toEqual([exportId]);
    expect(await db.selectFrom('data_exports').select('id').execute()).toEqual([]);
    // The request stays open until the plan end is through, and is asked again.
    expect(logs).toContain('data_request_plan_end_failed');
    expect((await run(service.status('alice'))).requestedAt).not.toBeNull();
    await maintain();
    expect(endedPlans).toEqual(['alice']);
    expect((await run(service.status('alice'))).requestedAt).toBeNull();
  });

  test('the account document lists what the account holds, not what is sealed', async () => {
    const document = await run(service.accountExport('alice'));
    expect(document.account.username).toBe('alice@example.test');
    expect(document.boxes.map((box) => box.id)).toEqual(['box-1']);
    expect(document.snapshots.map((snapshot) => snapshot.name)).toEqual(['before upgrade']);
    expect(document.plan?.plan).toBe('ultra');
  });
});
