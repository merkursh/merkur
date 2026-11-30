import { createHmac, timingSafeEqual } from 'node:crypto';

import { parseJson } from '@merkur/shared/parsing';
import { compileCheck } from '@merkur/shared/schema-check';
import { t } from 'elysia';

/**
 * Paddle's notifications: whether one is Paddle's, and what it is about.
 *
 * A notification is signed with the destination's secret key: `Paddle-Signature`
 * is `ts=<seconds>;h1=<hex>`, the HMAC-SHA256 of `<ts>:<raw body>`, with one
 * `h1` per secret while Paddle rotates them. The server takes nothing from a
 * notification but which subscription or transaction changed; it then reads
 * the subscription, or the transaction's adjustments, from Paddle's API and
 * acts on that. So a notification sent
 * twice, late or out of order changes nothing, and the timestamp needs no
 * tolerance window: a replayed notification only makes the server read again.
 */

const SIGNATURE_HEX = /^[0-9a-f]{64}$/;
const TIMESTAMP = /^\d{1,12}$/;

/** Whether `header` signs `body` with `secret`, under any of the signatures it carries. */
export function verifyPaddleSignature(
  header: string | null,
  body: string,
  secret: string,
): boolean {
  if (header === null) return false;
  let timestamp: string | null = null;
  const signatures: Buffer[] = [];
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator === -1) return false;
    const key = part.slice(0, separator);
    const value = part.slice(separator + 1);
    if (key === 'ts') {
      if (timestamp !== null || !TIMESTAMP.test(value)) return false;
      timestamp = value;
    } else if (key === 'h1') {
      if (!SIGNATURE_HEX.test(value)) return false;
      signatures.push(Buffer.from(value, 'hex'));
    }
  }
  if (timestamp === null || signatures.length === 0) return false;
  const expected = createHmac('sha256', secret).update(`${timestamp}:${body}`, 'utf8').digest();
  return signatures.some((signature) => timingSafeEqual(signature, expected));
}

export type PaddleNotification =
  /** A subscription changed; `transactionId` is the checkout that created it, on creation only. */
  | {
      readonly kind: 'subscription';
      readonly subscriptionId: string;
      readonly transactionId: string | null;
    }
  /** A transaction was paid, and the subscription it belongs to, once Paddle has made one. */
  | {
      readonly kind: 'transaction';
      readonly transactionId: string;
      readonly subscriptionId: string;
    }
  /** A refund, chargeback or credit on a transaction was made or changed status. */
  | { readonly kind: 'adjustment'; readonly transactionId: string }
  | { readonly kind: 'other' };

const SUBSCRIPTION_ID = '^sub_[a-z0-9]+$';
const TRANSACTION_ID = '^txn_[a-z0-9]+$';
const ADJUSTMENT_ID = /^adj_[a-z0-9]+$/;
const OptionalId = (pattern: string) => t.Optional(t.Union([t.String({ pattern }), t.Null()]));

/** The fields of a notification the server reads; everything else in it is ignored. */
const isNotification = compileCheck(
  t.Object({
    event_type: t.String(),
    data: t.Object({
      id: t.String(),
      transaction_id: OptionalId(TRANSACTION_ID),
      subscription_id: OptionalId(SUBSCRIPTION_ID),
    }),
  }),
);

const SUBSCRIPTION_ID_PATTERN = new RegExp(SUBSCRIPTION_ID);
const TRANSACTION_ID_PATTERN = new RegExp(TRANSACTION_ID);

/** What a verified notification is about, or `null` for a body that is no notification. */
export function readPaddleNotification(body: string): PaddleNotification | null {
  const parsed = parseJson(body);
  if (!isNotification(parsed)) return null;
  const { event_type: type, data } = parsed;
  if (type.startsWith('subscription.')) {
    if (!SUBSCRIPTION_ID_PATTERN.test(data.id)) return null;
    return {
      kind: 'subscription',
      subscriptionId: data.id,
      transactionId: type === 'subscription.created' ? (data.transaction_id ?? null) : null,
    };
  }
  if (type === 'transaction.paid' || type === 'transaction.completed') {
    if (!TRANSACTION_ID_PATTERN.test(data.id)) return null;
    const subscriptionId = data.subscription_id ?? null;
    return subscriptionId === null
      ? { kind: 'other' }
      : { kind: 'transaction', transactionId: data.id, subscriptionId };
  }
  if (type === 'adjustment.created' || type === 'adjustment.updated') {
    const transactionId = data.transaction_id ?? null;
    if (!ADJUSTMENT_ID.test(data.id) || transactionId === null) return null;
    return { kind: 'adjustment', transactionId };
  }
  return { kind: 'other' };
}
