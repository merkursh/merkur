import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { Effect, Layer } from 'effect';
import { Elysia } from 'elysia';

import { createLogger } from '../../logger';
import type { runServerProgram } from '../../runtime';
import {
  BillingError,
  type BillingService,
  BillingServiceTag,
} from '../../services/billing-service';
import { PaddleError } from '../../services/paddle-client';
import type { PaddleNotification } from '../../services/paddle-webhook';
import { verifyPaddleSignature } from '../../services/paddle-webhook';
import { RateLimitServiceTag } from '../../services/rate-limit-service';
import { apiErrorPlugin } from '../api-errors';
import { billingRoutesPlugin } from './billing-routes';

const SECRET = 'pdl_ntfset_secret_for_route_tests';
const FREE = {
  available: true,
  plan: 'free',
  unlimited: false,
  status: null,
  extraPools: 0,
  pools: { total: 0, used: 0 },
  machines: { used: 1, limit: 3 },
  periodEndsAt: null,
  cancelAt: null,
  refund: null,
} as const;

function makeApp(billing: Partial<BillingService>, allowed = true) {
  const unexpected = () => Effect.die(new Error('unexpected billing call'));
  const service: BillingService = {
    read: () => Effect.succeed(FREE),
    checkout: unexpected,
    changePlan: unexpected,
    setExtraPools: unexpected,
    portal: unexpected,
    refund: unexpected,
    cancelAtPeriodEnd: unexpected,
    confirmEnded: unexpected,
    verify: (signature, body) => verifyPaddleSignature(signature, body, SECRET),
    notify: unexpected,
    drainCancellations: unexpected,
    clientToken: `test_${'a'.repeat(27)}`,
    ...billing,
  };
  const layer = Layer.mergeAll(
    Layer.succeed(BillingServiceTag, service),
    Layer.succeed(RateLimitServiceTag, {
      consume: () =>
        Effect.succeed(allowed ? { allowed: true } : { allowed: false, retryAfterMs: 1_000 }),
    }),
  );
  // SAFETY: the routes need only billing and the rate limiter, which `layer` provides.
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
type BillingRequestBody = { readonly plan: string } | { readonly extraPools: number };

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
    const app = makeApp({ notify: (n) => Effect.sync(() => void notified.push(n)) });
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

  test("the account's own routes need the account, and map what billing refuses", async () => {
    expect((await makeApp({}).handle(call('GET', '/api/billing', null, false))).status).toBe(401);
    const read = await makeApp({}).handle(call('GET', '/api/billing'));
    expect([read.status, await read.json()]).toEqual([200, FREE]);

    const refused = (failure: BillingError | PaddleError) =>
      makeApp({ checkout: () => Effect.fail(failure) }).handle(
        call('POST', '/api/billing/checkout', { plan: 'ultra' }),
      );
    for (const [failure, status, error] of [
      [new BillingError({ code: 'subscription_exists' }), 409, 'subscription_exists'],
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
    const checkout = await makeApp({
      checkout: () => Effect.succeed('https://merkur.test/pay?_ptxn=txn_1'),
    }).handle(call('POST', '/api/billing/checkout', { plan: 'pro' }));
    expect(await checkout.json()).toEqual({ url: 'https://merkur.test/pay?_ptxn=txn_1' });
    const limited = await makeApp({ setExtraPools: () => Effect.void }, false).handle(
      call('PUT', '/api/billing/pools', { extraPools: 2 }),
    );
    expect(limited.status).toBe(429);
    const unknownPlan = await makeApp({}).handle(
      call('POST', '/api/billing/checkout', { plan: 'free' }),
    );
    expect(unknownPlan.status).toBe(400);
  });
});
