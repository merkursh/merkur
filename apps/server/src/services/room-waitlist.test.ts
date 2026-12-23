import { beforeEach, describe, expect, test } from 'bun:test';
import { Effect, Result } from 'effect';
import type { Kysely } from 'kysely';

import { createMigratedKyselyDatabase } from '../db/migrate';
import type { DatabaseSchema } from '../db/types';
import { createLogger } from '../logger';
import { insertTestSubscription } from './billing-test-fixture';
import { BoxHostError, type BoxHostService } from './box-host-service';
import { insertTestBoxHosts, testCapacity } from './box-host-test-fixture';
import { roomForSale } from './box-room';
import { infrastructureError } from './errors';
import type { MailSender } from './mail-sender';
import {
  createRoomWaitlistService,
  type RoomWaitlistService,
  WAITLIST_CODE_MAX_ATTEMPTS,
  WAITLIST_CODE_TTL_MS,
  WAITLIST_HOLD_MS,
  WaitlistError,
} from './room-waitlist';

let db: Kysely<DatabaseSchema>;
let waitlist: RoomWaitlistService;
/** Quarter pools the one open host holds, or `down` for a host that cannot answer. */
let hostRoom: number | 'down';
/** What the list mailed, in order. */
let codes: { to: string; code: string; quarters: number; site: string }[];
let mailed: { to: string; quarters: number; heldUntil: number; idempotencyKey: string }[];
/** Addresses whose next room-back mail fails, once. */
let refuse: Set<string>;

const unexpected = () => Effect.die(new Error('unexpected mail'));

const mail: MailSender = {
  sendInactivityNotice: unexpected,
  sendSignUpCode: unexpected,
  sendAlreadyRegistered: unexpected,
  sendPasswordResetCode: unexpected,
  sendPasswordResetNoAccount: unexpected,
  sendPasswordWasReset: unexpected,
  sendPlanEndingNotice: unexpected,
  sendPaymentFailedNotice: unexpected,
  sendRefundNotice: unexpected,
  sendTransitionExtended: unexpected,
  sendWaitlistCode: ({ to, code, quarters, site }) =>
    Effect.sync(() => {
      codes.push({ to, code, quarters, site });
    }),
  sendRoomBack: ({ to, quarters, heldUntil, idempotencyKey }) =>
    refuse.delete(to)
      ? Effect.fail(infrastructureError('mail', 'send-room-back')(new Error('refused')))
      : Effect.sync(() => {
          mailed.push({ to, quarters, heldUntil, idempotencyKey });
        }),
};

const boxHosts: Pick<BoxHostService, 'openHostIds' | 'capacity'> = {
  openHostIds: () => Effect.succeed(['host-a']),
  capacity: () =>
    Effect.suspend(() =>
      hostRoom === 'down'
        ? Effect.fail(new BoxHostError({ operation: 'capacity', message: 'down' }))
        : Effect.succeed(testCapacity(hostRoom)),
    ),
};

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

async function addUser(id: string, username: string): Promise<void> {
  await db
    .insertInto('users')
    .values({
      id,
      username,
      opaque_registration_record: 'record',
      root_public_key: 'root-public-key',
      root_key_commitment: `${id}-commitment`,
      root_epoch: 1,
      root_envelope_nonce: 'nonce',
      root_envelope_ciphertext: 'ciphertext',
      created_at: 1,
    })
    .execute();
}

const places = () =>
  db
    .selectFrom('room_waitlist')
    .select(['address', 'user_id', 'quarters'])
    .orderBy('joined_at')
    .orderBy('address')
    .execute();

/** Addresses whose room is held for them, in address order. */
const held = async () =>
  (
    await db
      .selectFrom('room_waitlist')
      .select('address')
      .where('held_until', 'is not', null)
      .orderBy('address')
      .execute()
  ).map(({ address }) => address);

/** Ends the hold of `address`'s place, as a day passing would. */
async function endHold(address: string): Promise<void> {
  await db
    .updateTable('room_waitlist')
    .set({ held_until: 1 })
    .where('address', '=', address)
    .execute();
}

