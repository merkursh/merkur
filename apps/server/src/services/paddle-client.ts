import { parseJson } from '@merkur/shared/parsing';
import { compileCheck } from '@merkur/shared/schema-check';
import { Data, Effect, Redacted } from 'effect';
import { t } from 'elysia';
import type { Static } from 'typebox';

import type { PaddleConfig } from '../config';

/**
 * Paddle Billing's API, as much of it as billing uses.
 *
 * Every answer is checked against the fields read from it before anything is
 * taken from it, and reduced to the shape below: the rest of the server never
 * sees Paddle's own objects. A call that fails, times out or answers something
 * unexpected is a `PaddleError` naming the operation and, when Paddle sent
 * one, its error code.
 */

/** Paddle refuses work after this, and a webhook must be answered within five seconds. */
const PADDLE_TIMEOUT = '8 seconds';

export class PaddleError extends Data.TaggedError('PaddleError')<{
  readonly operation: string;
  readonly status: number | null;
  /** Paddle's own error code (`transaction_status_must_be…`), when it sent one. */
  readonly code: string | null;
  readonly message: string;
}> {}

export interface PaddleItem {
  readonly priceId: string;
  readonly quantity: number;
}

export type PaddleSubscriptionStatus = 'active' | 'trialing' | 'past_due' | 'paused' | 'canceled';

export interface PaddleSubscription {
  readonly id: string;
  readonly status: PaddleSubscriptionStatus;
  readonly customerId: string;
  /**
   * The ISO 4217 code of the currency Paddle bills it in, from the customer's
   * billing country: a price's override (euros in Europe), or Paddle's own
   * choice elsewhere, US dollars or its conversion into the local currency.
   */
  readonly currency: string;
  /** Active items only: one a scheduled change removes is still billed until it applies. */
  readonly items: readonly PaddleItem[];
  readonly firstBilledAt: number | null;
  readonly periodEndsAt: number | null;
  /** When a scheduled cancellation takes effect. */
  readonly cancelAt: number | null;
  readonly canceledAt: number | null;
  /** Paddle's own last change to it, which orders what the server stores. */
  readonly updatedAt: number;
}

export interface PaddleTransaction {
  readonly id: string;
  readonly status: string;
  readonly subscriptionId: string | null;
  /** Brand, last four and expiry of the card it was paid with, or null without one. */
  readonly card: string | null;
}

/** A paid checkout as a refund reads it. */
export interface PaddlePayment {
  /** Brand, last four and expiry of the card it was paid with, or null without one. */
  readonly card: string | null;
  /** Its one line item: a checkout sells one plan. */
  readonly itemId: string;
  /** What of it is left to refund, after Paddle's own adjustments, in the currency's smallest unit. */
  readonly refundable: number;
}

/** One of Paddle's adjustments to a transaction, as far as billing reads it. */
export interface PaddleAdjustment {
  /** Paddle's `adj_` id. */
  readonly id: string;
  /** `refund`, `chargeback`, `credit`, or one of their reversals and warnings. */
  readonly action: string;
  /** `pending_approval`, `approved`, `rejected` or `reversed`. */
  readonly status: string;
  /** `full`, the whole payment, or `partial`, part of its line items. */
  readonly type: string;
  /** What it moves, tax included, in the currency's smallest unit. */
  readonly amount: number;
  /** ISO 4217. */
  readonly currency: string;
}

/** A refund of part of a payment's one line item, in the currency's smallest unit. */
export interface PaddleRefundPart {
  readonly itemId: string;
  readonly amount: number;
}

