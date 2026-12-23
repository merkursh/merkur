import { beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import type { Kysely } from 'kysely';

import { DatabaseService } from '../db/client';
import { createMigratedKyselyDatabase } from '../db/migrate';
import type { DatabaseSchema } from '../db/types';
import type { Logger } from '../logger';
import { recordingMail, type SentMail } from './auth-service-fixture';
import {
  endLapsedAccessEffect,
  notifyRefundsEffect,
  sweepLapsedPlansEffect,
} from './billing-lapse';
import { type BillingService, BillingServiceTag } from './billing-service';
import { insertTestSubscription } from './billing-test-fixture';
import { BoxHostError, type BoxHostService, BoxHostServiceTag } from './box-host-service';
import { insertTestBoxHosts, NO_CONNECTOR_JOBS, NO_STORE_CALLS } from './box-host-test-fixture';
import { type DeviceService, DeviceServiceTag } from './device-service';
import { PaddleError } from './paddle-client';
import { type SessionService, SessionServiceTag } from './session-service';
import { createFakeDeviceService } from './session-test-fixture';

const DAY = 86_400_000;
const logger: Logger = { info() {}, warn() {}, error() {} };

let db: Kysely<DatabaseSchema>;
let stopped: string[];
let refuseStop: Set<string>;
let deleted: string[];
let mail: SentMail[];
/** What Paddle answers when asked whether the plan ended. */
let paddleSays: 'canceled' | 'active' | 'down';
let asked: string[];

beforeEach(async () => {
  db = await createMigratedKyselyDatabase<DatabaseSchema>(':memory:');
  await insertTestBoxHosts(db);
  stopped = [];
  refuseStop = new Set();
  deleted = [];
  mail = [];
  paddleSays = 'canceled';
  asked = [];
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
  await insertTestSubscription(db, 'alice', { extraQuarters: 4 });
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

/** The server's record says the plan ended; Paddle has the last word (`paddleSays`). */
async function lapse(): Promise<void> {
  await db
    .updateTable('subscriptions')
    .set({ status: 'canceled', ended_at: Date.now() - DAY })
    .execute();
}

function sweep() {
  const unexpected = () => Effect.die(new Error('unexpected box host call'));
  const boxHost: BoxHostService = {
    openHostIds: unexpected,
    capacity: unexpected,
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
    ...NO_STORE_CALLS,
  };
  const devices: DeviceService = {
    ...createFakeDeviceService(null),
    deleteDevice: (_userId, deviceId) =>
      Effect.promise(async () => {
        deleted.push(deviceId);
        await db.deleteFrom('daemons').where('id', '=', deviceId).execute();
      }),
  };
  const unused = () => Effect.die(new Error('unexpected billing call'));
  const billing: BillingService = {
    read: unused,
    checkout: unused,
    changePlan: unused,
    setExtraQuarters: unused,
    setExtraMachines: unused,
    portal: unused,
    refund: unused,
    cancelAtPeriodEnd: unused,
    confirmEnded: (userId) => {
      asked.push(userId);
      if (paddleSays === 'down') {
        return Effect.fail(
          new PaddleError({
            operation: 'get-subscription',
            status: 503,
            code: null,
            message: 'down',
          }),
        );
      }
      // As the real one stores Paddle's answer: a plan still running is not ended.
      return Effect.promise(async () => {
        if (paddleSays === 'active') {
          await db
            .updateTable('subscriptions')
            .set({ status: 'active', ended_at: null })
            .where('user_id', '=', userId)
            .execute();
        }
        return paddleSays === 'canceled';
      });
    },
    verify: () => false,
    notify: unused,
    drainCancellations: unused,
    followRefunds: unused,
    expireCheckouts: unused,
    clientToken: null,
    offer: () => Effect.die(new Error('unexpected offer')),
  };
  return Effect.runPromise(
    sweepLapsedPlansEffect(logger, recordingMail(mail)).pipe(
      Effect.provideService(DatabaseService, db),
      Effect.provideService(BillingServiceTag, billing),
      Effect.provideService(BoxHostServiceTag, boxHost),
      Effect.provideService(DeviceServiceTag, devices),
    ),
  );
}

const queuedBoxes = async () =>
  (
    await db.selectFrom('box_removals').select(['box_id', 'reason']).orderBy('box_id').execute()
  ).map((row) => `${row.box_id}:${row.reason}`);

const queuedSnapshots = async () =>
  (
    await db
      .selectFrom('snapshot_removals')
      .select(['snapshot_id', 'reason'])
      .orderBy('snapshot_id')
      .execute()
  ).map((row) => `${row.snapshot_id}:${row.reason}`);

const snapshotIds = async () =>
  (await db.selectFrom('box_snapshots').select('id').orderBy('id').execute()).map((row) => row.id);

/** Opens a transfer for alice, as `DataRequestService.request` does. */
const requestTransfer = () =>
  db
    .updateTable('users')
    .set({ data_requested_at: 1, transition_ends_at: Date.now() + DAY })
    .where('id', '=', 'alice')
    .execute();

describe('a plan that ends', () => {
  test('a live plan, or an operator account, is never swept', async () => {
    await sweep();
    await db.updateTable('users').set({ privileged_at: 1 }).execute();
    await lapse();
    await sweep();
    expect([stopped, deleted, asked, await queuedBoxes()]).toEqual([[], [], [], []]);
  });

  test('stops every box once, and again only after a stop the host refused', async () => {
    await lapse();
    paddleSays = 'active';
    refuseStop.add('box-2');
    await sweep();
    expect(stopped).toEqual(['box-1']);
    refuseStop.clear();
    await db.updateTable('subscriptions').set({ status: 'canceled', ended_at: 1 }).execute();
    await sweep();
    expect(stopped).toEqual(['box-1', 'box-1', 'box-2']);
  });

  test("boxes beyond a live plan's pools are stopped, and stopped anew after they fit", async () => {
    // Two Standard boxes in two pools fit; one pool does not hold them.
    await sweep();
    expect(stopped).toEqual([]);
    await db.updateTable('subscriptions').set({ extra_quarters: 0 }).execute();
    await sweep();
    await sweep();
    expect(stopped).toEqual(['box-1', 'box-2']);
    // A plan still paid for keeps its boxes: nothing is removed, and Paddle is not asked.
    expect([await queuedBoxes(), asked]).toEqual([[], []]);
    await db.updateTable('subscriptions').set({ extra_quarters: 4 }).execute();
    await sweep();
    expect(
      (await db.selectFrom('subscriptions').select('boxes_stopped_at').executeTakeFirst())
        ?.boxes_stopped_at,
    ).toBeNull();
    await db.updateTable('subscriptions').set({ extra_quarters: 0 }).execute();
    await sweep();
    expect(stopped).toHaveLength(4);
  });

  test('an unpaid renewal stops the boxes and tells the owner once, deleting nothing', async () => {
    await db
      .updateTable('subscriptions')
      .set({ status: 'past_due', period_ends_at: 5 * DAY })
      .execute();
    await sweep();
    await sweep();
    expect(stopped).toEqual(['box-1', 'box-2']);
    expect([deleted, asked, await queuedBoxes(), await snapshotIds()]).toEqual([
      [],
      [],
      [],
      ['snapshotone'],
    ]);
    expect(mail.map((sent) => [sent.kind, sent.to])).toEqual([
      ['payment-failed', 'alice@example.test'],
    ]);
    // Paid: the boxes may run again.
    await db.updateTable('subscriptions').set({ status: 'active' }).execute();
    await sweep();
    expect(
      (await db.selectFrom('subscriptions').select('boxes_stopped_at').executeTakeFirst())
        ?.boxes_stopped_at,
    ).toBeNull();
  });

  test('deletes every box and snapshot once Paddle confirms the end, keeping nothing', async () => {
    await lapse();
    await sweep();
    expect(stopped).toEqual(['box-1', 'box-2']);
    await sweep();
    expect(asked).toEqual(['alice']);
    expect(deleted).toEqual(['box-1-daemon', 'box-2-daemon']);
    expect(await queuedBoxes()).toEqual(['box-1:lapse', 'box-2:lapse']);
    expect(await queuedSnapshots()).toEqual(['snapshotone:lapse']);
    expect(await snapshotIds()).toEqual([]);
    // Nothing is sent after the end.
    expect(mail).toEqual([]);
    // Done once: the queued boxes are the drain's now, and Paddle is not asked again.
    await sweep();
    expect(asked).toEqual(['alice']);
  });

  test('deletes nothing while Paddle says the plan still runs, or cannot be asked', async () => {
    await lapse();
    await sweep();
    paddleSays = 'down';
    await sweep();
    expect(asked).toEqual(['alice']);
    paddleSays = 'active';
    await sweep();
    expect(asked).toEqual(['alice', 'alice']);
    expect([deleted, await queuedBoxes(), await snapshotIds()]).toEqual([[], [], ['snapshotone']]);
    // Stored as running, so the next pass does not ask again.
    await sweep();
    expect(asked).toHaveLength(2);
  });

  test("an open transfer's boxes and snapshots wait for their exports, and only those", async () => {
    await requestTransfer();
    await lapse();
    await sweep();
    await sweep();
    expect([deleted, await queuedBoxes(), await snapshotIds()]).toEqual([[], [], ['snapshotone']]);
    // Paddle is not asked while the exports are what everything waits on.
    expect(asked).toEqual([]);

    // Each box saved for the transfer, and every snapshot's export ready.
    for (const box of ['box-1', 'box-2']) {
      await db
        .insertInto('box_snapshots')
        .values({
          id: `final${box.replace('-', '')}`,
          user_id: 'alice',
          host_id: 'host-a',
          name: `${box}, for export`,
          box_size: 'standard',
          bytes: 1,
          source_box_id: box,
          created_at: 2,
          stored_at: 3,
          base_guid: '1111',
          final: 1,
          expires_at: 1,
        })
        .execute();
    }
    for (const id of await snapshotIds()) {
      await db
        .insertInto('data_exports')
        .values({
          id: `export${id}`,
          user_id: 'alice',
          snapshot_id: id,
          name: id,
          host_id: 'host-a',
          requested_at: 3,
          ready_at: 4,
        })
        .execute();
    }
    await sweep();
    expect(await queuedBoxes()).toEqual(['box-1:lapse', 'box-2:lapse']);
    expect(await snapshotIds()).toEqual([]);
    // The exports stay until the retrieval period ends.
    expect(await db.selectFrom('data_exports').select('id').execute()).toHaveLength(3);
  });

  test('tells an account with boxes once that its plan ends and they are deleted then', async () => {
    const cancelAt = Date.now() + 10 * DAY;
    await db.updateTable('subscriptions').set({ cancel_at: cancelAt }).execute();
    await sweep();
    await sweep();
    expect(mail.map((sent) => [sent.kind, sent.idempotencyKey])).toEqual([
      ['plan-ending', `alice:plan-ending:${cancelAt}`],
    ]);
    // A new date is told again.
    await db
      .updateTable('subscriptions')
      .set({ cancel_at: cancelAt + DAY })
      .execute();
    await sweep();
    expect(mail).toHaveLength(2);
  });

  test('an account with nothing to delete is not told', async () => {
    await db.deleteFrom('daemons').execute();
    await db.deleteFrom('boxes').execute();
    await db.deleteFrom('box_snapshots').execute();
    await db
      .updateTable('subscriptions')
      .set({ cancel_at: Date.now() + DAY })
      .execute();
    await sweep();
    expect(mail).toEqual([]);
  });

  test('a snapshot saved for a transfer goes at its day once nothing holds it', async () => {
    await db
      .updateTable('box_snapshots')
      .set({ final: 1, expires_at: Date.now() - 1 })
      .where('id', '=', 'snapshotone')
      .execute();
    await requestTransfer();
    await sweep();
    expect(await snapshotIds()).toEqual(['snapshotone']);

    await db.updateTable('users').set({ data_requested_at: null }).execute();
    await sweep();
    expect(await snapshotIds()).toEqual([]);
  });
});

describe('access ending', () => {
  /** Runs the sweep once on a server that sells plans; returns the accounts it revoked. */
  async function endAccess(sellsPlans = true): Promise<string[]> {
    const revoked: string[] = [];
    const unexpected = () => Effect.die(new Error('unexpected session call'));
    const sessions: SessionService = {
      request: unexpected,
      resume: unexpected,
      stun: unexpected,
      renew: unexpected,
      cancel: unexpected,
      revokeAll: (userId) => Effect.sync(() => void revoked.push(userId)),
    };
    await Effect.runPromise(
      endLapsedAccessEffect(logger, sellsPlans).pipe(
        Effect.provideService(DatabaseService, db),
        Effect.provideService(SessionServiceTag, sessions),
      ),
    );
    return revoked;
  }
  const endedAt = async () =>
    (await db.selectFrom('users').select('access_ended_at').executeTakeFirstOrThrow())
      .access_ended_at;

  test("an account's sessions are revoked once when its plan and trial are gone, and again after a return", async () => {
    // A paid plan keeps them.
    expect(await endAccess()).toEqual([]);
    await db.updateTable('subscriptions').set({ status: 'canceled' }).execute();
    // Signed up long ago, its trial is over too: revoked, then left alone.
    expect(await endAccess()).toEqual(['alice']);
    expect(await endedAt()).not.toBeNull();
    expect(await endAccess()).toEqual([]);
    // Paid again, it is cleared, and its next ending revokes anew.
    await db.updateTable('subscriptions').set({ status: 'active' }).execute();
    expect(await endAccess()).toEqual([]);
    expect(await endedAt()).toBeNull();
    await db.updateTable('subscriptions').set({ status: 'canceled' }).execute();
    expect(await endAccess()).toEqual(['alice']);
  });

  test('a trial keeps its sessions; an operator account and a server that sells nothing never revoke', async () => {
    await db.updateTable('subscriptions').set({ status: 'canceled' }).execute();
    await db.updateTable('users').set({ created_at: Date.now() }).execute();
    expect(await endAccess()).toEqual([]);
    // A new account through a mailbox that already had its trial has none.
    await db.updateTable('users').set({ trial_spent: 1 }).execute();
    expect(await endAccess()).toEqual(['alice']);
    // On a server that sells nothing even that account keeps its sessions.
    await db.updateTable('users').set({ access_ended_at: null }).execute();
    expect(await endAccess(false)).toEqual([]);
    await db.updateTable('users').set({ created_at: 1, privileged_at: 1 }).execute();
    expect(await endAccess()).toEqual([]);
    await db.updateTable('users').set({ privileged_at: null }).execute();
    expect(await endAccess(false)).toEqual([]);
  });
});

describe('refund emails', () => {
  const notify = () =>
    Effect.runPromise(
      notifyRefundsEffect(logger, recordingMail(mail)).pipe(
        Effect.provideService(DatabaseService, db),
      ),
    );
  const stand = (status: string | null) =>
    db.updateTable('billing_refunds').set({ status }).execute();

  test("an account is emailed once per answer from Paddle, and not before Paddle's first", async () => {
    await db
      .insertInto('billing_refunds')
      .values({
        user_id: 'alice',
        customer_id: 'ctm_1',
        card: null,
        subscription_id: 'sub_1',
        refunded_at: 1,
        transaction_id: 'txn_1',
        adjustment_id: 'adj_1',
        amount: 1000,
        currency: 'EUR',
      })
      .execute();
    await notify();
    expect(mail).toEqual([]);
    await stand('pending');
    await notify();
    await notify();
    await stand('approved');
    await notify();
    await notify();
    expect(mail.map(({ kind, to }) => [kind, to])).toEqual([
      ['refund-pending', 'alice@example.test'],
      ['refund-approved', 'alice@example.test'],
    ]);
    await stand('refused');
    await notify();
    expect(mail.at(-1)?.kind).toBe('refund-refused');
  });
});
