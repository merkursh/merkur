import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Effect, Redacted, Result } from 'effect';

import type { PaddleConfig } from '../config';
import { createPaddleClient, PaddleError } from './paddle-client';

/** Paddle's API as far as the client reads it, answering with Paddle's own field names. */
const requests: Array<{ method: string; path: string; body: unknown; auth: string | null }> = [];
let server: ReturnType<typeof Bun.serve>;

const SUBSCRIPTION = {
  id: 'sub_01hv8x',
  status: 'active',
  customer_id: 'ctm_01hv8x',
  address_id: 'add_01hv8x',
  currency_code: 'USD',
  created_at: '2026-11-27T10:00:00.000000Z',
  updated_at: '2026-11-27T10:05:00.123456Z',
  started_at: '2026-11-27T10:00:00.000000Z',
  first_billed_at: '2026-11-27T10:00:00.000000Z',
  next_billed_at: '2026-12-27T10:00:00.000000Z',
  paused_at: null,
  canceled_at: null,
  current_billing_period: {
    starts_at: '2026-11-27T10:00:00.000000Z',
    ends_at: '2026-12-27T10:00:00.000000Z',
  },
  scheduled_change: {
    action: 'cancel',
    effective_at: '2026-12-27T10:00:00.000000Z',
    resume_at: null,
  },
  items: [
    { status: 'active', quantity: 1, price: { id: 'pri_ultra', product_id: 'pro_1' } },
    { status: 'active', quantity: 2, price: { id: 'pri_quarter', product_id: 'pro_1' } },
    { status: 'inactive', quantity: 1, price: { id: 'pri_pro', product_id: 'pro_1' } },
  ],
  custom_data: { account: 'whoever' },
};

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const text = await request.text();
      requests.push({
        method: request.method,
        path: `${url.pathname}${url.search}`,
        body: text.length === 0 ? null : JSON.parse(text),
        auth: request.headers.get('authorization'),
      });
      if (url.pathname === '/subscriptions/sub_01hv8x') {
        return Response.json({ data: SUBSCRIPTION, meta: { request_id: 'r' } });
      }
      if (url.pathname === '/pricing-preview') {
        // Paddle's answer as it sends it, trimmed: an address it cannot place has no address.
        // SAFETY: the client under test sends this body, and its test names the address in it.
        const placed = (JSON.parse(text) as { customer_ip_address: string }).customer_ip_address;
        return Response.json({
          data: {
            customer_ip_address: placed,
            address: placed === '10.0.0.5' ? null : { postal_code: '', country_code: 'DE' },
            currency_code: placed === '10.0.0.5' ? 'USD' : 'EUR',
            details: { line_items: [] },
          },
          meta: { request_id: 'r' },
        });
      }
      if (url.pathname === '/transactions' && request.method === 'POST') {
        return Response.json(
          {
            data: {
              id: 'txn_01hv8x',
              status: 'ready',
              subscription_id: null,
              checkout: { url: 'https://merkur.test/pay?_ptxn=txn_01hv8x' },
              payments: [],
            },
          },
          { status: 201 },
        );
      }
      if (url.pathname === '/transactions/txn_paid') {
        return Response.json({
          data: {
            id: 'txn_paid',
            status: 'completed',
            subscription_id: 'sub_01hv8x',
            checkout: null,
            payments: [
              { status: 'error', method_details: null },
              {
                status: 'captured',
                method_details: {
                  type: 'card',
                  card: { type: 'visa', last4: '4242', expiry_month: 5, expiry_year: 2031 },
                },
              },
            ],
            currency_code: 'USD',
            details: {
              totals: { subtotal: '2479', tax: '521', total: '3000', currency_code: 'USD' },
              // A business added its VAT number afterwards: Paddle refunded the tax.
              adjusted_totals: { subtotal: '2479', tax: '0', total: '2479', currency_code: 'USD' },
              line_items: [
                {
                  id: 'txnitm_01hv8x',
                  price_id: 'pri_ultra',
                  quantity: 1,
                  totals: { subtotal: '2479', tax: '521', total: '3000' },
                },
              ],
            },
          },
        });
      }
      if (url.pathname === '/transactions/txn_refunded') {
        return Response.json({
          data: {
            id: 'txn_refunded',
            status: 'completed',
            subscription_id: 'sub_01hv8x',
            checkout: null,
            payments: [
              {
                status: 'captured',
                method_details: {
                  type: 'card',
                  card: { type: 'visa', last4: '4242', expiry_month: 5, expiry_year: 2031 },
                },
              },
            ],
            adjustments: [
              {
                id: 'adj_01hv8x',
                action: 'refund',
                status: 'approved',
                type: 'full',
                transaction_id: 'txn_refunded',
                subscription_id: 'sub_01hv8x',
                customer_id: 'ctm_01hv8x',
                reason: 'Asked Paddle for a refund',
                currency_code: 'USD',
                totals: { subtotal: '2500', tax: '500', total: '3000' },
              },
            ],
          },
        });
      }
      if (url.pathname === '/transactions/txn_plain') {
        return Response.json({
          data: {
            id: 'txn_plain',
            status: 'completed',
            subscription_id: 'sub_01hv8x',
            checkout: null,
            payments: [],
          },
        });
      }
      if (url.pathname === '/adjustments' && request.method === 'POST') {
        return Response.json({
          data: {
            id: 'adj_01hv8x',
            action: 'refund',
            type: 'full',
            status: 'pending_approval',
            currency_code: 'EUR',
            totals: { subtotal: '840', tax: '160', total: '1000' },
          },
        });
      }
      return Response.json(
        { error: { type: 'request_error', code: 'not_found', detail: 'Entity not found' } },
        { status: 404 },
      );
    },
  });
});

