import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { Effect, Layer } from 'effect';
import { Elysia } from 'elysia';
import type { Kysely } from 'kysely';

import { DatabaseService } from '../../db/client';
import { createMigratedKyselyDatabase } from '../../db/migrate';
import type { DatabaseSchema } from '../../db/types';
import { createLogger } from '../../logger';
import type { runServerProgram } from '../../runtime';
import {
  BillingError,
  type BillingService,
  BillingServiceTag,
} from '../../services/billing-service';
import type { BrowserNotice } from '../../services/browser-notices';
import { PaddleError } from '../../services/paddle-client';
import type { PaddleNotification } from '../../services/paddle-webhook';
import { verifyPaddleSignature } from '../../services/paddle-webhook';
import { type RateLimitCheck, RateLimitServiceTag } from '../../services/rate-limit-service';
import {
  type RoomWaitlistService,
  RoomWaitlistServiceTag,
  WaitlistError,
} from '../../services/room-waitlist';
import {
  type AccountTraits,
  type RybbitReporter,
  RybbitReporterTag,
} from '../../services/rybbit-reporter';
import { apiErrorPlugin } from '../api-errors';
import { billingRoutesPlugin } from './billing-routes';

const SECRET = 'pdl_ntfset_secret_for_route_tests';
const TRIAL = {
  available: true,
  plan: 'trial',
  trialEndsAt: 7 * 24 * 60 * 60 * 1000,
  unlimited: false,
  status: null,
  currency: null,
  extraMachines: 0,
  extraQuarters: 0,
  pools: { total: 0, used: 0 },
  machines: { used: 1, limit: 3 },
  periodEndsAt: null,
  cancelAt: null,
  ended: null,
  refunded: null,
  refund: null,
  room: 12,
  waitlist: 0,
  heldUntil: null,
} as const;

/** What the routes told Rybbit, in order. */
type Reported =
  | { readonly step: string; readonly userId: string; readonly properties: unknown }
  | { readonly traits: AccountTraits; readonly userId: string };

function recordingReporter(reported: Reported[]): RybbitReporter {
  return {
    enabled: true,
    signedUp: () => Effect.die(new Error('unexpected sign-up')),
    step: (step, userId, _visitor, properties) =>
      Effect.sync(() => void reported.push({ step, userId, properties })),
    setTraits: (userId, traits) =>
      Effect.sync(() => {
        reported.push({ userId, traits });
        return true;
      }),
    erase: () => Effect.succeed(true),
  };
}

function makeApp(
  billing: Partial<BillingService>,
  allowed = true,
  reported: Reported[] = [],
  db: Kysely<DatabaseSchema> | null = null,
  checked: RateLimitCheck[] = [],
  waitlist: Partial<RoomWaitlistService> = {},
) {
  const unexpected = () => Effect.die(new Error('unexpected billing call'));
  const list: RoomWaitlistService = {
    available: true,
    join: unexpected,
    leave: unexpected,
    requestCode: unexpected,
    confirm: unexpected,
    notify: unexpected,
    ...waitlist,
  };
  const service: BillingService = {
    read: () => Effect.succeed(TRIAL),
    checkout: unexpected,
    changePlan: unexpected,
    setExtraQuarters: unexpected,
    setExtraMachines: unexpected,
    portal: unexpected,
    refund: unexpected,
    cancelAtPeriodEnd: unexpected,
    confirmEnded: unexpected,
    verify: (signature, body) => verifyPaddleSignature(signature, body, SECRET),
    notify: unexpected,
    drainCancellations: unexpected,
    followRefunds: unexpected,
    expireCheckouts: unexpected,
    clientToken: `test_${'a'.repeat(27)}`,
    offer: unexpected,
    ...billing,
  };
  const layer = Layer.mergeAll(
    Layer.succeed(BillingServiceTag, service),
    Layer.succeed(RoomWaitlistServiceTag, list),
    Layer.succeed(RybbitReporterTag, recordingReporter(reported)),
    ...(db === null ? [] : [Layer.succeed(DatabaseService, db)]),
    Layer.succeed(RateLimitServiceTag, {
      consume: (check) => {
        checked.push(check);
        return Effect.succeed(
          allowed ? { allowed: true } : { allowed: false, retryAfterMs: 1_000 },
        );
      },
    }),
  );
  // SAFETY: the routes need billing, the rate limiter and the reporter, and a
  // purchase the database, which `layer` provides.
  const run = ((program) =>
    Effect.runPromise(
      Effect.provide(program as Effect.Effect<unknown, unknown, never>, layer),
    )) as typeof runServerProgram;
  return new Elysia({ normalize: false }).use(apiErrorPlugin).use(
    billingRoutesPlugin({
      runServerProgram: run,
      authorizeRequest: async (request) =>
        request.headers.get('authorization') === 'Bearer token'
          ? { userId: 'user-1', delegationId: 'd-1', delegationExpiresAt: Date.now() + 60_000 }
          : null,
      logger: createLogger('billing-routes-test'),
      trustedProxyHops: 0,
    }),
  );
}

