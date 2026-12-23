import { beforeEach, describe, expect, test } from 'bun:test';
import { type BoxSize, REFUND_WINDOW_MS } from '@merkur/shared/api-schema';
import { Effect, Redacted, Result } from 'effect';
import type { Kysely } from 'kysely';

import type { PaddleConfig } from '../config';
import { createMigratedKyselyDatabase } from '../db/migrate';
import type { DatabaseSchema } from '../db/types';
import { createLogger } from '../logger';
import {
  BillingError,
  type BillingService,
  CHECKOUT_HOLD_MS,
  createBillingService,
  queueSubscriptionCancellation,
} from './billing-service';
import { BoxHostError, type BoxHostService } from './box-host-service';
import { insertTestBoxHosts, testCapacity } from './box-host-test-fixture';
import { deleteBoxRow, settlePoolUse } from './entitlement';
import {
  type PaddleAdjustment,
  type PaddleClient,
  PaddleError,
  type PaddleItem,
  type PaddleRefundPart,
  type PaddleSubscription,
} from './paddle-client';
import { grantPriceReduction, PriceReductionError, recordPriceReduction } from './price-reduction';

const PRICES = {
  pro: 'pri_pro00000000000000000000000',
  ultra: 'pri_ultra000000000000000000000',
  machine: 'pri_machine0000000000000000000',
  quarter: 'pri_quarter0000000000000000000',
} as const;

const CONFIG: PaddleConfig = {
  environment: 'sandbox',
  apiOrigin: 'https://sandbox-api.paddle.com',
  apiKey: Redacted.make('pdl_sdbx_apikey_test'),
  webhookSecret: Redacted.make('pdl_ntfset_secret_for_tests'),
  clientToken: `test_${'a'.repeat(27)}`,
  prices: PRICES,
  checkoutUrl: 'https://merkur.test/pay',
};

/** Paddle as far as billing reaches it: transactions, subscriptions, refunds. */
interface FakePaddle {
  readonly client: PaddleClient;
  readonly transactions: Map<string, { status: string; subscriptionId: string | null }>;
  readonly subscriptions: Map<string, PaddleSubscription>;
  /** Adjustments by transaction, as Paddle's support or a card issuer would make them. */
  readonly adjustments: Map<string, PaddleAdjustment[]>;
  readonly refunded: string[];
  /** What each refund asked for: null for the whole payment. */
  readonly refundParts: (PaddleRefundPart | null)[];
  /** What each price reduction asked for: null for the whole payment. */
  readonly reductions: {
    readonly transactionId: string;
    readonly parts: readonly PaddleRefundPart[] | null;
  }[];
  /** How Paddle answers a price reduction. */
  answerReductions: 'grant' | 'refuse' | 'silence';
  /** Makes the next item change fail as a refused payment would. */
  refuseNextChange: boolean;
  /** The currency the next checkout paid is billed in: the customer's country picks it. */
  currency: string;
  /** Pays a checkout: Paddle completes it and creates its subscription. */
  pay(transactionId: string, items: readonly PaddleItem[]): PaddleSubscription;
  /** Each price preview asked for: its price and the address it placed. */
  readonly previews: { readonly priceId: string; readonly customerIp: string }[];
}

/** One of Paddle's adjustments, of the whole of a test payment. */
function adjustment(id: string, action: string, status: string, type: string): PaddleAdjustment {
  return { id, action, status, type, amount: 3000, currency: 'USD' };
}

function fakePaddle(): FakePaddle {
  const transactions = new Map<string, { status: string; subscriptionId: string | null }>();
  const subscriptions = new Map<string, PaddleSubscription>();
  const adjustments = new Map<string, PaddleAdjustment[]>();
  const refunded: string[] = [];
  const refundParts: (PaddleRefundPart | null)[] = [];
  const reductions: FakePaddle['reductions'] = [];
  let clock = 1_000;
  /** Paddle's own clock: every change it makes is later than the last. */
  const tick = () => {
    clock += 1;
    return clock;
  };
  let serial = 0;
  const refused = (operation: string) =>
    Effect.fail(new PaddleError({ operation, status: 400, code: 'refused', message: 'refused' }));
  const fake: FakePaddle = {
    transactions,
    subscriptions,
    adjustments,
    refunded,
    refundParts,
    reductions,
    previews: [],
    answerReductions: 'grant',
    refuseNextChange: false,
    currency: 'USD',
    pay(transactionId, items) {
      serial += 1;
      const subscription: PaddleSubscription = {
        id: `sub_${serial}`,
        status: 'active',
        customerId: `ctm_${serial}`,
        currency: fake.currency,
        items,
        firstBilledAt: Date.now(),
        periodEndsAt: Date.now() + 30 * 86_400_000,
        cancelAt: null,
        canceledAt: null,
        updatedAt: tick(),
      };
      subscriptions.set(subscription.id, subscription);
      transactions.set(transactionId, { status: 'completed', subscriptionId: subscription.id });
      return subscription;
    },
    client: {
      createCheckout: () =>
        Effect.sync(() => {
          serial += 1;
          const id = `txn_${serial}`;
          transactions.set(id, { status: 'ready', subscriptionId: null });
          return { id, url: `https://merkur.test/pay?_ptxn=${id}` };
        }),
      getTransaction: (id) => {
        const transaction = transactions.get(id);
        return transaction === undefined
          ? refused('get-transaction')
          : Effect.succeed({ id, ...transaction, card: 'visa:4242:12/2030' });
      },
      cancelTransaction: (id) =>
        Effect.sync(() => {
          const transaction = transactions.get(id);
          if (transaction !== undefined) transaction.status = 'canceled';
        }),
      getPayment: (id) =>
        transactions.has(id)
          ? Effect.succeed({ card: 'visa:4242:12/2030', itemId: `txnitm_${id}`, refundable: 3000 })
          : refused('get-payment'),
      getAdjustments: (id) => {
        const transaction = transactions.get(id);
        return transaction === undefined
          ? refused('get-adjustments')
          : Effect.succeed({
              transaction: { id, ...transaction, card: 'visa:4242:12/2030' },
              adjustments: adjustments.get(id) ?? [],
            });
      },
      refundTransaction: (id, part) =>
        Effect.sync(() => {
          refunded.push(id);
          refundParts.push(part);
          serial += 1;
          const made: PaddleAdjustment = {
            ...adjustment(
              `adj_refund${serial}`,
              'refund',
              'pending_approval',
              part === null ? 'full' : 'partial',
            ),
            amount: part?.amount ?? 3000,
          };
          adjustments.set(id, [...(adjustments.get(id) ?? []), made]);
          return made;
        }),
      getLineItems: (id) =>
        transactions.has(id)
          ? Effect.succeed([
              { itemId: `txnitm_${id}_plan`, amount: 3000 },
              { itemId: `txnitm_${id}_pools`, amount: 1001 },
            ])
          : refused('get-line-items'),
      reduceTransaction: (id, parts) => {
        if (fake.answerReductions === 'refuse') return refused('reduce');
        if (fake.answerReductions === 'silence') {
          return Effect.fail(
            new PaddleError({
              operation: 'reduce',
              status: null,
              code: null,
              message: 'timed out',
            }),
          );
        }
        return Effect.sync(() => {
          serial += 1;
          const adjustmentId = `adj_reduction${serial}`;
          reductions.push({ transactionId: id, parts });
          const list = adjustments.get(id) ?? [];
          list.push(
            adjustment(
              adjustmentId,
              'refund',
              'pending_approval',
              parts === null ? 'full' : 'partial',
            ),
          );
          adjustments.set(id, list);
          return adjustmentId;
        });
      },
      getSubscription: (id) => {
        const subscription = subscriptions.get(id);
        return subscription === undefined
          ? refused('get-subscription')
          : Effect.succeed(subscription);
      },
      replaceItems: (id, items) => {
        if (fake.refuseNextChange) {
          fake.refuseNextChange = false;
          return refused('replace-items');
        }
        const current = subscriptions.get(id);
        if (current === undefined) return refused('replace-items');
        const next = { ...current, items, updatedAt: tick() };
        subscriptions.set(id, next);
        return Effect.succeed(next);
      },
      cancelSubscription: (id) => {
        const current = subscriptions.get(id);
        if (current === undefined) return refused('cancel-subscription');
        const next: PaddleSubscription = {
          ...current,
          status: 'canceled',
          canceledAt: Date.now(),
          updatedAt: tick(),
        };
        subscriptions.set(id, next);
        return Effect.succeed(next);
      },
      portalUrl: (customerId) => Effect.succeed(`https://portal.test/${customerId}`),
      previewLocale: (priceId, customerIp) =>
        Effect.sync(() => {
          fake.previews.push({ priceId, customerIp });
          // Paddle places a public address and bills Germany in euros; a
          // private one it cannot place, and answers its default currency.
          return customerIp.startsWith('10.')
            ? { country: null, currency: 'USD' }
            : { country: 'DE', currency: 'EUR' };
        }),
    },
  };
  return fake;
}

