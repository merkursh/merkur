import { randomUUID } from 'node:crypto';

import { Clock, Data, Effect, Result } from 'effect';
import type { Kysely } from 'kysely';

import type { DatabaseSchema } from '../db/types';
import { infrastructureError } from './errors';
import type { PaddleClient, PaddleRefundPart } from './paddle-client';

/**
 * Price reductions (§ 327n BGB): a consumer whose plan was not as agreed may
 * keep it at a reduced price instead of ending the contract, for any share of
 * the affected period up to all of it. A reduction is refunded through Paddle,
 * by an operator (`scripts/price-reduction.ts`), and recorded here by the
 * adjustment's id: billing never ends a plan for a recorded reduction, even
 * one that returns the whole payment (`settleAdjustments`), while every other
 * full refund and every chargeback still ends it.
 *
 * The record is written before Paddle is asked, without the id, so a
 * notification that arrives before Paddle's answer cannot end the plan; the id
 * fills it in once Paddle answers. A request Paddle refused leaves no record.
 * One it did not answer leaves the record without an id, and the operator
 * checks Paddle's dashboard: the reduction is recorded by its id if Paddle made
 * it (`recordPriceReduction`), or granted again if not, and either replaces it.
 */

export type PriceReductionErrorCode =
  /** The payment is not one of the account's current subscription. */
  | 'not_the_accounts'
  /** The share asked for rounds to nothing on every line item. */
  | 'nothing_to_reduce'
  /** The payment has no refund adjustment with that id. */
  | 'no_such_refund';

export class PriceReductionError extends Data.TaggedError('PriceReductionError')<{
  readonly code: PriceReductionErrorCode;
}> {}

const query = <A>(operation: string, run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: infrastructureError('price-reduction', operation) });

/** The transaction's adjustments, once it is known to pay for the account's subscription. */
const readOwned = Effect.fnUntraced(function* (
  db: Kysely<DatabaseSchema>,
  paddle: PaddleClient,
  userId: string,
  transactionId: string,
) {
  const { transaction, adjustments } = yield* paddle.getAdjustments(transactionId);
  const held = yield* query('read-subscription', () =>
    db
      .selectFrom('subscriptions')
      .select('subscription_id')
      .where('user_id', '=', userId)
      .executeTakeFirst(),
  );
  if (held === undefined || transaction.subscriptionId !== held.subscription_id) {
    return yield* new PriceReductionError({ code: 'not_the_accounts' });
  }
  return adjustments;
});

/** Forgets the transaction's reductions Paddle never answered for, before one replaces them. */
const forgetUnanswered = (db: Kysely<DatabaseSchema>, transactionId: string) =>
  query('forget-unanswered', () =>
    db
      .deleteFrom('price_reductions')
      .where('transaction_id', '=', transactionId)
      .where('adjustment_id', 'is', null)
      .execute(),
  );

/**
 * Refunds `percent` (1 to 100) of a payment of the account's current
 * subscription as a price reduction, and records it. A hundred refunds the
 * whole payment; less refunds that share of each line item, rounded down.
 * Answers the adjustment's id.
 */
export const grantPriceReduction = Effect.fn('PriceReduction.grant')(function* (
  db: Kysely<DatabaseSchema>,
  paddle: PaddleClient,
  request: {
    readonly userId: string;
    readonly transactionId: string;
    readonly percent: number;
    readonly reason: string;
  },
) {
  const { userId, transactionId, percent, reason } = request;
  yield* readOwned(db, paddle, userId, transactionId);
  let parts: readonly PaddleRefundPart[] | null = null;
  if (percent < 100) {
    parts = (yield* paddle.getLineItems(transactionId))
      .map((item) => ({ itemId: item.itemId, amount: Math.floor((item.amount * percent) / 100) }))
      .filter((part) => part.amount > 0);
    if (parts.length === 0) return yield* new PriceReductionError({ code: 'nothing_to_reduce' });
  }
  const id = randomUUID();
  const now = yield* Clock.currentTimeMillis;
  yield* forgetUnanswered(db, transactionId);
  yield* query('record-pending', () =>
    db
      .insertInto('price_reductions')
      .values({ id, user_id: userId, transaction_id: transactionId, requested_at: now })
      .execute(),
  );
  const reduced = yield* Effect.result(paddle.reduceTransaction(transactionId, parts, reason));
  if (Result.isFailure(reduced)) {
    const { status } = reduced.failure;
    // Refused: nothing was refunded. Unanswered: the record waits for the operator.
    if (status !== null && status >= 400 && status < 500) {
      yield* query('forget-refused', () =>
        db.deleteFrom('price_reductions').where('id', '=', id).execute(),
      );
    }
    return yield* Effect.fail(reduced.failure);
  }
  yield* query('record-answered', () =>
    db
      .updateTable('price_reductions')
      .set({ adjustment_id: reduced.success })
      .where('id', '=', id)
      .execute(),
  );
  return reduced.success;
});

/**
 * Records a refund already made in Paddle, by its adjustment id, as a price
 * reduction: one made in Paddle's dashboard, or one whose grant Paddle did not
 * answer.
 */
export const recordPriceReduction = Effect.fn('PriceReduction.record')(function* (
  db: Kysely<DatabaseSchema>,
  paddle: PaddleClient,
  request: {
    readonly userId: string;
    readonly transactionId: string;
    readonly adjustmentId: string;
  },
) {
  const { userId, transactionId, adjustmentId } = request;
  const adjustments = yield* readOwned(db, paddle, userId, transactionId);
  if (
    !adjustments.some(
      (adjustment) => adjustment.id === adjustmentId && adjustment.action === 'refund',
    )
  ) {
    return yield* new PriceReductionError({ code: 'no_such_refund' });
  }
  const now = yield* Clock.currentTimeMillis;
  yield* forgetUnanswered(db, transactionId);
  yield* query('record', () =>
    db
      .insertInto('price_reductions')
      .values({
        id: randomUUID(),
        user_id: userId,
        transaction_id: transactionId,
        adjustment_id: adjustmentId,
        requested_at: now,
      })
      .onConflict((conflict) => conflict.column('adjustment_id').doNothing())
      .execute(),
  );
});