export interface PaddleClient {
  /**
   * Opens a checkout for these items on `checkoutUrl`, the website's page that
   * loads Paddle.js; the answer is its id and the page that collects payment.
   */
  createCheckout(
    items: readonly PaddleItem[],
    userId: string,
    checkoutUrl: string,
  ): Effect.Effect<{ readonly id: string; readonly url: string }, PaddleError>;
  getTransaction(transactionId: string): Effect.Effect<PaddleTransaction, PaddleError>;
  getPayment(transactionId: string): Effect.Effect<PaddlePayment, PaddleError>;
  /** A transaction and every adjustment made to it, whoever made them. */
  getAdjustments(transactionId: string): Effect.Effect<
    {
      readonly transaction: PaddleTransaction;
      readonly adjustments: readonly PaddleAdjustment[];
    },
    PaddleError
  >;
  /** Cancels a checkout nobody has paid. Paddle refuses once it is paid. */
  cancelTransaction(transactionId: string): Effect.Effect<void, PaddleError>;
  /**
   * Refunds the whole payment, or `part` of it. The answer is Paddle's
   * adjustment, which Paddle most often has yet to approve.
   */
  refundTransaction(
    transactionId: string,
    part: PaddleRefundPart | null,
  ): Effect.Effect<PaddleAdjustment, PaddleError>;
  /** Every line item of a payment, each with its total including tax. */
  getLineItems(transactionId: string): Effect.Effect<readonly PaddleRefundPart[], PaddleError>;
  /**
   * Refunds a price reduction (§ 327n BGB): the whole payment, or `parts` of
   * its line items, with tax included. Answers the adjustment's id.
   */
  reduceTransaction(
    transactionId: string,
    parts: readonly PaddleRefundPart[] | null,
    reason: string,
  ): Effect.Effect<string, PaddleError>;
  getSubscription(subscriptionId: string): Effect.Effect<PaddleSubscription, PaddleError>;
  /**
   * Replaces the subscription's items, charging or crediting the difference
   * now. A charge that fails leaves the subscription as it was.
   */
  replaceItems(
    subscriptionId: string,
    items: readonly PaddleItem[],
  ): Effect.Effect<PaddleSubscription, PaddleError>;
  cancelSubscription(
    subscriptionId: string,
    effective: 'immediately' | 'next_billing_period',
  ): Effect.Effect<PaddleSubscription, PaddleError>;
  /** A signed link into Paddle's customer portal: invoices, payment method, cancelling. */
  portalUrl(customerId: string, subscriptionId: string): Effect.Effect<string, PaddleError>;
  /**
   * Where Paddle places `customerIp`, and the currency it bills `priceId` in
   * there: what its checkout opens with for that address. The country is null
   * for an address Paddle cannot place, and the currency is then its default.
   */
  previewLocale(priceId: string, customerIp: string): Effect.Effect<PaddleLocale, PaddleError>;
}

export interface PaddleLocale {
  /** ISO 3166-1 alpha-2. */
  readonly country: string | null;
  /** ISO 4217. */
  readonly currency: string;
}

// RFC 3339, as Paddle writes every time.
const Timestamp = t.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T' });
const NullableTimestamp = t.Union([Timestamp, t.Null()]);

const SubscriptionEntity = t.Object({
  id: t.String({ pattern: '^sub_[a-z0-9]+$' }),
  status: t.Union([
    t.Literal('active'),
    t.Literal('trialing'),
    t.Literal('past_due'),
    t.Literal('paused'),
    t.Literal('canceled'),
  ]),
  customer_id: t.String({ pattern: '^ctm_[a-z0-9]+$' }),
  currency_code: t.String({ pattern: '^[A-Z]{3}$' }),
  items: t.Array(
    t.Object({
      status: t.String(),
      quantity: t.Integer({ minimum: 0 }),
      price: t.Object({ id: t.String({ pattern: '^pri_[a-z0-9]+$' }) }),
    }),
  ),
  first_billed_at: NullableTimestamp,
  canceled_at: NullableTimestamp,
  updated_at: Timestamp,
  current_billing_period: t.Union([t.Object({ ends_at: Timestamp }), t.Null()]),
  scheduled_change: t.Union([t.Object({ action: t.String(), effective_at: Timestamp }), t.Null()]),
});