let db: Kysely<DatabaseSchema>;
let paddle: FakePaddle;
let billing: BillingService;
/**
 * Each open box host and the Mini boxes its totals hold, or `down` for one that
 * cannot answer; the hosts are `insertTestBoxHosts`'s three.
 */
let hostRoom: Map<string, number | 'down'>;

/** The box hosts as billing reads them: `hostRoom`'s, each with its totals. */
const boxHosts: Pick<BoxHostService, 'openHostIds' | 'capacity'> = {
  openHostIds: () => Effect.sync(() => [...hostRoom.keys()]),
  capacity: (hostId) =>
    Effect.suspend(() => {
      const quarters = hostRoom.get(hostId);
      return quarters === undefined || quarters === 'down'
        ? Effect.fail(new BoxHostError({ operation: 'capacity', message: 'down' }))
        : Effect.succeed(testCapacity(quarters));
    }),
};
/** The accounts told to read their plan again, in order. */
let announced: string[];

async function addUser(id: string): Promise<void> {
  await db
    .insertInto('users')
    .values({
      id,
      username: id,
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

beforeEach(async () => {
  db = await createMigratedKyselyDatabase<DatabaseSchema>(':memory:');
  await insertTestBoxHosts(db);
  await addUser('alice');
  await addUser('bob');
  paddle = fakePaddle();
  announced = [];
  hostRoom = new Map([
    ['host-a', 400],
    ['host-b', 400],
    ['host-c', 400],
  ]);
  billing = createBillingService({
    db,
    boxHosts,
    config: CONFIG,
    paddle: paddle.client,
    logger: createLogger('billing-test'),
    announce: (userId) => Effect.sync(() => announced.push(userId)),
    waitlist: true,
  });
});

/** The plan list's notice in a browser that can open sessions. */
const SUPPORTED = { place: 'checkout', missing: [], userAgent: 'Mozilla/5.0' } as const;

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
const code = async (effect: Effect.Effect<unknown, unknown>) => {
  const result = await Effect.runPromise(Effect.result(effect));
  if (Result.isSuccess(result)) return 'ok';
  return result.failure instanceof BillingError
    ? result.failure.code
    : result.failure instanceof PaddleError
      ? 'paddle'
      : 'other';
};

/** Alice opens a checkout for `plan`, pays it, and Paddle says so. */
async function subscribe(plan: 'pro' | 'ultra', items?: readonly PaddleItem[]) {
  const url = await run(billing.checkout('alice', plan, SUPPORTED));
  const transactionId = new URL(url).searchParams.get('_ptxn') ?? '';
  const subscription = paddle.pay(transactionId, items ?? [{ priceId: PRICES[plan], quantity: 1 }]);
  await run(
    billing.notify({ kind: 'subscription', subscriptionId: subscription.id, transactionId }),
  );
  return { transactionId, subscription };
}

/** Links one of Alice's own machines. */
async function addMachine(id: string) {
  await db
    .insertInto('daemons')
    .values({
      id,
      user_id: 'alice',
      name: id,
      platform: 'test',
      daemon_identity_public_key: `${id}-identity`,
      daemon_identity_p256_public_key: `${id}-p256`,
      identity_seal_backend: 'software',
      daemon_identity_key_commitment: `${id}-commitment`,
      daemon_binding_json: '{}',
      last_seen: null,
      version: null,
      box_id: null,
    })
    .execute();
}

async function addBox(id: string, size: BoxSize, userId = 'alice') {
  await db
    .insertInto('boxes')
    .values({ id, host_id: 'host-a', user_id: userId, size, created_at: 0 })
    .execute();
}

describe('billing', () => {
  test('a paid checkout binds its subscription to the account that opened it', async () => {
    // Alice signed up long ago: her trial is over, and she has no plan.
    expect((await run(billing.read('alice'))).plan).toBe('none');
    const { transactionId } = await subscribe('ultra');
    const read = await run(billing.read('alice'));
    expect(read.plan).toBe('ultra');
    expect(read.pools).toEqual({ total: 1, used: 0 });
    expect(read.machines.limit).toBe(15);
    expect(read.refund).toEqual({ until: expect.any(Number), used: 0 });
    expect(
      await db.selectFrom('subscriptions').select('first_transaction_id').executeTakeFirst(),
    ).toEqual({ first_transaction_id: transactionId });
    expect(await db.selectFrom('billing_checkouts').selectAll().execute()).toEqual([]);
  });

  test('a checkout keeps what the plan list told the browser, with its transaction', async () => {
    const lacking = {
      place: 'checkout',
      missing: ['webtransport', 'webgpu'],
      userAgent: 'UA',
    } as const;
    const first = new URL(await run(billing.checkout('alice', 'pro', SUPPORTED)));
    const second = new URL(await run(billing.checkout('alice', 'ultra', lacking)));
    expect(
      await db
        .selectFrom('browser_notices')
        .select(['user_id', 'place', 'missing', 'user_agent', 'build', 'transaction_id'])
        .orderBy('shown_at')
        .orderBy('missing')
        .execute(),
    ).toEqual([
      {
        user_id: 'alice',
        place: 'checkout',
        missing: '',
        user_agent: 'Mozilla/5.0',
        build: 'dev',
        transaction_id: first.searchParams.get('_ptxn'),
      },
      {
        user_id: 'alice',
        place: 'checkout',
        missing: 'webgpu webtransport',
        user_agent: 'UA',
        build: 'dev',
        transaction_id: second.searchParams.get('_ptxn'),
      },
    ]);
  });

  test('the binding is the purchase, once however often Paddle repeats the notifications', async () => {
    const url = await run(billing.checkout('alice', 'pro', SUPPORTED));
    const transactionId = new URL(url).searchParams.get('_ptxn') ?? '';
    const subscription = paddle.pay(transactionId, [{ priceId: PRICES.pro, quantity: 1 }]);
    const created = {
      kind: 'subscription',
      subscriptionId: subscription.id,
      transactionId,
    } as const;
    expect(await run(billing.notify(created))).toEqual({ userId: 'alice', plan: 'pro' });
    expect(await run(billing.notify(created))).toBeNull();
    expect(
      await run(
        billing.notify({ kind: 'transaction', transactionId, subscriptionId: subscription.id }),
      ),
    ).toBeNull();
  });

  test('every notification an account holds is announced to it, once stored', async () => {
    const { transactionId, subscription } = await subscribe('pro');
    expect(announced).toEqual(['alice']);
    // A change made in Paddle's portal, or by Paddle itself.
    await run(
      billing.notify({
        kind: 'subscription',
        subscriptionId: subscription.id,
        transactionId: null,
      }),
    );
    expect(announced).toEqual(['alice', 'alice']);
    // A refund Paddle approves ends the plan, and says so.
    paddle.adjustments.set(transactionId, [adjustment('adj_aaa', 'refund', 'approved', 'full')]);
    await run(billing.notify({ kind: 'adjustment', transactionId }));
    expect(announced).toEqual(['alice', 'alice', 'alice']);
    // A payment nobody holds, and an event billing does not read, concern no account.
    paddle.transactions.set('txn_rogue', { status: 'ready', subscriptionId: null });
    const rogue = paddle.pay('txn_rogue', [{ priceId: PRICES.pro, quantity: 1 }]);
    await run(
      billing.notify({
        kind: 'subscription',
        subscriptionId: rogue.id,
        transactionId: 'txn_rogue',
      }),
    );
    await run(billing.notify({ kind: 'adjustment', transactionId: 'txn_rogue' }));
    await run(billing.notify({ kind: 'other' }));
    expect(announced).toEqual(['alice', 'alice', 'alice']);
  });

  test("a subscription no checkout of the server's created is bound to nobody", async () => {
    // A checkout opened with the public token and someone else's id in its custom data.
    paddle.transactions.set('txn_rogue', { status: 'ready', subscriptionId: null });
    const subscription = paddle.pay('txn_rogue', [{ priceId: PRICES.ultra, quantity: 1 }]);
    await run(
      billing.notify({
        kind: 'subscription',
        subscriptionId: subscription.id,
        transactionId: 'txn_rogue',
      }),
    );
    expect(await db.selectFrom('subscriptions').selectAll().execute()).toEqual([]);
    // Nobody holds it, so whoever paid is refunded and it ends, rather than renewing for nothing.
    await run(billing.drainCancellations());
    expect(paddle.refunded).toEqual(['txn_rogue']);
    expect(paddle.subscriptions.get(subscription.id)?.status).toBe('canceled');
    expect(await db.selectFrom('subscription_cancellations').selectAll().execute()).toEqual([]);
  });

  test('a subscription owed a refund as unbound, then bound beside it, is neither refunded nor cancelled', async () => {
    const url = await run(billing.checkout('alice', 'ultra', SUPPORTED));
    const transactionId = new URL(url).searchParams.get('_ptxn') ?? '';
    const subscription = paddle.pay(transactionId, [{ priceId: PRICES.ultra, quantity: 1 }]);
    // The notification that lost the race found neither row and queued it.
    await db
      .insertInto('subscription_cancellations')
      .values({
        subscription_id: subscription.id,
        refund_transaction_id: transactionId,
        requested_at: 1,
      })
      .execute();
    await run(
      billing.notify({ kind: 'subscription', subscriptionId: subscription.id, transactionId }),
    );
    await run(billing.drainCancellations());
    expect(paddle.refunded).toEqual([]);
    expect(paddle.subscriptions.get(subscription.id)?.status).toBe('active');
    expect(await db.selectFrom('subscription_cancellations').selectAll().execute()).toEqual([]);
    // Queued after the bind, the drain itself sees it held and leaves it.
    await db
      .insertInto('subscription_cancellations')
      .values({
        subscription_id: subscription.id,
        refund_transaction_id: transactionId,
        requested_at: 2,
      })
      .execute();
    await run(billing.drainCancellations());
    expect(paddle.subscriptions.get(subscription.id)?.status).toBe('active');
    expect(await db.selectFrom('subscription_cancellations').selectAll().execute()).toEqual([]);
  });

  test('a refund Paddle refuses never holds back the cancellation', async () => {
    paddle.transactions.set('txn_rogue', { status: 'ready', subscriptionId: null });
    const subscription = paddle.pay('txn_rogue', [{ priceId: PRICES.pro, quantity: 1 }]);
    await run(
      billing.notify({
        kind: 'transaction',
        subscriptionId: subscription.id,
        transactionId: 'txn_rogue',
      }),
    );
    const refundTransaction = paddle.client.refundTransaction;
    paddle.client.refundTransaction = () =>
      Effect.fail(
        new PaddleError({ operation: 'refund', status: 400, code: 'refused', message: '' }),
      );
    await run(billing.drainCancellations());
    expect(paddle.subscriptions.get(subscription.id)?.status).toBe('canceled');
    expect(await db.selectFrom('subscription_cancellations').selectAll().execute()).toHaveLength(1);
    paddle.client.refundTransaction = refundTransaction;
    await run(billing.drainCancellations());
    expect(paddle.refunded).toEqual(['txn_rogue']);
    expect(await db.selectFrom('subscription_cancellations').selectAll().execute()).toEqual([]);
  });

  test('a refund Paddle does not answer keeps the claim and still ends the plan', async () => {
    const { subscription } = await subscribe('pro');
    paddle.client.refundTransaction = () =>
      Effect.fail(
        new PaddleError({ operation: 'refund', status: null, code: null, message: 'timed out' }),
      );
    await run(billing.refund('alice'));
    expect(await db.selectFrom('billing_refunds').select('user_id').execute()).toEqual([
      { user_id: 'alice' },
    ]);
    await run(billing.drainCancellations());
    expect(paddle.subscriptions.get(subscription.id)?.status).toBe('canceled');
    expect(await code(billing.refund('alice'))).toBe('refund_unavailable');
  });

  test('a refund Paddle refuses releases the claim, so the account may ask again', async () => {
    await subscribe('pro');
    const refundTransaction = paddle.client.refundTransaction;
    paddle.client.refundTransaction = () =>
      Effect.fail(
        new PaddleError({ operation: 'refund', status: 400, code: 'refused', message: '' }),
      );
    expect(await code(billing.refund('alice'))).toBe('paddle');
    expect(await db.selectFrom('billing_refunds').selectAll().execute()).toEqual([]);
    paddle.client.refundTransaction = refundTransaction;
    expect(await code(billing.refund('alice'))).toBe('ok');
  });

  test('a notification pairing a checkout with another subscription binds nothing', async () => {
    const url = await run(billing.checkout('alice', 'ultra', SUPPORTED));
    const transactionId = new URL(url).searchParams.get('_ptxn') ?? '';
    paddle.pay(transactionId, [{ priceId: PRICES.ultra, quantity: 1 }]);
    // Someone else's subscription, presented as the one alice's checkout created.
    paddle.transactions.set('txn_other', { status: 'ready', subscriptionId: null });
    const other = paddle.pay('txn_other', [{ priceId: PRICES.ultra, quantity: 1 }]);
    await run(billing.notify({ kind: 'subscription', subscriptionId: other.id, transactionId }));
    expect(await db.selectFrom('subscriptions').selectAll().execute()).toEqual([]);
  });

  test("a visitor's offer is where Paddle places their address, asked for Pro's price, and the room on sale", async () => {
    expect(await run(billing.offer('85.214.132.117'))).toEqual({
      locale: { country: 'DE', currency: 'EUR' },
      // Counted up to a whole pool: how much more the hosts hold is nobody's business.
      room: 4,
    });
    // Paddle cannot place it: no country, and its default currency is not the visitor's.
    expect((await run(billing.offer('10.0.0.5'))).locale).toBeNull();
    // No address at all is never sent.
    expect((await run(billing.offer('unknown'))).locale).toBeNull();
    expect(paddle.previews).toEqual([
      { priceId: PRICES.pro, customerIp: '85.214.132.117' },
      { priceId: PRICES.pro, customerIp: '10.0.0.5' },
    ]);
    hostRoom = new Map([['host-a', 3]]);
    expect((await run(billing.offer('unknown'))).room).toBe(3);
    hostRoom = new Map([['host-a', 'down']]);
    expect((await run(billing.offer('unknown'))).room).toBe(0);
  });

  test('box room is sold only while the hosts have it, and an open Ultra checkout holds its pool', async () => {
    // One host holds six Mini boxes; another cannot say what it holds, so sells none.
    hostRoom = new Map<string, number | 'down'>([
      ['host-a', 6],
      ['host-b', 'down'],
    ]);
    expect((await run(billing.read('alice'))).room).toBe(6);
    await run(billing.checkout('bob', 'ultra', SUPPORTED));
    expect((await run(billing.read('alice'))).room).toBe(2);
    expect(await code(billing.checkout('alice', 'ultra', SUPPORTED))).toBe('room_sold_out');
    // Pro adds no room, so it is on sale whatever the hosts hold.
    await subscribe('pro');
    expect(await code(billing.setExtraQuarters('alice', 3))).toBe('room_sold_out');
    await run(billing.setExtraQuarters('alice', 2));
    const read = await run(billing.read('alice'));
    expect([read.extraQuarters, read.room]).toEqual([2, 0]);
    expect(await code(billing.changePlan('alice', 'ultra'))).toBe('room_sold_out');
    expect((await run(billing.offer('unknown'))).room).toBe(0);

    // Bob never pays: past its hold the checkout ends, and its pool is free.
    const [held] = await db.selectFrom('billing_checkouts').selectAll().execute();
    await db
      .updateTable('billing_checkouts')
      .set({ created_at: Date.now() - CHECKOUT_HOLD_MS - 1 })
      .execute();
    await run(billing.expireCheckouts());
    expect(paddle.transactions.get(held?.transaction_id ?? '')?.status).toBe('canceled');
    expect(await db.selectFrom('billing_checkouts').selectAll().execute()).toEqual([]);
    expect((await run(billing.read('alice'))).room).toBe(4);
    await run(billing.changePlan('alice', 'ultra'));
    expect((await run(billing.read('alice'))).pools).toEqual({ total: 1.5, used: 0 });
  });

  test('room the waitlist holds is sold to its address alone, and the Mini box bought ends its place', async () => {
    hostRoom = new Map<string, number | 'down'>([['host-a', 1]]);
    await subscribe('pro');
    const heldUntil = Date.now() + 60_000;
    await db
      .insertInto('room_waitlist')
      .values({
        address: 'alice',
        user_id: 'alice',
        quarters: 1,
        joined_at: 1,
        held_until: heldUntil,
      })
      .execute();
    const held = await run(billing.read('alice'));
    expect([held.room, held.waitlist, held.heldUntil]).toEqual([1, 1, heldUntil]);
    expect((await run(billing.read('bob'))).room).toBe(0);
    expect((await run(billing.offer('unknown'))).room).toBe(0);
    await run(billing.setExtraQuarters('alice', 1));
    expect(await db.selectFrom('room_waitlist').selectAll().execute()).toEqual([]);
    const bought = await run(billing.read('alice'));
    expect([bought.extraQuarters, bought.waitlist, bought.heldUntil]).toEqual([1, 0, null]);
  });

  test('a checkout paid as its hold ends is kept for its subscription to bind', async () => {
    const url = await run(billing.checkout('bob', 'ultra', SUPPORTED));
    const transactionId = new URL(url).searchParams.get('_ptxn') ?? '';
    paddle.pay(transactionId, [{ priceId: PRICES.ultra, quantity: 1 }]);
    await db.updateTable('billing_checkouts').set({ created_at: 0 }).execute();
    await run(billing.expireCheckouts());
    expect(paddle.transactions.get(transactionId)?.status).toBe('completed');
    expect(await db.selectFrom('billing_checkouts').selectAll().execute()).toHaveLength(1);
    // A checkout still inside its hold is left as it is.
    const open = await run(billing.checkout('alice', 'pro', SUPPORTED));
    await run(billing.expireCheckouts());
    expect(paddle.transactions.get(new URL(open).searchParams.get('_ptxn') ?? '')?.status).toBe(
      'ready',
    );
  });

  test('two accounts at once cannot both buy the last pool', async () => {
    hostRoom = new Map([['host-a', 4]]);
    const codes = await run(
      Effect.all(
        [
          Effect.promise(() => code(billing.checkout('alice', 'ultra', SUPPORTED))),
          Effect.promise(() => code(billing.checkout('bob', 'ultra', SUPPORTED))),
        ],
        { concurrency: 'unbounded' },
      ),
    );
    expect([...codes].sort()).toEqual(['ok', 'room_sold_out']);
  });

  test("the hosts' room is what their boxes and snapshots leave, whoever's they are", async () => {
    hostRoom = new Map([['host-a', 8]]);
    // An account past its plan still has its box on the host until it is deleted.
    await addBox('box-1', 'standard', 'bob');
    expect((await run(billing.offer('unknown'))).room).toBe(4);
    const snapshot = (id: string, source: string, gib: number) =>
      db
        .insertInto('box_snapshots')
        .values({
          id,
          name: id,
          user_id: 'bob',
          host_id: 'host-a',
          source_box_id: source,
          box_size: 'standard',
          bytes: gib * 1024 ** 3,
          created_at: 0,
          stored_at: 0,
        })
        .execute();
    // Within the box's own share it takes no more room.
    await snapshot('snap-1', 'box-1', 15);
    expect((await run(billing.offer('unknown'))).room).toBe(4);
    // Past it, the rest is the host's disk: 25 GiB of streams against a 20 GiB share.
    await snapshot('snap-2', 'box-1', 10);
    expect((await run(billing.read('alice'))).room).toBe(3);
    // A snapshot whose box is gone holds its whole stream.
    await snapshot('snap-3', 'box-gone', 36);
    expect((await run(billing.read('alice'))).room).toBe(1);
  });

  test('one billing change per account at a time', async () => {
    await subscribe('ultra');
    const [first, second] = await Promise.all([
      code(billing.setExtraQuarters('alice', 3)),
      code(billing.setExtraMachines('alice', 2)),
    ]);
    expect([first, second]).toEqual(['ok', 'change_pending']);
    expect((await run(billing.read('alice'))).extraQuarters).toBe(3);
    // Another account is not held up.
    expect(await code(billing.checkout('bob', 'pro', SUPPORTED))).toBe('ok');
  });

  test('a subscription whose items the server cannot read still ends when Paddle ends it', async () => {
    const { subscription } = await subscribe('ultra');
    const ended: PaddleSubscription = {
      ...subscription,
      items: [{ priceId: 'pri_retired0000000000000000000', quantity: 1 }],
      status: 'canceled',
      canceledAt: Date.now(),
      updatedAt: subscription.updatedAt + 10,
    };
    paddle.subscriptions.set(subscription.id, ended);
    await run(
      billing.notify({
        kind: 'subscription',
        subscriptionId: subscription.id,
        transactionId: null,
      }),
    );
    const read = await run(billing.read('alice'));
    expect([read.plan, read.status]).toEqual(['none', 'canceled']);
    expect(
      (await db.selectFrom('subscriptions').select('ended_at').executeTakeFirst())?.ended_at,
    ).toBe(ended.canceledAt);
  });

  test('a paused subscription keeps the end it first had', async () => {
    const { subscription } = await subscribe('ultra');
    const paused = {
      ...subscription,
      status: 'paused' as const,
      updatedAt: subscription.updatedAt + 10,
    };
    paddle.subscriptions.set(subscription.id, paused);
    await run(
      billing.notify({
        kind: 'subscription',
        subscriptionId: subscription.id,
        transactionId: null,
      }),
    );
    paddle.subscriptions.set(subscription.id, { ...paused, updatedAt: paused.updatedAt + 10 });
    await run(
      billing.notify({
        kind: 'subscription',
        subscriptionId: subscription.id,
        transactionId: null,
      }),
    );
    expect(
      (await db.selectFrom('subscriptions').select('ended_at').executeTakeFirst())?.ended_at,
    ).toBe(paused.updatedAt);
  });

  test('a paid account changes plan rather than checking out again; one open checkout at a time', async () => {
    const first = await run(billing.checkout('alice', 'pro', SUPPORTED));
    const second = await run(billing.checkout('alice', 'ultra', SUPPORTED));
    const firstId = new URL(first).searchParams.get('_ptxn') ?? '';
    // The first was never paid, so opening the second cancelled it.
    expect(paddle.transactions.get(firstId)?.status).toBe('canceled');
    const secondId = new URL(second).searchParams.get('_ptxn') ?? '';
    paddle.pay(secondId, [{ priceId: PRICES.ultra, quantity: 1 }]);
    // Paid, and Paddle has not said so yet: no third checkout.
    expect(await code(billing.checkout('alice', 'pro', SUPPORTED))).toBe('checkout_pending');
    const subscriptionId = paddle.transactions.get(secondId)?.subscriptionId ?? '';
    await run(billing.notify({ kind: 'transaction', transactionId: secondId, subscriptionId }));
    expect((await run(billing.read('alice'))).plan).toBe('ultra');
    expect(await code(billing.checkout('alice', 'pro', SUPPORTED))).toBe('subscription_exists');
  });

  test('an unlimited account buys nothing, and Paddle never hears of it', async () => {
    await subscribe('pro');
    await db.updateTable('users').set({ privileged_at: 1 }).execute();
    const transactions = paddle.transactions.size;
    expect(await code(billing.checkout('bob', 'ultra', SUPPORTED))).toBe('account_unlimited');
    expect(await code(billing.changePlan('alice', 'ultra'))).toBe('account_unlimited');
    expect(await code(billing.setExtraQuarters('alice', 1))).toBe('account_unlimited');
    expect(await code(billing.setExtraMachines('alice', 1))).toBe('account_unlimited');
    expect(paddle.transactions.size).toBe(transactions);
    expect(await db.selectFrom('billing_checkouts').selectAll().execute()).toEqual([]);
    const read = await run(billing.read('alice'));
    expect(read.plan).toBe('pro');
    expect(read.unlimited).toBe(true);
  });

  test('notifications late or twice never take the record backwards', async () => {
    const { subscription } = await subscribe('ultra');
    const changed = await run(
      paddle.client.replaceItems(subscription.id, [
        { priceId: PRICES.ultra, quantity: 1 },
        { priceId: PRICES.machine, quantity: 3 },
        { priceId: PRICES.quarter, quantity: 2 },
      ]),
    );
    await run(
      billing.notify({ kind: 'subscription', subscriptionId: changed.id, transactionId: null }),
    );
    const read = await run(billing.read('alice'));
    expect([read.extraMachines, read.extraQuarters, read.machines.limit]).toEqual([3, 2, 18]);
    // Paddle answering an older record (a slow read racing a newer one) changes nothing.
    paddle.subscriptions.set(subscription.id, subscription);
    await run(
      billing.notify({
        kind: 'subscription',
        subscriptionId: subscription.id,
        transactionId: null,
      }),
    );
    expect((await run(billing.read('alice'))).extraQuarters).toBe(2);
  });

  test('moving to Pro or dropping room is refused while the boxes need more than it holds', async () => {
    const { subscription } = await subscribe('ultra', [
      { priceId: PRICES.ultra, quantity: 1 },
      { priceId: PRICES.quarter, quantity: 4 },
    ]);
    await addBox('box-1', 'standard');
    await addBox('box-2', 'mini');
    // Pro keeps only the quarters bought on top: four, short of the boxes' five.
    expect(await code(billing.changePlan('alice', 'pro'))).toBe('boxes_need_pools');
    expect(await code(billing.setExtraQuarters('alice', 0))).toBe('boxes_need_pools');
    expect(paddle.subscriptions.get(subscription.id)?.items).toHaveLength(2);
    await run(billing.setExtraQuarters('alice', 12));
    expect((await run(billing.read('alice'))).pools).toEqual({ total: 4, used: 1.25 });
    await run(billing.setExtraQuarters('alice', 5));
    expect((await run(billing.read('alice'))).pools.total).toBe(2.25);
    // Pro carries the quarters across: five hold both boxes.
    await run(billing.changePlan('alice', 'pro'));
    const read = await run(billing.read('alice'));
    expect([read.plan, read.pools, read.machines.limit]).toEqual([
      'pro',
      { total: 1.25, used: 1.25 },
      3,
    ]);
    expect(paddle.subscriptions.get(subscription.id)?.items).toEqual([
      { priceId: PRICES.pro, quantity: 1 },
      { priceId: PRICES.quarter, quantity: 5 },
    ]);
    expect(await code(billing.setExtraQuarters('alice', 4))).toBe('boxes_need_pools');
  });

  test('Pro buys machines past its three, and keeps no fewer than are linked', async () => {
    const { subscription } = await subscribe('pro');
    for (const id of ['m-1', 'm-2', 'm-3']) await addMachine(id);
    expect((await run(billing.read('alice'))).machines).toEqual({ used: 3, limit: 3 });
    await run(billing.setExtraMachines('alice', 2));
    expect((await run(billing.read('alice'))).machines).toEqual({ used: 3, limit: 5 });
    expect(paddle.subscriptions.get(subscription.id)?.items).toEqual([
      { priceId: PRICES.pro, quantity: 1 },
      { priceId: PRICES.machine, quantity: 2 },
    ]);
    await addMachine('m-4');
    await addMachine('m-5');
    expect(await code(billing.setExtraMachines('alice', 1))).toBe('machines_need_room');
    // Ultra links fifteen before any is extra; back to Pro it needs the two again.
    await run(billing.changePlan('alice', 'ultra'));
    await run(billing.setExtraMachines('alice', 0));
    expect((await run(billing.read('alice'))).machines).toEqual({ used: 5, limit: 15 });
    expect(await code(billing.changePlan('alice', 'pro'))).toBe('machines_need_room');
  });

  test('a new account is on its trial for seven days, with no extras to buy', async () => {
    await db.updateTable('users').set({ created_at: Date.now() }).where('id', '=', 'bob').execute();
    const read = await run(billing.read('bob'));
    expect([read.plan, read.machines.limit, read.pools.total]).toEqual(['trial', 3, 0]);
    expect(read.trialEndsAt).toBeGreaterThan(Date.now());
    expect(await code(billing.setExtraMachines('bob', 1))).toBe('no_subscription');
    expect(await code(billing.setExtraQuarters('bob', 1))).toBe('no_subscription');
  });

  test('a change Paddle refuses leaves the account as Paddle has it', async () => {
    await subscribe('ultra', [
      { priceId: PRICES.ultra, quantity: 1 },
      { priceId: PRICES.quarter, quantity: 2 },
    ]);
    paddle.refuseNextChange = true;
    expect(await code(billing.setExtraQuarters('alice', 0))).toBe('paddle');
    expect((await run(billing.read('alice'))).extraQuarters).toBe(2);
  });

  test('the first payment is refunded once, within the window, and ends the subscription', async () => {
    const { transactionId, subscription } = await subscribe('ultra');
    // A pool bought in the window was used: only the first payment comes back.
    paddle.transactions.set('txn_pool', { status: 'completed', subscriptionId: subscription.id });
    await run(billing.refund('alice'));
    expect(paddle.refunded).toEqual([transactionId]);
    const read = await run(billing.read('alice'));
    expect([read.plan, read.status, read.refund]).toEqual(['none', 'canceled', null]);
    // No box was held, so all of it came back.
    expect(paddle.refundParts).toEqual([null]);
    // Subscribing again from the same account, or the same Paddle customer, refunds nothing.
    const again = await subscribe('ultra');
    expect(await code(billing.refund('alice'))).toBe('refund_unavailable');
    expect(paddle.refunded).toEqual([transactionId]);
    expect(again.subscription.id).not.toBe(subscription.id);
  });

  test('an Ultra refund keeps what the boxes used of the pool it bought', async () => {
    const { transactionId } = await subscribe('ultra');
    const day = 86_400_000;
    const now = Date.now();
    // Paid four days ago into a 30-day period. A Small box held half the pool
    // for two days (one pool-day, less half a cent of it, so the milliseconds
    // this test runs for never cross a cent), and a Standard the whole pool
    // since yesterday: 1/30 + 1/30 of the payment is kept.
    await db
      .updateTable('subscriptions')
      .set({
        first_billed_at: now - 4 * day,
        period_ends_at: now + 26 * day,
        pool_use: 4 * day - 1_728_000,
        pool_use_at: now - day,
      })
      .where('user_id', '=', 'alice')
      .execute();
    await addBox('box-1', 'standard');
    expect((await run(billing.read('alice'))).refund?.used).toBeCloseTo(2 / 30, 3);
    await run(billing.refund('alice'));
    expect(paddle.refunded).toEqual([transactionId]);
    expect(paddle.refundParts).toEqual([{ itemId: `txnitm_${transactionId}`, amount: 2800 }]);
  });

  test('placing and deleting boxes counts what they held of the first pool, in the window', async () => {
    await subscribe('ultra');
    const hour = 3_600_000;
    const now = Date.now();
    await db
      .updateTable('subscriptions')
      .set({ first_billed_at: now - 4 * hour, pool_use_at: now - 5 * hour })
      .where('user_id', '=', 'alice')
      .execute();
    const poolUse = () =>
      db
        .selectFrom('subscriptions')
        .select(['pool_use', 'pool_use_at'])
        .where('user_id', '=', 'alice')
        .executeTakeFirstOrThrow();
    // A Large takes two pools, but the first payment bought one: four quarter
    // pools for the three hours from the payment until it goes.
    await addBox('box-1', 'large');
    await db.transaction().execute((trx) => deleteBoxRow(trx, 'box-1', now - hour));
    expect(await poolUse()).toEqual({ pool_use: 4 * 3 * hour, pool_use_at: now - hour });
    // Nothing held since: nothing added.
    await db.transaction().execute((trx) => settlePoolUse(trx, 'alice', now));
    expect(await poolUse()).toEqual({ pool_use: 4 * 3 * hour, pool_use_at: now });
    // Past the refund window, holding counts for nothing a refund could keep.
    await addBox('box-2', 'small');
    await db
      .updateTable('subscriptions')
      .set({ first_billed_at: now - REFUND_WINDOW_MS - hour, pool_use_at: now - hour / 2 })
      .where('user_id', '=', 'alice')
      .execute();
    await db.transaction().execute((trx) => settlePoolUse(trx, 'alice', now));
    expect((await poolUse()).pool_use).toBe(4 * 3 * hour);
  });

  test('a Pro payment bought no room, so its refund is in full after an upgrade to Ultra', async () => {
    await subscribe('pro');
    await run(billing.changePlan('alice', 'ultra'));
    const day = 86_400_000;
    const now = Date.now();
    // Paid four days ago into a 30-day period; a Standard has held Ultra's pool since yesterday.
    await db
      .updateTable('subscriptions')
      .set({
        first_billed_at: now - 4 * day,
        period_ends_at: now + 26 * day,
        pool_use_at: now - day,
      })
      .where('user_id', '=', 'alice')
      .execute();
    await addBox('box-1', 'standard');
    expect((await run(billing.read('alice'))).refund?.used).toBe(0);
    await run(billing.refund('alice'));
    expect(paddle.refundParts).toEqual([null]);
  });

  test('a subscription reads back in the currency Paddle bills it in', async () => {
    expect((await run(billing.read('alice'))).currency).toBeNull();
    paddle.currency = 'EUR';
    await subscribe('pro');
    expect((await run(billing.read('alice'))).currency).toBe('EUR');
  });

  test('a Pro refund with no box held is in full', async () => {
    await subscribe('pro');
    expect((await run(billing.read('alice'))).refund?.used).toBe(0);
    await run(billing.refund('alice'));
    expect(paddle.refundParts).toEqual([null]);
  });

  test('a new subscription counts pool use from its own start', async () => {
    const first = await subscribe('ultra');
    await addBox('box-1', 'small');
    // The plan ended, and the boxes are not deleted yet when Ultra is taken again.
    await db
      .updateTable('subscriptions')
      .set({ status: 'canceled', pool_use: 3_600_000, pool_use_at: 0 })
      .where('user_id', '=', 'alice')
      .execute();
    const before = Date.now();
    const again = await subscribe('ultra');
    expect(again.subscription.id).not.toBe(first.subscription.id);
    const row = await db
      .selectFrom('subscriptions')
      .select(['subscription_id', 'pool_use', 'pool_use_at'])
      .executeTakeFirstOrThrow();
    expect(row.subscription_id).toBe(again.subscription.id);
    expect(row.pool_use).toBe(0);
    expect(row.pool_use_at).toBeGreaterThanOrEqual(before);
  });

  test('the same card refunds once across accounts, and nothing past the window', async () => {
    await subscribe('pro');
    await run(billing.refund('alice'));
    // Bob pays with the same card as a different Paddle customer.
    const url = await run(billing.checkout('bob', 'pro', SUPPORTED));
    const transactionId = new URL(url).searchParams.get('_ptxn') ?? '';
    const subscription = paddle.pay(transactionId, [{ priceId: PRICES.pro, quantity: 1 }]);
    await run(
      billing.notify({ kind: 'subscription', subscriptionId: subscription.id, transactionId }),
    );
    expect(await code(billing.refund('bob'))).toBe('refund_unavailable');
    expect(await db.selectFrom('billing_refunds').select('user_id').execute()).toEqual([
      { user_id: 'alice' },
    ]);
    await db
      .updateTable('subscriptions')
      .set({ first_billed_at: Date.now() - REFUND_WINDOW_MS - 1 })
      .where('user_id', '=', 'bob')
      .execute();
    expect((await run(billing.read('bob'))).refund).toBeNull();
  });

  test('a refund Paddle gives outside the app ends the plan once it is approved', async () => {
    const { transactionId, subscription } = await subscribe('pro');
    const returned = () => billing.notify({ kind: 'adjustment', transactionId });
    paddle.adjustments.set(transactionId, [
      adjustment('adj_aaa', 'refund', 'pending_approval', 'full'),
    ]);
    await run(returned());
    expect((await run(billing.read('alice'))).status).toBe('active');
    paddle.adjustments.set(transactionId, [adjustment('adj_bbb', 'refund', 'approved', 'full')]);
    await run(returned());
    const read = await run(billing.read('alice'));
    expect([read.plan, read.status, read.refund]).toEqual(['none', 'canceled', null]);
    expect(paddle.subscriptions.get(subscription.id)?.status).toBe('canceled');
    // Sent again, it changes nothing; and the account's one refund is spent.
    const updatedAt = paddle.subscriptions.get(subscription.id)?.updatedAt;
    await run(returned());
    expect(paddle.subscriptions.get(subscription.id)?.updatedAt).toBe(updatedAt);
    await subscribe('pro');
    expect(await code(billing.refund('alice'))).toBe('refund_unavailable');
    expect(paddle.refunded).toEqual([]);
  });

  test('a chargeback on a renewal ends the plan, and a credit does not', async () => {
    const { subscription } = await subscribe('ultra');
    paddle.transactions.set('txn_renewal', {
      status: 'completed',
      subscriptionId: subscription.id,
    });
    paddle.adjustments.set('txn_renewal', [adjustment('adj_ccc', 'credit', 'approved', 'full')]);
    await run(billing.notify({ kind: 'adjustment', transactionId: 'txn_renewal' }));
    expect((await run(billing.read('alice'))).status).toBe('active');
    expect(await db.selectFrom('billing_refunds').selectAll().execute()).toEqual([]);
    paddle.adjustments.set('txn_renewal', [
      adjustment('adj_ddd', 'credit', 'approved', 'full'),
      adjustment('adj_eee', 'chargeback', 'approved', 'full'),
    ]);
    await run(billing.notify({ kind: 'adjustment', transactionId: 'txn_renewal' }));
    expect((await run(billing.read('alice'))).status).toBe('canceled');
    expect(await db.selectFrom('billing_refunds').select('user_id').execute()).toEqual([
      { user_id: 'alice' },
    ]);
  });

  test('a price reduction (a partial refund) leaves the plan running and the refund unspent', async () => {
    const { subscription } = await subscribe('ultra');
    paddle.transactions.set('txn_reduced', {
      status: 'completed',
      subscriptionId: subscription.id,
    });
    paddle.adjustments.set('txn_reduced', [adjustment('adj_fff', 'refund', 'approved', 'partial')]);
    await run(billing.notify({ kind: 'adjustment', transactionId: 'txn_reduced' }));
    expect((await run(billing.read('alice'))).status).toBe('active');
    expect(paddle.subscriptions.get(subscription.id)?.status).toBe('active');
    expect(await db.selectFrom('billing_refunds').selectAll().execute()).toEqual([]);
  });

  test('a price reduction of a whole payment leaves the plan running; any other full refund still ends it', async () => {
    const { transactionId, subscription } = await subscribe('ultra');
    const reason = 'Boxes were unavailable for the whole period';
    const adjustmentId = await run(
      grantPriceReduction(db, paddle.client, {
        userId: 'alice',
        transactionId,
        percent: 100,
        reason,
      }),
    );
    expect(paddle.reductions).toEqual([{ transactionId, parts: null }]);
    const reduction = adjustment(adjustmentId, 'refund', 'approved', 'full');
    paddle.adjustments.set(transactionId, [reduction]);
    await run(billing.notify({ kind: 'adjustment', transactionId }));
    expect(paddle.subscriptions.get(subscription.id)?.status).toBe('active');
    expect(await db.selectFrom('billing_refunds').selectAll().execute()).toEqual([]);
    paddle.adjustments.set(transactionId, [
      reduction,
      adjustment('adj_support', 'refund', 'approved', 'full'),
    ]);
    await run(billing.notify({ kind: 'adjustment', transactionId }));
    expect(paddle.subscriptions.get(subscription.id)?.status).toBe('canceled');
  });

  test('a share of a payment is refunded from each of its line items, rounded down', async () => {
    const { transactionId } = await subscribe('ultra');
    await run(
      grantPriceReduction(db, paddle.client, {
        userId: 'alice',
        transactionId,
        percent: 40,
        reason: 'Boxes were unavailable for twelve days',
      }),
    );
    expect(paddle.reductions).toEqual([
      {
        transactionId,
        parts: [
          { itemId: `txnitm_${transactionId}_plan`, amount: 1200 },
          { itemId: `txnitm_${transactionId}_pools`, amount: 400 },
        ],
      },
    ]);
  });

  test('a reduction Paddle did not answer holds the plan until the operator records it', async () => {
    const { transactionId, subscription } = await subscribe('ultra');
    paddle.answerReductions = 'silence';
    const request = { userId: 'alice', transactionId, percent: 100, reason: 'Down all month' };
    expect(await code(grantPriceReduction(db, paddle.client, request))).toBe('paddle');
    // Paddle made it after all, and approved it before anyone knew its id.
    paddle.adjustments.set(transactionId, [
      adjustment('adj_unanswered', 'refund', 'approved', 'full'),
    ]);
    await run(billing.notify({ kind: 'adjustment', transactionId }));
    expect(paddle.subscriptions.get(subscription.id)?.status).toBe('active');
    await run(
      recordPriceReduction(db, paddle.client, {
        userId: 'alice',
        transactionId,
        adjustmentId: 'adj_unanswered',
      }),
    );
    await run(billing.notify({ kind: 'adjustment', transactionId }));
    expect(paddle.subscriptions.get(subscription.id)?.status).toBe('active');
    expect(
      await db.selectFrom('price_reductions').select(['transaction_id', 'adjustment_id']).execute(),
    ).toEqual([{ transaction_id: transactionId, adjustment_id: 'adj_unanswered' }]);
  });

  test("a reduction Paddle refuses leaves no record, and only the account's own payment is reduced", async () => {
    const { transactionId } = await subscribe('ultra');
    paddle.answerReductions = 'refuse';
    const request = { userId: 'alice', transactionId, percent: 50, reason: 'Slow for a week' };
    expect(await code(grantPriceReduction(db, paddle.client, request))).toBe('paddle');
    expect(await db.selectFrom('price_reductions').selectAll().execute()).toEqual([]);
    paddle.answerReductions = 'grant';
    const refused = await Effect.runPromise(
      Effect.result(grantPriceReduction(db, paddle.client, { ...request, userId: 'bob' })),
    );
    expect(Result.isFailure(refused) && refused.failure).toEqual(
      new PriceReductionError({ code: 'not_the_accounts' }),
    );
    expect(
      await code(
        recordPriceReduction(db, paddle.client, {
          userId: 'alice',
          transactionId,
          adjustmentId: 'adj_none',
        }),
      ),
    ).toBe('other');
    expect(paddle.reductions).toEqual([]);
  });

  /** Paddle's answer to the refund already asked for, as its notification brings it. */
  async function decide(transactionId: string, status: 'approved' | 'rejected'): Promise<void> {
    const made = paddle.adjustments.get(transactionId) ?? [];
    paddle.adjustments.set(
      transactionId,
      made.map((each) => ({ ...each, status })),
    );
    await run(billing.notify({ kind: 'adjustment', transactionId }));
  }

  test("an in-app refund's own adjustment settles that refund and refunds nothing more", async () => {
    const { transactionId } = await subscribe('pro');
    await run(billing.refund('alice'));
    const claim = () =>
      db
        .selectFrom('billing_refunds')
        .select(['user_id', 'customer_id', 'card', 'refunded_at', 'adjustment_id', 'amount'])
        .execute();
    const before = await claim();
    await decide(transactionId, 'approved');
    expect(await claim()).toEqual(before);
    expect(paddle.refunded).toEqual([transactionId]);
  });

  test('a refund reads as waiting for Paddle, then as Paddle decides it', async () => {
    const { transactionId } = await subscribe('pro');
    expect((await run(billing.read('alice'))).refunded).toBeNull();
    await run(billing.refund('alice'));
    const asked = await run(billing.read('alice'));
    expect([asked.plan, asked.ended?.plan]).toEqual(['none', 'pro']);
    expect(asked.refunded).toMatchObject({ status: 'pending', amount: 3000, currency: 'USD' });
    announced = [];
    await decide(transactionId, 'approved');
    expect((await run(billing.read('alice'))).refunded?.status).toBe('approved');
    expect(announced).toEqual(['alice']);
    // An older answer, still waiting, does not undo the decision.
    const made = paddle.adjustments.get(transactionId) ?? [];
    paddle.adjustments.set(
      transactionId,
      made.map((each) => ({ ...each, status: 'pending_approval' })),
    );
    await run(billing.notify({ kind: 'adjustment', transactionId }));
    expect((await run(billing.read('alice'))).refunded?.status).toBe('approved');
    // A plan bought since is what the screen is about.
    await subscribe('pro');
    expect((await run(billing.read('alice'))).refunded).toBeNull();
  });

  test('a refund of part of a payment is followed by its own amount', async () => {
    const { transactionId } = await subscribe('ultra');
    const row = await db.selectFrom('subscriptions').selectAll().executeTakeFirstOrThrow();
    // A quarter of the room over the whole period: a quarter of the payment stays.
    const period = Number(row.period_ends_at) - Number(row.first_billed_at);
    await db.updateTable('subscriptions').set({ pool_use: period }).execute();
    await run(billing.refund('alice'));
    expect((await run(billing.read('alice'))).refunded?.amount).toBe(2250);
    await decide(transactionId, 'approved');
    expect((await run(billing.read('alice'))).refunded).toMatchObject({
      status: 'approved',
      amount: 2250,
    });
  });

  test('a refund Paddle refuses stays shown, and one made in its place takes over', async () => {
    const { transactionId } = await subscribe('pro');
    await run(billing.refund('alice'));
    await decide(transactionId, 'rejected');
    expect((await run(billing.read('alice'))).refunded?.status).toBe('refused');
    await subscribe('pro');
    expect((await run(billing.read('alice'))).refunded?.status).toBe('refused');
    // An operator asks Paddle again.
    paddle.adjustments.set(transactionId, [
      ...(paddle.adjustments.get(transactionId) ?? []),
      adjustment('adj_again', 'refund', 'pending_approval', 'full'),
    ]);
    await run(billing.notify({ kind: 'adjustment', transactionId }));
    expect((await run(billing.read('alice'))).refunded?.status).toBe('pending');
  });

  test('a refund Paddle never answered, or whose notification was lost, is read back', async () => {
    const { transactionId } = await subscribe('pro');
    paddle.client.refundTransaction = () =>
      Effect.fail(
        new PaddleError({ operation: 'refund', status: null, code: null, message: 'timed out' }),
      );
    await run(billing.refund('alice'));
    expect((await run(billing.read('alice'))).refunded).toMatchObject({
      status: 'pending',
      amount: 3000,
    });
    // Nothing there yet: it still waits, and nobody is told otherwise.
    announced = [];
    await run(billing.followRefunds());
    expect(announced).toEqual([]);
    paddle.adjustments.set(transactionId, [adjustment('adj_late', 'refund', 'approved', 'full')]);
    await run(billing.followRefunds());
    expect((await run(billing.read('alice'))).refunded?.status).toBe('approved');
    expect(announced).toEqual(['alice']);
  });

  test("a refund Paddle's support gives is shown as approved, and a chargeback as no refund", async () => {
    const { transactionId } = await subscribe('pro');
    paddle.adjustments.set(transactionId, [adjustment('adj_given', 'refund', 'approved', 'full')]);
    await run(billing.notify({ kind: 'adjustment', transactionId }));
    expect((await run(billing.read('alice'))).refunded).toMatchObject({
      status: 'approved',
      amount: 3000,
    });
    await db.deleteFrom('billing_refunds').execute();
    const again = await subscribe('pro');
    paddle.adjustments.set(again.transactionId, [
      adjustment('adj_disputed', 'chargeback', 'approved', 'full'),
    ]);
    await run(billing.notify({ kind: 'adjustment', transactionId: again.transactionId }));
    const read = await run(billing.read('alice'));
    expect([read.plan, read.refunded]).toEqual(['none', null]);
  });

  test('a refund whose cancellation Paddle refuses leaves the cancellation owed', async () => {
    const { subscription } = await subscribe('pro');
    const cancel = paddle.client.cancelSubscription;
    paddle.client.cancelSubscription = () =>
      Effect.fail(new PaddleError({ operation: 'cancel', status: null, code: null, message: '' }));
    await run(billing.refund('alice'));
    expect(
      await db.selectFrom('subscription_cancellations').select('subscription_id').execute(),
    ).toEqual([{ subscription_id: subscription.id }]);
    paddle.client.cancelSubscription = cancel;
    await run(billing.drainCancellations());
    expect(paddle.subscriptions.get(subscription.id)?.status).toBe('canceled');
    // Refunded once, not again by the drain.
    expect(paddle.refunded).toHaveLength(1);
  });

  test("an erased account's subscription is cancelled at once, and kept owed until it is", async () => {
    const { subscription } = await subscribe('ultra');
    await queueSubscriptionCancellation(db, 'alice', Date.now());
    // The erasure deletes the account; the owed cancellation outlives it.
    await db.deleteFrom('users').where('id', '=', 'alice').execute();
    const cancel = paddle.client.cancelSubscription;
    let refuse = true;
    paddle.client.cancelSubscription = (id, effective) =>
      refuse
        ? Effect.fail(
            new PaddleError({ operation: 'cancel', status: null, code: null, message: '' }),
          )
        : cancel(id, effective);
    await run(billing.drainCancellations());
    expect(await db.selectFrom('subscription_cancellations').selectAll().execute()).toHaveLength(1);
    refuse = false;
    await run(billing.drainCancellations());
    expect(paddle.subscriptions.get(subscription.id)?.status).toBe('canceled');
    expect(await db.selectFrom('subscription_cancellations').selectAll().execute()).toEqual([]);
  });

  test('without Paddle the account is free and nothing is for sale', async () => {
    const off = createBillingService({
      db,
      boxHosts,
      config: undefined,
      paddle: null,
      logger: createLogger('billing-test'),
      announce: (userId) => Effect.sync(() => announced.push(userId)),
      waitlist: false,
    });
    const read = await run(off.read('alice'));
    expect(read.waitlist).toBeNull();
    // A server that sells no plan ends no trial.
    expect([read.available, read.plan, read.machines.limit, read.room]).toEqual([
      false,
      'trial',
      3,
      0,
    ]);
    expect(await code(off.checkout('alice', 'pro', SUPPORTED))).toBe('billing_unavailable');
    expect(off.verify('ts=1;h1=00', '{}')).toBe(false);
    expect(off.clientToken).toBeNull();

    // An unlimited account places boxes there, so it reads what the hosts hold.
    hostRoom = new Map<string, number | 'down'>([['host-a', 6]]);
    expect((await run(off.read('alice'))).room).toBe(0);
    await db.updateTable('users').set({ privileged_at: 1 }).where('id', '=', 'alice').execute();
    expect((await run(off.read('alice'))).room).toBe(6);
  });
});