function webhook(body: string, signature: string | null) {
  const headers = new Headers({ 'content-type': 'application/json' });
  if (signature !== null) headers.set('paddle-signature', signature);
  return new Request('http://merkur.test/api/paddle/webhook', { method: 'POST', headers, body });
}

function signed(body: string): string {
  const ts = '1764244800';
  return `ts=${ts};h1=${createHmac('sha256', SECRET).update(`${ts}:${body}`).digest('hex')}`;
}

/** The bodies the billing routes take; a plan the schema refuses is sent on purpose. */
type BillingRequestBody =
  | { readonly plan: string; readonly missing?: readonly string[] }
  | { readonly extraQuarters: number }
  | { readonly extraMachines: number }
  | { readonly quarters: number };

function call(
  method: string,
  path: string,
  body: BillingRequestBody | null = null,
  signedIn = true,
) {
  const headers = new Headers();
  if (signedIn) headers.set('authorization', 'Bearer token');
  if (body !== null) headers.set('content-type', 'application/json');
  return new Request(`http://merkur.test${path}`, {
    method,
    headers,
    body: body === null ? null : JSON.stringify(body),
  });
}

describe('billing routes', () => {
  test('a notification signed over its exact bytes is handed on; anything else is not', async () => {
    const notified: PaddleNotification[] = [];
    const app = makeApp({
      notify: (n) =>
        Effect.sync(() => {
          notified.push(n);
          return null;
        }),
    });
    const body = JSON.stringify({
      event_type: 'subscription.updated',
      data: { id: 'sub_01abc', status: 'active' },
    });

    expect((await app.handle(webhook(body, signed(body)))).status).toBe(204);
    expect(notified).toEqual([
      { kind: 'subscription', subscriptionId: 'sub_01abc', transactionId: null },
    ]);
    // Reformatted JSON is a different body: the signature no longer covers it.
    const reformatted = JSON.stringify(JSON.parse(body), null, 2);
    expect((await app.handle(webhook(reformatted, signed(body)))).status).toBe(401);
    expect((await app.handle(webhook(body, null))).status).toBe(401);
    expect((await app.handle(webhook('{"x":1}', signed('{"x":1}')))).status).toBe(400);
    expect(notified).toHaveLength(1);
  });

  test('a purchase is reported with the account counted as paying at once', async () => {
    const db = await createMigratedKyselyDatabase<DatabaseSchema>(':memory:');
    try {
      await db
        .insertInto('users')
        .values({
          id: 'user-1',
          username: 'user-1',
          opaque_registration_record: 'record',
          root_public_key: 'key',
          root_key_commitment: 'commitment',
          root_epoch: 1,
          root_envelope_nonce: 'nonce',
          root_envelope_ciphertext: 'ciphertext',
          created_at: Date.UTC(2026, 10, 30),
        })
        .execute();
      await db
        .insertInto('subscriptions')
        .values({
          user_id: 'user-1',
          subscription_id: 'sub_01abc',
          customer_id: 'ctm_01abc',
          status: 'active',
          plan: 'ultra',
          first_plan: 'ultra',
          first_transaction_id: 'txn_01abc',
          paddle_updated_at: 1,
        })
        .execute();
      const reported: Reported[] = [];
      const purchase = { userId: 'user-1', plan: 'ultra' } as const;
      const app = makeApp({ notify: () => Effect.succeed(purchase) }, true, reported, db);
      const body = JSON.stringify({
        event_type: 'subscription.created',
        data: { id: 'sub_01abc', transaction_id: 'txn_01abc' },
      });
      expect((await app.handle(webhook(body, signed(body)))).status).toBe(204);
      expect(reported).toEqual([
        { step: 'purchase', userId: 'user-1', properties: { plan: 'ultra' } },
        { userId: 'user-1', traits: { plan: 'ultra', paying: true, registered: '2026-11' } },
      ]);
      // A repeat Paddle sends binds nothing, so it reports nothing.
      reported.length = 0;
      const repeat = makeApp({ notify: () => Effect.succeed(null) }, true, reported, db);
      expect((await repeat.handle(webhook(body, signed(body)))).status).toBe(204);
      expect(reported).toEqual([]);
    } finally {
      await db.destroy();
    }
  });

  test('a notification the server could not apply is answered 503, for Paddle to send again', async () => {
    const app = makeApp({
      notify: () =>
        Effect.fail(
          new PaddleError({ operation: 'get', status: null, code: null, message: 'down' }),
        ),
    });
    const body = JSON.stringify({ event_type: 'subscription.updated', data: { id: 'sub_01abc' } });
    expect((await app.handle(webhook(body, signed(body)))).status).toBe(503);
  });

  test("the website's checkout page reads Paddle.js's token, without an account", async () => {
    const answer = await makeApp({}).handle(call('GET', '/api/billing/paddle', null, false));
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ clientToken: `test_${'a'.repeat(27)}` });
    const off = await makeApp({ clientToken: null }).handle(
      call('GET', '/api/billing/paddle', null, false),
    );
    expect(off.status).toBe(404);
  });

  test("the website reads a visitor's offer, where Paddle bills them and the room on sale, without an account", async () => {
    const asked: string[] = [];
    const checked: RateLimitCheck[] = [];
    const placed = await makeApp(
      {
        offer: (clientIp) => {
          asked.push(clientIp);
          return Effect.succeed({ locale: { country: 'DE', currency: 'EUR' }, room: 4 });
        },
      },
      true,
      [],
      null,
      checked,
    ).handle(call('GET', '/api/billing/offer', null, false));
    expect([placed.status, await placed.json()]).toEqual([
      200,
      { country: 'DE', currency: 'EUR', room: 4 },
    ]);
    // The test's requests carry no socket address, so the route asks with none.
    expect(asked).toEqual(['unknown']);
    // Each address has its own allowance, and every visitor together stays under Paddle's.
    expect(checked).toEqual([
      { key: 'billing:offer:unknown', limit: 30, windowMs: 600_000 },
      { key: 'billing:offer', limit: 200, windowMs: 60_000 },
    ]);

    const unplaced = await makeApp({
      offer: () => Effect.succeed({ locale: null, room: 0 }),
    }).handle(call('GET', '/api/billing/offer', null, false));
    expect(await unplaced.json()).toEqual({ country: null, currency: null, room: 0 });

    const limited = await makeApp(
      { offer: () => Effect.succeed({ locale: null, room: 0 }) },
      false,
    ).handle(call('GET', '/api/billing/offer', null, false));
    expect(limited.status).toBe(429);

    const off = await makeApp({
      offer: () => Effect.fail(new BillingError({ code: 'billing_unavailable' })),
    }).handle(call('GET', '/api/billing/offer', null, false));
    expect(off.status).toBe(503);
  });

  test("the account's own routes need the account, and map what billing refuses", async () => {
    expect((await makeApp({}).handle(call('GET', '/api/billing', null, false))).status).toBe(401);
    const read = await makeApp({}).handle(call('GET', '/api/billing'));
    expect([read.status, await read.json()]).toEqual([200, TRIAL]);

    const refused = (failure: BillingError | PaddleError) =>
      makeApp({ checkout: () => Effect.fail(failure) }).handle(
        call('POST', '/api/billing/checkout', { plan: 'ultra', missing: [] }),
      );
    for (const [failure, status, error] of [
      [new BillingError({ code: 'subscription_exists' }), 409, 'subscription_exists'],
      [new BillingError({ code: 'room_sold_out' }), 409, 'room_sold_out'],
      [new BillingError({ code: 'billing_unavailable' }), 503, 'billing_unavailable'],
      [
        new PaddleError({ operation: 'x', status: 400, code: 'payment_failed', message: '' }),
        409,
        'billing_refused',
      ],
      [
        new PaddleError({ operation: 'x', status: 401, code: 'forbidden', message: '' }),
        503,
        'billing_unavailable',
      ],
    ] as const) {
      const answer = await refused(failure);
      expect([answer.status, await answer.json()]).toEqual([status, { error }]);
    }
    const reported: Reported[] = [];
    const notices: BrowserNotice[] = [];
    const request = call('POST', '/api/billing/checkout', { plan: 'pro', missing: ['webgpu'] });
    request.headers.set('user-agent', 'Mozilla/5.0 Test');
    const checkout = await makeApp(
      {
        checkout: (_userId, _plan, notice) =>
          Effect.sync(() => {
            notices.push(notice);
            return 'https://merkur.test/pay?_ptxn=txn_1';
          }),
      },
      true,
      reported,
    ).handle(request);
    expect(await checkout.json()).toEqual({ url: 'https://merkur.test/pay?_ptxn=txn_1' });
    // The notice the plan list showed travels with the checkout, in the browser's own words.
    expect(notices).toEqual([
      { place: 'checkout', missing: ['webgpu'], userAgent: 'Mozilla/5.0 Test' },
    ]);
    // Only a checkout that opened is a step of the funnel.
    expect(reported).toEqual([
      { step: 'checkout_started', userId: 'user-1', properties: { plan: 'pro' } },
    ]);
    const limited = await makeApp({ setExtraQuarters: () => Effect.void }, false).handle(
      call('PUT', '/api/billing/pools', { extraQuarters: 2 }),
    );
    expect(limited.status).toBe(429);
    const machinesLimited = await makeApp({ setExtraMachines: () => Effect.void }, false).handle(
      call('PUT', '/api/billing/machines', { extraMachines: 2 }),
    );
    expect(machinesLimited.status).toBe(429);
    const trialPlan = await makeApp({}).handle(
      call('POST', '/api/billing/checkout', { plan: 'trial', missing: [] }),
    );
    expect(trialPlan.status).toBe(400);
    const unknownPlan = await makeApp({}).handle(
      call('POST', '/api/billing/checkout', { plan: 'free', missing: [] }),
    );
    expect(unknownPlan.status).toBe(400);
    // A checkout says what the browser was told, or it does not open.
    const unsaid = await makeApp({}).handle(call('POST', '/api/billing/checkout', { plan: 'pro' }));
    expect(unsaid.status).toBe(400);
  });

  test('an account takes a place on the box room waitlist, and leaves it, from its own routes', async () => {
    const asked: string[] = [];
    const routes = (available = true) =>
      makeApp(
        { read: () => Effect.succeed({ ...TRIAL, room: 0, waitlist: 4 }) },
        true,
        [],
        null,
        [],
        {
          join: (userId, quarters) =>
            available
              ? Effect.sync(() => void asked.push(`join ${userId} ${quarters}`))
              : Effect.fail(new WaitlistError({ code: 'waitlist_unavailable' })),
          leave: (userId) => Effect.sync(() => void asked.push(`leave ${userId}`)),
        },
      );
    const joined = await routes().handle(call('POST', '/api/billing/waitlist', { quarters: 4 }));
    expect([joined.status, (await joined.json()).waitlist]).toEqual([200, 4]);
    const left = await routes().handle(call('DELETE', '/api/billing/waitlist'));
    expect(left.status).toBe(200);
    expect(asked).toEqual(['join user-1 4', 'leave user-1']);
    // Only a quarter pool or Ultra's whole pool is waited for.
    const odd = await routes().handle(call('POST', '/api/billing/waitlist', { quarters: 2 }));
    expect(odd.status).toBe(400);
    const signedOut = await routes().handle(
      call('POST', '/api/billing/waitlist', { quarters: 1 }, false),
    );
    expect(signedOut.status).toBe(401);
    const off = await routes(false).handle(call('POST', '/api/billing/waitlist', { quarters: 1 }));
    expect([off.status, await off.json()]).toEqual([503, { error: 'waitlist_unavailable' }]);
  });
});