const isSubscriptionAnswer = compileCheck(t.Object({ data: SubscriptionEntity }));

const Payments = t.Array(
  t.Object({
    status: t.String(),
    method_details: t.Union([
      t.Object({
        type: t.String(),
        card: t.Union([
          t.Object({
            type: t.String(),
            last4: t.String(),
            expiry_month: t.Integer(),
            expiry_year: t.Integer(),
          }),
          t.Null(),
        ]),
      }),
      t.Null(),
    ]),
  }),
);

const isTransactionAnswer = compileCheck(
  t.Object({
    data: t.Object({
      id: t.String({ pattern: '^txn_[a-z0-9]+$' }),
      status: t.String(),
      subscription_id: t.Union([t.String({ pattern: '^sub_[a-z0-9]+$' }), t.Null()]),
      checkout: t.Union([t.Object({ url: t.Union([t.String(), t.Null()]) }), t.Null()]),
      payments: Payments,
    }),
  }),
);

// Paddle's amounts: a string of the currency's smallest unit.
const Amount = t.String({ pattern: '^\\d{1,15}$' });

const isPaymentAnswer = compileCheck(
  t.Object({
    data: t.Object({
      details: t.Object({
        line_items: t.Array(t.Object({ id: t.String({ pattern: '^txnitm_[a-z0-9]+$' }) })),
        adjusted_totals: t.Object({ total: Amount }),
      }),
    }),
  }),
);

const AdjustmentId = t.String({ pattern: '^adj_[a-z0-9]+$' });

const AdjustmentEntity = t.Object({
  id: AdjustmentId,
  action: t.String(),
  status: t.String(),
  type: t.String(),
  currency_code: t.String({ pattern: '^[A-Z]{3}$' }),
  totals: t.Object({ total: Amount }),
});

const isRefundAnswer = compileCheck(t.Object({ data: AdjustmentEntity }));

function toAdjustment(entity: Static<typeof AdjustmentEntity>): PaddleAdjustment {
  return {
    id: entity.id,
    action: entity.action,
    status: entity.status,
    type: entity.type,
    amount: Number(entity.totals.total),
    currency: entity.currency_code,
  };
}

// Paddle leaves `adjustments` out of a transaction that has none.
const isAdjustmentsAnswer = compileCheck(
  t.Object({
    data: t.Object({
      adjustments: t.Optional(t.Array(AdjustmentEntity)),
    }),
  }),
);

const isAdjustmentAnswer = compileCheck(t.Object({ data: t.Object({ id: AdjustmentId }) }));

const isLineItemsAnswer = compileCheck(
  t.Object({
    data: t.Object({
      details: t.Object({
        line_items: t.Array(
          t.Object({
            id: t.String({ pattern: '^txnitm_[a-z0-9]+$' }),
            totals: t.Object({ total: Amount }),
          }),
        ),
      }),
    }),
  }),
);

const isPortalAnswer = compileCheck(
  t.Object({
    data: t.Object({
      urls: t.Object({ general: t.Object({ overview: t.String({ pattern: '^https://' }) }) }),
    }),
  }),
);

const isPreviewAnswer = compileCheck(
  t.Object({
    data: t.Object({
      currency_code: t.String({ pattern: '^[A-Z]{3}$' }),
      address: t.Union([t.Object({ country_code: t.String({ pattern: '^[A-Z]{2}$' }) }), t.Null()]),
    }),
  }),
);

const isErrorAnswer = compileCheck(
  t.Object({ error: t.Object({ code: t.String(), detail: t.String() }) }),
);

/** A time Paddle wrote that does not parse: the answer is not one billing can store. */
const UNREADABLE = Symbol('unreadable');

/** Milliseconds since the epoch, null for no time, or UNREADABLE. */
function toMillis(value: string | null): number | null | typeof UNREADABLE {
  if (value === null) return null;
  const millis = Date.parse(value);
  return Number.isFinite(millis) ? millis : UNREADABLE;
}