/** Joins `address` from the website with the code it was mailed. */
async function confirmVisitor(address: string, room: 1 | 4): Promise<void> {
  await run(waitlist.requestCode(address, room));
  const sent = codes.at(-1);
  if (sent === undefined) throw new Error('no code mailed');
  await run(waitlist.confirm(address, sent.code));
}

async function refusal(effect: Effect.Effect<unknown, unknown>): Promise<string> {
  const result = await run(Effect.result(effect));
  if (Result.isSuccess(result)) return 'succeeded';
  return result.failure instanceof WaitlistError ? result.failure.code : 'other';
}

beforeEach(async () => {
  db = await createMigratedKyselyDatabase<DatabaseSchema>(':memory:');
  await insertTestBoxHosts(db, ['host-a']);
  await addUser('alice', 'alice@example.com');
  await addUser('bob', 'bob@example.com');
  hostRoom = 0;
  codes = [];
  mailed = [];
  refuse = new Set();
  waitlist = createRoomWaitlistService({
    db,
    boxHosts,
    delivery: { mail, site: 'merkur.test' },
    secret: 'test-secret',
    logger: createLogger('waitlist-test'),
  });
});

describe('the box room waitlist', () => {
  test('an account joins with its own address, changes what it waits for, and leaves', async () => {
    await run(waitlist.join('alice', 1));
    await run(waitlist.join('alice', 4));
    expect(await places()).toEqual([
      { address: 'alice@example.com', user_id: 'alice', quarters: 4 },
    ]);
    await run(waitlist.leave('alice'));
    expect(await places()).toEqual([]);
  });

  test('a place goes with the account', async () => {
    await run(waitlist.join('alice', 4));
    await db.deleteFrom('users').where('id', '=', 'alice').execute();
    expect(await places()).toEqual([]);
  });

  test('a visitor is on the list only once the mailed code comes back', async () => {
    await run(waitlist.requestCode('carol@example.com', 1));
    expect(codes).toEqual([
      {
        to: 'carol@example.com',
        code: expect.stringMatching(/^\d{6}$/),
        quarters: 1,
        site: 'merkur.test',
      },
    ]);
    expect(await places()).toEqual([]);
    // Nothing of the code is stored as itself.
    const stored = await db.selectFrom('room_waitlist_codes').selectAll().execute();
    expect(stored.map((row) => row.code_mac)).not.toContain(codes[0]?.code);

    await run(waitlist.confirm('carol@example.com', codes[0]?.code ?? ''));
    expect(await places()).toEqual([{ address: 'carol@example.com', user_id: null, quarters: 1 }]);
    // A code confirms once.
    expect(await refusal(waitlist.confirm('carol@example.com', codes[0]?.code ?? ''))).toBe(
      'code_invalid',
    );
  });

  test('a code confirms no other address, and stops after its guesses or its ten minutes', async () => {
    await run(waitlist.requestCode('carol@example.com', 4));
    const code = codes[0]?.code ?? '';
    expect(await refusal(waitlist.confirm('dave@example.com', code))).toBe('code_invalid');

    const wrong = code === '000000' ? '111111' : '000000';
    for (let guess = 0; guess < WAITLIST_CODE_MAX_ATTEMPTS; guess += 1) {
      expect(await refusal(waitlist.confirm('carol@example.com', wrong))).toBe('code_invalid');
    }
    expect(await refusal(waitlist.confirm('carol@example.com', code))).toBe('code_invalid');

    await run(waitlist.requestCode('carol@example.com', 4));
    await db
      .updateTable('room_waitlist_codes')
      .set({ sent_at: Date.now() - WAITLIST_CODE_TTL_MS })
      .execute();
    expect(await refusal(waitlist.confirm('carol@example.com', codes[1]?.code ?? ''))).toBe(
      'code_invalid',
    );
    expect(await places()).toEqual([]);
  });

  test("a visitor's confirmation keeps the account an address names, and its place", async () => {
    await run(waitlist.join('alice', 1));
    await confirmVisitor('bob@example.com', 4);
    await confirmVisitor('alice@example.com', 4);
    expect(await places()).toEqual([
      { address: 'alice@example.com', user_id: 'alice', quarters: 4 },
      { address: 'bob@example.com', user_id: null, quarters: 4 },
    ]);
  });

  test('mails each place, in order, while what is on sale still fits it, and holds its room a day', async () => {
    await run(waitlist.join('alice', 4));
    await confirmVisitor('carol@example.com', 4);
    await confirmVisitor('dave@example.com', 1);

    // Sold out: nobody hears anything.
    await run(waitlist.notify());
    expect(mailed).toEqual([]);

    // One Ultra pool and a Mini box: the first in line for Ultra, then the Mini box.
    hostRoom = 5;
    const before = Date.now();
    await run(waitlist.notify());
    expect(mailed.map(({ to, quarters }) => [to, quarters])).toEqual([
      ['alice@example.com', 4],
      ['dave@example.com', 1],
    ]);
    for (const { heldUntil } of mailed) {
      expect(heldUntil).toBeGreaterThanOrEqual(before + WAITLIST_HOLD_MS);
      expect(heldUntil).toBeLessThanOrEqual(Date.now() + WAITLIST_HOLD_MS);
    }
    expect(await held()).toEqual(['alice@example.com', 'dave@example.com']);

    // The room stays held: the next pass tells nobody else of it.
    await run(waitlist.notify());
    expect(mailed).toHaveLength(2);
    expect(await places()).toHaveLength(3);

    // Alice's hold ends unbought: her place goes, and the next in line hears of the pool.
    await endHold('alice@example.com');
    await run(waitlist.notify());
    expect(mailed.map(({ to }) => to)).toEqual([
      'alice@example.com',
      'dave@example.com',
      'carol@example.com',
    ]);
    expect(await held()).toEqual(['carol@example.com', 'dave@example.com']);
  });

  test('a held room is on sale to its address alone, and an Ultra checkout replaces its hold', async () => {
    await run(waitlist.join('alice', 4));
    await run(waitlist.join('bob', 1));
    hostRoom = 5;
    await run(waitlist.notify());
    const forSale = async (except: string | null) =>
      (await run(roomForSale(db, boxHosts, createLogger('waitlist-test'), except))).forSale;
    expect(await forSale(null)).toBe(0);
    expect(await forSale('alice')).toBe(4);
    expect(await forSale('bob')).toBe(1);
    // Alice's open checkout counts the pool her hold did, not beside it.
    await db
      .insertInto('billing_checkouts')
      .values({ transaction_id: 'txn_alice', user_id: 'alice', plan: 'ultra', created_at: 1 })
      .execute();
    expect(await forSale(null)).toBe(0);
    expect(await forSale('bob')).toBe(1);
  });

  test('a place whose mail fails keeps waiting, and is mailed under the same key next pass', async () => {
    await run(waitlist.join('alice', 1));
    hostRoom = 4;
    refuse.add('alice@example.com');
    await run(waitlist.notify());
    expect(mailed).toEqual([]);
    expect(await held()).toEqual([]);
    await run(waitlist.notify());
    expect(mailed.map(({ to }) => to)).toEqual(['alice@example.com']);
    expect(await held()).toEqual(['alice@example.com']);
  });

  test('an account that has bought Ultra since it joined leaves without a mail', async () => {
    await run(waitlist.join('alice', 4));
    await run(waitlist.join('bob', 1));
    await insertTestSubscription(db, 'alice');
    await insertTestSubscription(db, 'bob');
    await run(waitlist.notify());
    expect(await places()).toEqual([{ address: 'bob@example.com', user_id: 'bob', quarters: 1 }]);
    expect(mailed).toEqual([]);
  });

  test('a host that cannot answer sells nothing, so nobody is mailed', async () => {
    await run(waitlist.join('alice', 1));
    hostRoom = 'down';
    await run(waitlist.notify());
    expect(mailed).toEqual([]);
    expect(await places()).toHaveLength(1);
  });

  test('a deployment that sends no mail keeps no list', async () => {
    const off = createRoomWaitlistService({
      db,
      boxHosts,
      delivery: null,
      secret: 'test-secret',
      logger: createLogger('waitlist-test'),
    });
    expect(off.available).toBe(false);
    expect(await refusal(off.join('alice', 4))).toBe('waitlist_unavailable');
    expect(await refusal(off.requestCode('carol@example.com', 4))).toBe('waitlist_unavailable');
    await run(off.notify());
  });
});
