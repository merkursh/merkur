import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';

import { readPaddleNotification, verifyPaddleSignature } from './paddle-webhook';

const SECRET = 'pdl_ntfset_01h000000000000000000000_secret';
const BODY = JSON.stringify({
  event_id: 'evt_1',
  event_type: 'subscription.created',
  occurred_at: '2026-11-27T12:00:00.000Z',
  data: { id: 'sub_01abc', transaction_id: 'txn_01abc' },
});

function sign(body: string, secret = SECRET, timestamp = '1764244800'): string {
  return createHmac('sha256', secret).update(`${timestamp}:${body}`, 'utf8').digest('hex');
}

describe('Paddle notifications', () => {
  test('a signature over the exact body verifies, under any h1 while secrets rotate', () => {
    expect(verifyPaddleSignature(`ts=1764244800;h1=${sign(BODY)}`, BODY, SECRET)).toBe(true);
    const other = sign(BODY, 'another-secret-entirely');
    expect(verifyPaddleSignature(`ts=1764244800;h1=${other};h1=${sign(BODY)}`, BODY, SECRET)).toBe(
      true,
    );
  });

  test('anything else is refused', () => {
    const good = sign(BODY);
    for (const header of [
      null,
      '',
      `h1=${good}`,
      'ts=1764244800',
      `ts=1764244801;h1=${good}`,
      `ts=1764244800;h1=${good.toUpperCase()}`,
      `ts=1764244800;h1=${good.slice(2)}`,
      `ts=1764244800;ts=1764244800;h1=${good}`,
      `ts=1764244800;h1=${sign(BODY, 'another-secret-entirely')}`,
      `ts=abc;h1=${good}`,
      `ts=1764244800;h1=${good};garbage`,
    ]) {
      expect([header, verifyPaddleSignature(header, BODY, SECRET)]).toEqual([header, false]);
    }
    expect(verifyPaddleSignature(`ts=1764244800;h1=${good}`, `${BODY} `, SECRET)).toBe(false);
  });

  test('only the ids a notification names are read from it', () => {
    expect(readPaddleNotification(BODY)).toEqual({
      kind: 'subscription',
      subscriptionId: 'sub_01abc',
      transactionId: 'txn_01abc',
    });
    const event = (
      type: string,
      data: {
        readonly id: string;
        readonly transaction_id?: string | null;
        readonly subscription_id?: string | null;
      },
    ) => JSON.stringify({ event_type: type, data });
    // Only creation names the checkout that made the subscription.
    expect(
      readPaddleNotification(
        event('subscription.updated', { id: 'sub_01abc', transaction_id: 'txn_01abc' }),
      ),
    ).toEqual({ kind: 'subscription', subscriptionId: 'sub_01abc', transactionId: null });
    expect(
      readPaddleNotification(
        event('transaction.completed', { id: 'txn_01abc', subscription_id: 'sub_01abc' }),
      ),
    ).toEqual({ kind: 'transaction', transactionId: 'txn_01abc', subscriptionId: 'sub_01abc' });
    expect(
      readPaddleNotification(
        event('transaction.completed', { id: 'txn_01abc', subscription_id: null }),
      ),
    ).toEqual({ kind: 'other' });
    expect(readPaddleNotification(event('customer.updated', { id: 'ctm_01abc' }))).toEqual({
      kind: 'other',
    });
    // A refund, chargeback or credit names the transaction whose adjustments are read again.
    for (const type of ['adjustment.created', 'adjustment.updated']) {
      expect(
        readPaddleNotification(
          event(type, { id: 'adj_01abc', transaction_id: 'txn_01abc', subscription_id: null }),
        ),
      ).toEqual({ kind: 'adjustment', transactionId: 'txn_01abc' });
    }
    for (const body of [
      'not json',
      '[]',
      event('subscription.updated', { id: "sub_'; drop" }),
      event('adjustment.updated', { id: 'adj_01abc' }),
      event('adjustment.updated', { id: 'txn_01abc', transaction_id: 'txn_01abc' }),
      JSON.stringify({ event_type: 'subscription.updated' }),
    ]) {
      expect(readPaddleNotification(body)).toBeNull();
    }
  });
});