/** The subscription as billing reads it, or null when a time in it does not parse. */
function toSubscription(entity: Static<typeof SubscriptionEntity>): PaddleSubscription | null {
  const updatedAt = toMillis(entity.updated_at);
  const firstBilledAt = toMillis(entity.first_billed_at);
  const periodEndsAt = toMillis(entity.current_billing_period?.ends_at ?? null);
  const canceledAt = toMillis(entity.canceled_at);
  const cancelAt = toMillis(
    entity.scheduled_change?.action === 'cancel' ? entity.scheduled_change.effective_at : null,
  );
  if (
    updatedAt === null ||
    updatedAt === UNREADABLE ||
    firstBilledAt === UNREADABLE ||
    periodEndsAt === UNREADABLE ||
    canceledAt === UNREADABLE ||
    cancelAt === UNREADABLE
  ) {
    return null;
  }
  return {
    id: entity.id,
    status: entity.status,
    customerId: entity.customer_id,
    currency: entity.currency_code,
    items: entity.items
      .filter((item) => item.status === 'active')
      .map((item) => ({ priceId: item.price.id, quantity: item.quantity })),
    firstBilledAt,
    periodEndsAt,
    cancelAt,
    canceledAt,
    updatedAt,
  };
}

/** Paddle's answer to one call: its status and body, parsed and not yet checked. */
interface PaddleAnswer {
  readonly operation: string;
  readonly status: number;
  readonly body: ReturnType<typeof parseJson>;
}

function unexpected(answer: PaddleAnswer): PaddleError {
  return new PaddleError({
    operation: answer.operation,
    status: answer.status,
    code: null,
    message: 'unexpected answer',
  });
}

function refusal(answer: PaddleAnswer): PaddleError {
  const { body } = answer;
  return new PaddleError({
    operation: answer.operation,
    status: answer.status,
    code: isErrorAnswer(body) ? body.error.code : null,
    message: isErrorAnswer(body) ? body.error.detail : `HTTP ${answer.status}`,
  });
}

function decodeSubscription(answer: PaddleAnswer): Effect.Effect<PaddleSubscription, PaddleError> {
  const { body } = answer;
  const subscription = isSubscriptionAnswer(body) ? toSubscription(body.data) : null;
  return subscription === null ? Effect.fail(unexpected(answer)) : Effect.succeed(subscription);
}

function decodeTransaction(answer: PaddleAnswer): Effect.Effect<PaddleTransaction, PaddleError> {
  const { body } = answer;
  if (!isTransactionAnswer(body)) return Effect.fail(unexpected(answer));
  return Effect.succeed({
    id: body.data.id,
    status: body.data.status,
    subscriptionId: body.data.subscription_id,
    card: capturedCard(body.data.payments),
  });
}

function capturedCard(payments: Static<typeof Payments>): string | null {
  const card =
    payments.find((payment) => payment.status === 'captured')?.method_details?.card ?? null;
  return card === null
    ? null
    : `${card.type}:${card.last4}:${card.expiry_month}/${card.expiry_year}`;
}

/** The payment, or a failure for one that is not a single paid line item. */
function decodePayment(answer: PaddleAnswer): Effect.Effect<PaddlePayment, PaddleError> {
  const { body } = answer;
  if (!isTransactionAnswer(body) || !isPaymentAnswer(body)) {
    return Effect.fail(unexpected(answer));
  }
  const [item, ...rest] = body.data.details.line_items;
  if (item === undefined || rest.length > 0) return Effect.fail(unexpected(answer));
  return Effect.succeed({
    card: capturedCard(body.data.payments),
    itemId: item.id,
    refundable: Number(body.data.details.adjusted_totals.total),
  });
}