afterAll(() => {
  server.stop(true);
});

function client() {
  const config: PaddleConfig = {
    environment: 'sandbox',
    apiOrigin: `http://127.0.0.1:${server.port}`,
    apiKey: Redacted.make('pdl_sdbx_apikey_test'),
    webhookSecret: Redacted.make('pdl_ntfset_secret_for_tests'),
    clientToken: `test_${'a'.repeat(27)}`,
    prices: { pro: 'pri_pro', ultra: 'pri_ultra', machine: 'pri_machine', quarter: 'pri_quarter' },
    checkoutUrl: 'https://merkur.test/pay',
  };
  return createPaddleClient(config);
}

describe('Paddle client', () => {
  test('a subscription is read down to its active items, period and scheduled cancellation', async () => {
    const subscription = await Effect.runPromise(client().getSubscription('sub_01hv8x'));
    expect(subscription).toEqual({
      id: 'sub_01hv8x',
      status: 'active',
      customerId: 'ctm_01hv8x',
      currency: 'USD',
      items: [
        { priceId: 'pri_ultra', quantity: 1 },
        { priceId: 'pri_quarter', quantity: 2 },
      ],
      firstBilledAt: Date.parse('2026-11-27T10:00:00Z'),
      periodEndsAt: Date.parse('2026-12-27T10:00:00Z'),
      cancelAt: Date.parse('2026-12-27T10:00:00Z'),
      canceledAt: null,
      updatedAt: Date.parse('2026-11-27T10:05:00.123Z'),
    });
    expect(requests.at(-1)?.auth).toBe('Bearer pdl_sdbx_apikey_test');
  });

  test('a checkout is opened on the website with the items asked for', async () => {
    const created = await Effect.runPromise(
      client().createCheckout(
        [{ priceId: 'pri_ultra', quantity: 1 }],
        'user-1',
        'https://merkur.test/pay',
      ),
    );
    expect(created).toEqual({ id: 'txn_01hv8x', url: 'https://merkur.test/pay?_ptxn=txn_01hv8x' });
    expect(requests.at(-1)?.body).toEqual({
      items: [{ price_id: 'pri_ultra', quantity: 1 }],
      custom_data: { account: 'user-1' },
      checkout: { url: 'https://merkur.test/pay' },
    });
  });

  test('a price preview names where Paddle places the address, and what it bills there', async () => {
    const placed = await Effect.runPromise(client().previewLocale('pri_pro', '85.214.132.117'));
    expect(placed).toEqual({ country: 'DE', currency: 'EUR' });
    expect(requests.at(-1)?.body).toEqual({
      items: [{ price_id: 'pri_pro', quantity: 1 }],
      customer_ip_address: '85.214.132.117',
    });
    const unplaced = await Effect.runPromise(client().previewLocale('pri_pro', '10.0.0.5'));
    expect(unplaced).toEqual({ country: null, currency: 'USD' });
  });

  test('a transaction names the card its captured payment used', async () => {
    expect(await Effect.runPromise(client().getTransaction('txn_paid'))).toEqual({
      id: 'txn_paid',
      status: 'completed',
      subscriptionId: 'sub_01hv8x',
      card: 'visa:4242:5/2031',
    });
  });

  test("a transaction's adjustments are read with it, and none is an empty list", async () => {
    expect(await Effect.runPromise(client().getAdjustments('txn_refunded'))).toEqual({
      transaction: {
        id: 'txn_refunded',
        status: 'completed',
        subscriptionId: 'sub_01hv8x',
        card: 'visa:4242:5/2031',
      },
      adjustments: [
        {
          id: 'adj_01hv8x',
          action: 'refund',
          status: 'approved',
          type: 'full',
          amount: 3000,
          currency: 'USD',
        },
      ],
    });
    expect(requests.at(-1)?.path).toBe('/transactions/txn_refunded?include=adjustment');
    const plain = await Effect.runPromise(client().getAdjustments('txn_plain'));
    expect(plain.adjustments).toEqual([]);
  });

  test('a payment is read as its one line item and what of it is left to refund', async () => {
    expect(await Effect.runPromise(client().getPayment('txn_paid'))).toEqual({
      card: 'visa:4242:5/2031',
      itemId: 'txnitm_01hv8x',
      refundable: 2479,
    });
  });

  test('a refund asks for the whole payment, or part of its line item with tax included', async () => {
    // The answer is Paddle's own adjustment, most often still to be approved.
    expect(await Effect.runPromise(client().refundTransaction('txn_paid', null))).toEqual({
      id: 'adj_01hv8x',
      action: 'refund',
      status: 'pending_approval',
      type: 'full',
      amount: 1000,
      currency: 'EUR',
    });
    expect(requests.at(-1)?.body).toMatchObject({
      action: 'refund',
      type: 'full',
      transaction_id: 'txn_paid',
    });
    await Effect.runPromise(
      client().refundTransaction('txn_paid', { itemId: 'txnitm_01hv8x', amount: 2313 }),
    );
    expect(requests.at(-1)?.body).toMatchObject({
      action: 'refund',
      type: 'partial',
      transaction_id: 'txn_paid',
      tax_mode: 'internal',
      items: [{ item_id: 'txnitm_01hv8x', type: 'partial', amount: '2313' }],
    });
  });

  test("a payment's line items are read with their totals, tax included", async () => {
    expect(await Effect.runPromise(client().getLineItems('txn_paid'))).toEqual([
      { itemId: 'txnitm_01hv8x', amount: 3000 },
    ]);
  });

  test('a price reduction refunds the whole payment or shares of its items, and answers its id', async () => {
    const reason = 'Boxes were unavailable for six days';
    expect(await Effect.runPromise(client().reduceTransaction('txn_paid', null, reason))).toBe(
      'adj_01hv8x',
    );
    expect(requests.at(-1)?.body).toEqual({
      action: 'refund',
      type: 'full',
      transaction_id: 'txn_paid',
      reason,
    });
    await Effect.runPromise(
      client().reduceTransaction('txn_paid', [{ itemId: 'txnitm_01hv8x', amount: 600 }], reason),
    );
    expect(requests.at(-1)?.body).toEqual({
      action: 'refund',
      type: 'partial',
      transaction_id: 'txn_paid',
      reason,
      tax_mode: 'internal',
      items: [{ item_id: 'txnitm_01hv8x', type: 'partial', amount: '600' }],
    });
  });

  test("Paddle's refusal is a PaddleError carrying its code", async () => {
    const result = await Effect.runPromise(Effect.result(client().getSubscription('sub_gone')));
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure).toBeInstanceOf(PaddleError);
      expect([result.failure.status, result.failure.code]).toEqual([404, 'not_found']);
    }
  });
});