/** What a client needs of Paddle's configuration: its API and the key to it. */
export type PaddleAccess = Pick<PaddleConfig, 'apiOrigin' | 'apiKey'>;

export function createPaddleClient(config: PaddleAccess): PaddleClient {
  const send = (
    operation: string,
    path: string,
    init: { readonly method: string; readonly body?: object },
  ): Effect.Effect<PaddleAnswer, PaddleError> =>
    Effect.tryPromise({
      try: async (signal) => {
        const headers = new Headers({
          authorization: `Bearer ${Redacted.value(config.apiKey)}`,
          'paddle-version': '1',
        });
        if (init.body !== undefined) headers.set('content-type', 'application/json');
        const response = await fetch(new URL(path, config.apiOrigin), {
          method: init.method,
          headers,
          body: init.body === undefined ? undefined : JSON.stringify(init.body),
          signal,
        });
        const answer: PaddleAnswer = {
          operation,
          status: response.status,
          body: parseJson(await response.text()),
        };
        if (!response.ok) throw refusal(answer);
        return answer;
      },
      catch: (cause) =>
        cause instanceof PaddleError
          ? cause
          : new PaddleError({
              operation,
              status: null,
              code: null,
              message: cause instanceof Error ? cause.message : String(cause),
            }),
    }).pipe(
      Effect.timeoutOrElse({
        duration: PADDLE_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new PaddleError({ operation, status: null, code: null, message: 'timed out' }),
          ),
      }),
    );

  const items = (list: readonly PaddleItem[]) =>
    list.map((item) => ({ price_id: item.priceId, quantity: item.quantity }));

  return {
    createCheckout: (list, userId, checkoutUrl) =>
      send('create-checkout', '/transactions', {
        method: 'POST',
        // The account id is for people reading the dashboard. The server
        // never reads it back: it binds by the transaction id it keeps.
        body: {
          items: items(list),
          custom_data: { account: userId },
          checkout: { url: checkoutUrl },
        },
      }).pipe(
        Effect.flatMap((answer) => {
          const { body } = answer;
          if (!isTransactionAnswer(body)) return Effect.fail(unexpected(answer));
          const url = body.data.checkout?.url ?? null;
          // Only a checkout on the website's own page: the browser opens this URL.
          return url !== null && url.startsWith(`${checkoutUrl}?_ptxn=${body.data.id}`)
            ? Effect.succeed({ id: body.data.id, url })
            : Effect.fail(unexpected(answer));
        }),
      ),

    getTransaction: (transactionId) =>
      send('get-transaction', `/transactions/${encodeURIComponent(transactionId)}`, {
        method: 'GET',
      }).pipe(Effect.flatMap(decodeTransaction)),

    cancelTransaction: (transactionId) =>
      send('cancel-transaction', `/transactions/${encodeURIComponent(transactionId)}`, {
        method: 'PATCH',
        body: { status: 'canceled' },
      }).pipe(Effect.flatMap(decodeTransaction), Effect.asVoid),

    getPayment: (transactionId) =>
      send('get-payment', `/transactions/${encodeURIComponent(transactionId)}`, {
        method: 'GET',
      }).pipe(Effect.flatMap(decodePayment)),

    getAdjustments: (transactionId) =>
      send(
        'get-adjustments',
        `/transactions/${encodeURIComponent(transactionId)}?include=adjustment`,
        { method: 'GET' },
      ).pipe(
        Effect.flatMap((answer) => {
          const { body } = answer;
          if (!isAdjustmentsAnswer(body)) return Effect.fail(unexpected(answer));
          const adjustments = (body.data.adjustments ?? []).map(toAdjustment);
          return decodeTransaction(answer).pipe(
            Effect.map((transaction) => ({ transaction, adjustments })),
          );
        }),
      ),

    refundTransaction: (transactionId, part) =>
      send('refund', '/adjustments', {
        method: 'POST',
        body:
          part === null
            ? {
                action: 'refund',
                type: 'full',
                transaction_id: transactionId,
                reason: 'Refund asked for within the refund window, or a payment no account holds',
              }
            : {
                action: 'refund',
                type: 'partial',
                transaction_id: transactionId,
                reason: 'Refund asked for within the refund window, less the box use it paid for',
                // The amount includes tax, as the price did.
                tax_mode: 'internal',
                items: [{ item_id: part.itemId, type: 'partial', amount: String(part.amount) }],
              },
      }).pipe(
        Effect.flatMap((answer) =>
          isRefundAnswer(answer.body)
            ? Effect.succeed(toAdjustment(answer.body.data))
            : Effect.fail(unexpected(answer)),
        ),
      ),

    getLineItems: (transactionId) =>
      send('get-line-items', `/transactions/${encodeURIComponent(transactionId)}`, {
        method: 'GET',
      }).pipe(
        Effect.flatMap((answer) => {
          const { body } = answer;
          return isLineItemsAnswer(body)
            ? Effect.succeed(
                body.data.details.line_items.map((item) => ({
                  itemId: item.id,
                  amount: Number(item.totals.total),
                })),
              )
            : Effect.fail(unexpected(answer));
        }),
      ),

    reduceTransaction: (transactionId, parts, reason) =>
      send('reduce', '/adjustments', {
        method: 'POST',
        body:
          parts === null
            ? { action: 'refund', type: 'full', transaction_id: transactionId, reason }
            : {
                action: 'refund',
                type: 'partial',
                transaction_id: transactionId,
                reason,
                tax_mode: 'internal',
                items: parts.map((part) => ({
                  item_id: part.itemId,
                  type: 'partial',
                  amount: String(part.amount),
                })),
              },
      }).pipe(
        Effect.flatMap((answer) =>
          isAdjustmentAnswer(answer.body)
            ? Effect.succeed(answer.body.data.id)
            : Effect.fail(unexpected(answer)),
        ),
      ),

    getSubscription: (subscriptionId) =>
      send('get-subscription', `/subscriptions/${encodeURIComponent(subscriptionId)}`, {
        method: 'GET',
      }).pipe(Effect.flatMap(decodeSubscription)),

    replaceItems: (subscriptionId, list) =>
      send('replace-items', `/subscriptions/${encodeURIComponent(subscriptionId)}`, {
        method: 'PATCH',
        body: {
          items: items(list),
          proration_billing_mode: 'prorated_immediately',
          on_payment_failure: 'prevent_change',
        },
      }).pipe(Effect.flatMap(decodeSubscription)),

    cancelSubscription: (subscriptionId, effective) =>
      send('cancel-subscription', `/subscriptions/${encodeURIComponent(subscriptionId)}/cancel`, {
        method: 'POST',
        body: { effective_from: effective },
      }).pipe(Effect.flatMap(decodeSubscription)),

    portalUrl: (customerId, subscriptionId) =>
      send('portal', `/customers/${encodeURIComponent(customerId)}/portal-sessions`, {
        method: 'POST',
        body: { subscription_ids: [subscriptionId] },
      }).pipe(
        Effect.flatMap((answer) => {
          const { body } = answer;
          return isPortalAnswer(body)
            ? Effect.succeed(body.data.urls.general.overview)
            : Effect.fail(unexpected(answer));
        }),
      ),

    previewLocale: (priceId, customerIp) =>
      send('preview-locale', '/pricing-preview', {
        method: 'POST',
        body: {
          items: [{ price_id: priceId, quantity: 1 }],
          customer_ip_address: customerIp,
        },
      }).pipe(
        Effect.flatMap((answer) => {
          const { body } = answer;
          return isPreviewAnswer(body)
            ? Effect.succeed({
                country: body.data.address?.country_code ?? null,
                currency: body.data.currency_code,
              })
            : Effect.fail(unexpected(answer));
        }),
      ),
  };
}
