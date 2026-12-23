import { createHash } from 'node:crypto';
import { isIpAddress } from '@merkur/shared';
import {
  type BillingRefund,
  type BillingResponse,
  type PaidPlan,
  PLAN_MACHINES,
  PLAN_QUARTER_POOLS,
  REFUND_WINDOW_MS,
  type SubscriptionStatus,
  type WaitedQuarters,
} from '@merkur/shared/api-schema';
import {
  Clock,
  Context,
  Data,
  Effect,
  Layer,
  Predicate,
  Redacted,
  Result,
  Semaphore,
} from 'effect';
import { type Kysely, sql } from 'kysely';

import { type PaddleConfig, ServerConfigService } from '../config';
import { DatabaseService } from '../db/client';
import type { DatabaseSchema } from '../db/types';
import { createLogger, type Logger, logWithLoggerEffect } from '../logger';
import { type BoxHostService, BoxHostServiceTag } from './box-host-service';
import { roomForSale } from './box-room';
import { type BrowserNotice, recordBrowserNotice } from './browser-notices';
import { publishBillingChanged } from './browser-session-presence';
import {
  poolQuartersSql,
  poolUseSql,
  privilegedSql,
  trialEndsAt,
  trialMoment,
  usedQuartersSql,
} from './entitlement';
import { type InfrastructureError, infrastructureError } from './errors';
import { readMachineUsage } from './machine-usage';
import {
  createPaddleClient,
  type PaddleAdjustment,
  type PaddleClient,
  type PaddleError,
  type PaddleItem,
  type PaddleSubscription,
} from './paddle-client';
import { type PaddleNotification, verifyPaddleSignature } from './paddle-webhook';
import { type RedisError, RedisServiceTag } from './redis-service';
import { keepsWaitlist } from './room-waitlist';

/**
 * Plans and their Paddle subscriptions.
 *
 * Paddle is the merchant of record: it collects payment, and the server keeps
 * which subscription is whose and what it entitles. A subscription is bound to
 * an account only through a checkout the server opened for that account
 * (`billing_checkouts`), and what the server stores of it is always what
 * Paddle's API answers, never what a notification carried: see
 * `014_boxes_and_billing.ts`. Every limit a plan sets is enforced in SQL by
 * `entitlement.ts`; this service only changes what the limits read.
 *
 * A change that lowers a limit (Ultra to Pro, fewer machines or quarter pools)
 * is first written here, in the statement that checks the account's boxes and
 * machines still fit, and only
 * then sent to Paddle: a box created meanwhile is checked against the lower
 * limit. If Paddle refuses, the subscription is read back from Paddle, which
 * restores what it really is. A change that raises one is sent first and
 * stored from Paddle's answer, so nothing is granted before it is paid.
 *
 * Box room is sold only while the hosts have it (`box-room.ts`): Ultra's
 * checkout, the switch to Ultra and more quarter pools are each refused when
 * the room they add is not there. The check and the sale run under one lock
 * for the whole server, so two accounts cannot both buy the last room, and an
 * open Ultra checkout holds its pool until it is paid or ends. A checkout ends
 * `CHECKOUT_HOLD_MS` after it opens: maintenance cancels its transaction with
 * Paddle, so room is never held for a payment that can no longer come.
 */

/** How long a checkout stays payable, and holds the room it would buy. */
export const CHECKOUT_HOLD_MS = 60 * 60 * 1000;

export type BillingErrorCode =
  /** This deployment sells nothing. */
  | 'billing_unavailable'
  /** The account already pays; it changes its plan instead. */
  | 'subscription_exists'
  /** A checkout the account opened has been paid and Paddle is still confirming it. */
  | 'checkout_pending'
  | 'no_subscription'
  | 'plan_unchanged'
  /** The change would leave the account's boxes without room. */
  | 'boxes_need_pools'
  /** The change would leave the account more linked machines than it allows. */
  | 'machines_need_room'
  /** Past the window, already refunded for this account, email or card, or nothing to refund. */
  | 'refund_unavailable'
  /** Another change to this account's billing is still going through. */
  | 'change_pending'
  /** The account is unlimited (`users.privileged_at`): there is nothing to buy. */
  | 'account_unlimited'
  /** The hosts have no room left for the box room the change adds. */
  | 'room_sold_out';

/** An account that has just bought a plan through its own checkout. */
export interface Purchase {
  readonly userId: string;
  readonly plan: PaidPlan;
}

export class BillingError extends Data.TaggedError('BillingError')<{
  readonly code: BillingErrorCode;
}> {}

type Failure = BillingError | PaddleError | InfrastructureError;

export interface BillingService {
  read(userId: string): Effect.Effect<BillingResponse, InfrastructureError>;
  /**
   * Opens a checkout for `plan`; the answer is the page that collects payment.
   * `notice` is what the plan list told the browser about sessions, kept with
   * the transaction.
   */
  checkout(userId: string, plan: PaidPlan, notice: BrowserNotice): Effect.Effect<string, Failure>;
  changePlan(userId: string, plan: PaidPlan): Effect.Effect<void, Failure>;
  setExtraQuarters(userId: string, extraQuarters: number): Effect.Effect<void, Failure>;
  setExtraMachines(userId: string, extraMachines: number): Effect.Effect<void, Failure>;
  /** A signed link into Paddle's customer portal for the account's subscription. */
  portal(userId: string): Effect.Effect<string, Failure>;
  /** Refunds the first payment and ends the subscription now. */
  refund(userId: string): Effect.Effect<void, Failure>;
  /**
   * Ends the account's plan with the period it has paid for, as a completed
   * data transfer ends the contract. No plan, or one already ending, is left
   * as it is.
   */
  cancelAtPeriodEnd(userId: string): Effect.Effect<void, PaddleError | InfrastructureError>;
  /**
   * Whether Paddle, asked now, has the account's subscription `canceled`: the
   * one fact that lets a plan's boxes and snapshots be deleted. The answer is
   * stored as any read-back is, so a subscription the server wrongly held as
   * ended is restored rather than deleted. False with no subscription, and
   * whenever billing is off.
   */
  confirmEnded(userId: string): Effect.Effect<boolean, PaddleError | InfrastructureError>;
  /** Whether a notification body is Paddle's; false whenever billing is off. */
  verify(signature: string | null, body: string): boolean;
  /**
   * Brings the server's record in line with Paddle's after a notification,
   * announces it to the account it concerns, and says which account it made a
   * customer: the one whose checkout's subscription it bound, once per checkout
   * however often Paddle repeats it.
   */
  notify(
    notification: PaddleNotification,
  ): Effect.Effect<Purchase | null, PaddleError | InfrastructureError | RedisError>;
  /**
   * Cancels, at once, every subscription an erased account left behind
   * (`subscription_cancellations`), forgetting each once Paddle has it
   * cancelled. A failure stays queued for the next pass.
   */
  drainCancellations(): Effect.Effect<void, InfrastructureError>;
  /**
   * Asks Paddle where every refund it has not decided stands, stores what
   * changed and announces it: a refund it never answered, or a decision whose
   * notification was lost. One Paddle cannot answer for stays for the next pass.
   */
  followRefunds(): Effect.Effect<void, InfrastructureError>;
  /**
   * Cancels with Paddle every checkout open longer than `CHECKOUT_HOLD_MS`
   * that nobody paid, and forgets it, freeing the room it held. One Paddle
   * cannot answer for stays for the next pass.
   */
  expireCheckouts(): Effect.Effect<void, InfrastructureError>;
  /** Paddle.js's public token for the website's checkout page, or null without billing. */
  readonly clientToken: string | null;
  /**
   * What a visitor at `clientIp` is offered: where Paddle places them and the
   * currency it bills a plan in there (null for an address Paddle cannot
   * place), and the box room on sale, up to a whole pool. Nothing of the
   * address is kept.
   */
  offer(clientIp: string): Effect.Effect<Offer, BillingError | PaddleError | InfrastructureError>;
}

/** What `BillingService.offer` answers a visitor. */
export interface Offer {
  readonly locale: { readonly country: string; readonly currency: string } | null;
  /** Quarter pools on sale, counted up to Ultra's whole pool. */
  readonly room: number;
}

/**
 * Owes the account's live subscription an immediate cancellation, inside the
 * transaction that erases the account: its row goes with the account, and the
 * queue outlives both until Paddle has cancelled it.
 */
export async function queueSubscriptionCancellation(
  db: Kysely<DatabaseSchema>,
  userId: string,
  now: number,
): Promise<void> {
  const held = await db
    .selectFrom('subscriptions')
    .select(['subscription_id', 'status'])
    .where('user_id', '=', userId)
    .executeTakeFirst();
  if (held === undefined || held.status === 'canceled') return;
  await db
    .insertInto('subscription_cancellations')
    .values({ subscription_id: held.subscription_id, requested_at: now })
    .onConflict((conflict) => conflict.column('subscription_id').doNothing())
    .execute();
}

export class BillingServiceTag extends Context.Service<BillingServiceTag, BillingService>()(
  'BillingService',
) {}

export const BillingServiceLive = Layer.effect(
  BillingServiceTag,
  Effect.gen(function* () {
    const config = yield* ServerConfigService;
    const redis = yield* RedisServiceTag;
    return createBillingService({
      db: yield* DatabaseService,
      boxHosts: yield* BoxHostServiceTag,
      config: config.billing,
      paddle: config.billing === undefined ? null : createPaddleClient(config.billing),
      logger: createLogger('billing'),
      announce: (userId) => publishBillingChanged(redis, userId),
      waitlist: keepsWaitlist(config),
    });
  }),
);

export interface BillingOptions {
  readonly db: Kysely<DatabaseSchema>;
  /** The hosts box room is sold on: which are open, and what each can hold. */
  readonly boxHosts: Pick<BoxHostService, 'openHostIds' | 'capacity'>;
  readonly config: PaddleConfig | undefined;
  readonly paddle: PaddleClient | null;
  readonly logger: Logger;
  /**
   * Tells the account's browsers to read their plan again, once a notification
   * has been stored: what Paddle changed (a checkout paid in another tab, a
   * change in its portal) shows without anyone asking.
   */
  readonly announce: (userId: string) => Effect.Effect<void, RedisError>;
  /** Whether this deployment keeps a waitlist for box room (`room-waitlist.ts`). */
  readonly waitlist: boolean;
}

const ENTITLED: ReadonlySet<string> = new Set<SubscriptionStatus>(['active', 'past_due']);

/** What a subscription adds to its plan: extra machines and quarter pools. */
interface Extras {
  readonly machines: number;
  readonly quarters: number;
}

const NO_EXTRAS: Extras = { machines: 0, quarters: 0 };

/** A refund's status in Paddle's words, as the server keeps it; null for one that is no refund's. */
const REFUND_STATUS: ReadonlyMap<string, BillingRefund['status']> = new Map([
  ['pending_approval', 'pending'],
  ['approved', 'approved'],
  ['rejected', 'refused'],
]);

/** The stored status; one Paddle has not answered for yet is still waiting on it. */
export function refundStatus(stored: string | null): BillingRefund['status'] {
  return stored === 'approved' || stored === 'refused' ? stored : 'pending';
}

/** The refund an account is shown: once its money is on its way, only until a newer plan. */
function shownRefund(row: {
  readonly refundStatus: string | null;
  readonly refundAmount: number | null;
  readonly refundCurrency: string | null;
  readonly refundAt: number | null;
  readonly refundSubscriptionId: string | null;
  readonly subscription_id: string | null;
}): BillingRefund | null {
  if (row.refundAmount === null || row.refundCurrency === null || row.refundAt === null) {
    return null;
  }
  const status = refundStatus(row.refundStatus);
  if (status === 'approved' && row.refundSubscriptionId !== row.subscription_id) return null;
  return {
    status,
    amount: row.refundAmount,
    currency: row.refundCurrency,
    at: Number(row.refundAt),
  };
}

/** The paid plan a subscription held, once it has ended. */
function endedPlan(row: {
  readonly plan: string | null;
  readonly ended_at: number | null;
}): BillingResponse['ended'] {
  if (row.ended_at === null || (row.plan !== 'pro' && row.plan !== 'ultra')) return null;
  return { plan: row.plan, at: Number(row.ended_at) };
}

/**
 * The adjustment that says where a refund stands: the one it was recorded
 * with, unless Paddle refused that and another stands in its place (an operator
 * asked again), or Paddle never named one.
 */
function standingRefund(
  adjustments: readonly PaddleAdjustment[],
  recorded: string | null,
): PaddleAdjustment | undefined {
  const refunds = adjustments.filter(
    (adjustment) => adjustment.action === 'refund' && REFUND_STATUS.has(adjustment.status),
  );
  const own = refunds.find((refund) => refund.id === recorded);
  if (own !== undefined && own.status !== 'rejected') return own;
  return (
    refunds.find((refund) => refund.status === 'approved') ??
    refunds.find((refund) => refund.status === 'pending_approval') ??
    own ??
    refunds[0]
  );
}

/** The card a refund was for, as a fingerprint: Paddle's brand, last four and expiry. */
function cardFingerprint(card: string): string {
  return createHash('sha256').update(`merkur-refund-card\0${card}`, 'utf8').digest('hex');
}

/**
 * What a refund of the first payment keeps: what of the room it bought (Ultra's
 * pool) the account's boxes used (`poolUse`, quarter-pool milliseconds) out of
 * that room over its whole first period, `of`. A payment whose account never
 * placed a box keeps nothing, and Pro includes no room, so it is refunded whole.
 * The refund is the payment's `(of - use) / of`.
 */
export function refundKeeps(
  subscription: {
    readonly first_plan: string;
    readonly first_billed_at: number;
    readonly period_ends_at: number;
  },
  poolUse: number,
) {
  const plan = subscription.first_plan;
  const quarters = plan === 'pro' || plan === 'ultra' ? PLAN_QUARTER_POOLS[plan] : 0;
  const of = Math.max(1, quarters * (subscription.period_ends_at - subscription.first_billed_at));
  return { use: Math.min(of, poolUse), of };
}

export function createBillingService({
  db,
  boxHosts,
  config,
  paddle,
  logger,
  announce,
  waitlist,
}: BillingOptions): BillingService {
  /** Accounts with a billing change in flight (`exclusive`). */
  const changing = new Set<string>();
  /**
   * Held by every sale of box room from its check to its record, so the room
   * one sale counted is not sold twice (one server process sells it all).
   */
  const selling = Semaphore.makeUnsafe(1);
  const requirePaddle = (): Effect.Effect<
    { readonly client: PaddleClient; readonly config: PaddleConfig },
    BillingError
  > =>
    paddle === null || config === undefined
      ? Effect.fail(new BillingError({ code: 'billing_unavailable' }))
      : Effect.succeed({ client: paddle, config });

  const query = <A>(operation: string, run: () => Promise<A>) =>
    Effect.tryPromise({ try: run, catch: infrastructureError('billing', operation) });

  const readSubscription = (userId: string) =>
    query('read-subscription', () =>
      db.selectFrom('subscriptions').selectAll().where('user_id', '=', userId).executeTakeFirst(),
    );

  const entitledSubscription = Effect.fnUntraced(function* (userId: string) {
    const row = yield* readSubscription(userId);
    if (row === undefined || !ENTITLED.has(row.status)) {
      return yield* new BillingError({ code: 'no_subscription' });
    }
    return row;
  });

  /** What a subscription's items buy: its plan and extras, or null for items no plan has. */
  const purchaseOf = (
    prices: PaddleConfig['prices'],
    items: readonly PaddleItem[],
  ): { readonly plan: PaidPlan; readonly extras: Extras } | null => {
    const has = (priceId: string) => items.some((item) => item.priceId === priceId);
    const plan = has(prices.ultra) ? 'ultra' : has(prices.pro) ? 'pro' : null;
    if (plan === null) return null;
    const quantity = (priceId: string) =>
      items.find((item) => item.priceId === priceId)?.quantity ?? 0;
    return {
      plan,
      extras: { machines: quantity(prices.machine), quarters: quantity(prices.quarter) },
    };
  };

  const itemsFor = (
    prices: PaddleConfig['prices'],
    plan: PaidPlan,
    extras: Extras,
  ): PaddleItem[] => [
    { priceId: prices[plan], quantity: 1 },
    ...(extras.machines > 0 ? [{ priceId: prices.machine, quantity: extras.machines }] : []),
    ...(extras.quarters > 0 ? [{ priceId: prices.quarter, quantity: extras.quarters }] : []),
  ];

  /** The extras a stored subscription holds. */
  const extrasOf = (row: { readonly extra_machines: number; readonly extra_quarters: number }) =>
    ({ machines: row.extra_machines, quarters: row.extra_quarters }) satisfies Extras;

  /**
   * What Paddle says of a subscription beyond its items, always stored: a
   * subscription whose items the server cannot read still ends when Paddle
   * ends it. `ended` is when it stopped entitling: Paddle's cancellation, or
   * when Paddle reported it otherwise (paused).
   */
  const statusColumns = (subscription: PaddleSubscription) => {
    const entitled = ENTITLED.has(subscription.status);
    return {
      entitled,
      ended: entitled ? null : (subscription.canceledAt ?? subscription.updatedAt),
      values: {
        customer_id: subscription.customerId,
        currency: subscription.currency,
        status: subscription.status,
        first_billed_at: subscription.firstBilledAt,
        period_ends_at: subscription.periodEndsAt,
        cancel_at: subscription.cancelAt,
        paddle_updated_at: subscription.updatedAt,
      },
    };
  };

  const purchaseOrLog = Effect.fnUntraced(function* (subscription: PaddleSubscription) {
    if (config === undefined) return null;
    const purchase = purchaseOf(config.prices, subscription.items);
    if (purchase === null) {
      yield* logWithLoggerEffect(logger, 'error', 'billing_unknown_items', {
        subscriptionId: subscription.id,
      });
    }
    return purchase;
  });

  /**
   * Stores a subscription as Paddle reported it, if the server already holds
   * it and Paddle's record has not gone backwards since. An answer as old as
   * the stored one is written too: it restores a limit lowered ahead of a
   * change Paddle then refused.
   */
  const store = Effect.fnUntraced(function* (subscription: PaddleSubscription) {
    const purchase = yield* purchaseOrLog(subscription);
    const { entitled, ended, values } = statusColumns(subscription);
    let update = db
      .updateTable('subscriptions')
      .set({
        ...values,
        // The lapse clock starts once: a later change to a subscription that
        // still does not entitle (a paused one updated) leaves it where it was.
        ended_at: entitled ? null : sql<number>`coalesce(subscriptions.ended_at, ${ended})`,
      })
      .where('subscription_id', '=', subscription.id)
      .where('paddle_updated_at', '<=', subscription.updatedAt);
    // Items no plan has leave the plan as it was; the status above still applies.
    if (purchase !== null) {
      update = update.set({
        plan: purchase.plan,
        extra_machines: purchase.extras.machines,
        extra_quarters: purchase.extras.quarters,
      });
    }
    yield* query('store', () => update.execute());
  });

  /**
   * Binds a subscription to the account whose checkout created it, and forgets
   * that account's checkouts. An account holds one subscription: a second one
   * while the first is live is never bound, and is an operator's to refund.
   */
  const bind = Effect.fnUntraced(function* (
    client: PaddleClient,
    checkout: { readonly user_id: string; readonly plan: string },
    subscription: PaddleSubscription,
    transactionId: string,
  ) {
    const userId = checkout.user_id;
    const now = yield* Clock.currentTimeMillis;
    // The pairing is Paddle's, read back rather than taken from the notification.
    const transaction = yield* client.getTransaction(transactionId);
    if (transaction.subscriptionId !== subscription.id) {
      yield* logWithLoggerEffect(logger, 'error', 'billing_binding_mismatch', {
        subscriptionId: subscription.id,
        transactionId,
      });
      return null;
    }
    const purchase = yield* purchaseOrLog(subscription);
    if (purchase === null) return null;
    const { ended, values: status } = statusColumns(subscription);
    const values = {
      ...status,
      plan: purchase.plan,
      extra_machines: purchase.extras.machines,
      extra_quarters: purchase.extras.quarters,
      ended_at: ended,
      boxes_stopped_at: null,
    };
    const bound = yield* query('bind', () =>
      db.transaction().execute(async (trx) => {
        const result = await trx
          .insertInto('subscriptions')
          .values({
            user_id: userId,
            subscription_id: subscription.id,
            first_transaction_id: transactionId,
            first_plan: checkout.plan,
            // A new subscription counts its pool use from now: boxes still held
            // (an Ultra plan taken again before they were deleted) from here on.
            pool_use: 0,
            pool_use_at: now,
            ...values,
          })
          .onConflict((conflict) =>
            conflict
              .column('user_id')
              .doUpdateSet({
                ...values,
                subscription_id: subscription.id,
                first_transaction_id: sql`CASE WHEN subscriptions.subscription_id = ${subscription.id}
                  THEN subscriptions.first_transaction_id ELSE ${transactionId} END`,
                first_plan: sql`CASE WHEN subscriptions.subscription_id = ${subscription.id}
                  THEN subscriptions.first_plan ELSE ${checkout.plan} END`,
                pool_use: sql`CASE WHEN subscriptions.subscription_id = ${subscription.id}
                  THEN subscriptions.pool_use ELSE 0 END`,
                pool_use_at: sql`CASE WHEN subscriptions.subscription_id = ${subscription.id}
                  THEN subscriptions.pool_use_at ELSE ${now} END`,
                ended_at: sql`CASE WHEN subscriptions.subscription_id = ${subscription.id}
                  AND ${ended} IS NOT NULL
                  THEN coalesce(subscriptions.ended_at, ${ended}) ELSE ${ended} END`,
              })
              .where((eb) =>
                eb.or([
                  eb.and([
                    eb('subscriptions.subscription_id', '=', subscription.id),
                    eb('subscriptions.paddle_updated_at', '<=', subscription.updatedAt),
                  ]),
                  eb('subscriptions.status', '=', 'canceled'),
                ]),
              ),
          )
          .executeTakeFirst();
        const checkouts = await trx
          .deleteFrom('billing_checkouts')
          .where('user_id', '=', userId)
          .executeTakeFirst();
        const isBound = Number(result.numInsertedOrUpdatedRows ?? 0n) === 1;
        // A notification handled beside this one may have found neither row
        // and owed this subscription a refund: it is bound, so it is owed none.
        if (isBound) {
          await trx
            .deleteFrom('subscription_cancellations')
            .where('subscription_id', '=', subscription.id)
            .where('refund_transaction_id', 'is not', null)
            .execute();
        }
        // The checkout's own binding is the purchase: a notification bound
        // beside it found the checkout gone, and a repeat finds no checkout.
        return { isBound, purchased: isBound && Number(checkouts.numDeletedRows) > 0 };
      }),
    );
    if (bound.isBound) {
      return bound.purchased ? ({ userId, plan: purchase.plan } satisfies Purchase) : null;
    }
    const held = yield* readSubscription(userId);
    if (held !== undefined && held.subscription_id !== subscription.id) {
      // A second live subscription for one account: refunded and cancelled.
      yield* refundAndCancel(subscription.id, transactionId, 'billing_second_subscription');
    }
    return null;
  });

  /**
   * Owes Paddle a refund of `transactionId` and the cancellation of the
   * subscription it paid for: a payment no account holds. Logged at error, so
   * an operator sees every one.
   */
  const refundAndCancel = Effect.fnUntraced(function* (
    subscriptionId: string,
    transactionId: string | null,
    event: string,
  ) {
    const now = yield* Clock.currentTimeMillis;
    yield* query('queue-unbound', () =>
      db
        .insertInto('subscription_cancellations')
        .values({
          subscription_id: subscriptionId,
          refund_transaction_id: transactionId,
          requested_at: now,
        })
        .onConflict((conflict) => conflict.column('subscription_id').doNothing())
        .execute(),
    );
    yield* logWithLoggerEffect(logger, 'error', event, { subscriptionId, transactionId });
  });

  /** The account holding a subscription, if one does. */
  const readHolder = (subscriptionId: string) =>
    query('read-held', () =>
      db
        .selectFrom('subscriptions')
        .select('user_id')
        .where('subscription_id', '=', subscriptionId)
        .executeTakeFirst(),
    );

  /**
   * Stores where the refund recorded for a payment stands, from Paddle's
   * adjustments to it (price reductions left out). A decision is never undone
   * by an older answer still saying the same refund waits. A refusal is logged
   * at error: the plan has ended and its money is not back, which is an
   * operator's to settle. The answer is the account whose refund moved, or null.
   */
  const followRefund = Effect.fnUntraced(function* (
    transactionId: string,
    adjustments: readonly PaddleAdjustment[],
  ) {
    const row = yield* query('read-refund', () =>
      db
        .selectFrom('billing_refunds')
        .select(['user_id', 'adjustment_id', 'status'])
        .where('transaction_id', '=', transactionId)
        .executeTakeFirst(),
    );
    if (row === undefined) return null;
    const refund = standingRefund(adjustments, row.adjustment_id);
    const status = refund === undefined ? undefined : REFUND_STATUS.get(refund.status);
    if (refund === undefined || status === undefined) return null;
    if (row.adjustment_id === refund.id && row.status === status) return null;
    const now = yield* Clock.currentTimeMillis;
    const stored = yield* query('store-refund', () => {
      const update = db
        .updateTable('billing_refunds')
        .set({
          adjustment_id: refund.id,
          amount: refund.amount,
          currency: refund.currency,
          status,
          decided_at: status === 'pending' ? null : now,
        })
        .where('user_id', '=', row.user_id)
        .where('transaction_id', '=', transactionId);
      return (
        status === 'pending'
          ? update.where((eb) =>
              eb.or([
                eb('status', 'is', null),
                eb('adjustment_id', 'is', null),
                eb('adjustment_id', '!=', refund.id),
              ]),
            )
          : update
      ).executeTakeFirst();
    });
    if (Number(stored.numUpdatedRows) === 0) return null;
    if (status === 'refused') {
      yield* logWithLoggerEffect(logger, 'error', 'billing_refund_refused', {
        transactionId,
        adjustmentId: refund.id,
      });
    }
    return row.user_id;
  });

  /**
   * Ends the plan a refunded or charged-back payment was for, however the
   * money went back: asked for in the app, given by Paddle's support (a buyer
   * may ask Paddle directly), or taken by the card's issuer. It also spends
   * the account's one refund, as an in-app refund does, so the limit per
   * account, Paddle customer and card holds for all of them. Only an approved
   * full `refund` or a `chargeback` counts, and never a recorded price
   * reduction (§ 327n BGB, `price-reduction.ts`), which the consumer takes
   * instead of ending the contract, whatever share it returns. A partial
   * refund leaves the plan running too: a reduction, or the in-app refund,
   * which ends the plan itself. While a reduction of this payment waits for
   * Paddle's answer, its adjustment cannot be told from another, so nothing is
   * settled: Paddle notifies again when that adjustment is approved. A credit
   * is how an operator gives money back without ending a plan, and a reversed
   * chargeback leaves the plan ended. A subscription no account holds is left
   * to the path that refunds it. Where a refund already recorded stands is
   * stored first (`followRefund`). The answer is the account whose plan or
   * refund this may have changed, or null when nothing was.
   */
  const settleAdjustments = Effect.fnUntraced(function* (
    client: PaddleClient,
    transactionId: string,
  ) {
    const { transaction, adjustments } = yield* client.getAdjustments(transactionId);
    const subscriptionId = transaction.subscriptionId;
    const reductions = yield* query('read-reductions', () =>
      db
        .selectFrom('price_reductions')
        .select('adjustment_id')
        .where('transaction_id', '=', transactionId)
        .execute(),
    );
    if (reductions.some((reduction) => reduction.adjustment_id === null)) return null;
    const reduced = new Set(reductions.map((reduction) => reduction.adjustment_id));
    const own = adjustments.filter((adjustment) => !reduced.has(adjustment.id));
    const followed = yield* followRefund(transactionId, own);
    const approved = own.filter((adjustment) => adjustment.status === 'approved');
    const refund = approved.find(
      (adjustment) => adjustment.action === 'refund' && adjustment.type === 'full',
    );
    const returned =
      refund !== undefined || approved.some((adjustment) => adjustment.action === 'chargeback');
    if (!returned || subscriptionId === null) return followed;
    const held = yield* query('read-returned', () =>
      db
        .selectFrom('subscriptions')
        .select(['user_id', 'customer_id', 'status'])
        .where('subscription_id', '=', subscriptionId)
        .executeTakeFirst(),
    );
    if (held === undefined) return followed;
    const now = yield* Clock.currentTimeMillis;
    // An account, customer or card that already spent its refund keeps the first record.
    yield* query('record-returned', () =>
      db
        .insertInto('billing_refunds')
        .values({
          user_id: held.user_id,
          customer_id: held.customer_id,
          card: transaction.card === null ? null : cardFingerprint(transaction.card),
          subscription_id: subscriptionId,
          refunded_at: now,
          ...(refund !== undefined && {
            transaction_id: transactionId,
            adjustment_id: refund.id,
            amount: refund.amount,
            currency: refund.currency,
            status: 'approved',
            decided_at: now,
          }),
        })
        .onConflict((conflict) => conflict.doNothing())
        .execute(),
    );
    if (held.status !== 'canceled') {
      const cancelled = yield* Effect.result(
        client.cancelSubscription(subscriptionId, 'immediately'),
      );
      if (Result.isSuccess(cancelled)) {
        yield* store(cancelled.success);
      } else {
        yield* refundAndCancel(subscriptionId, null, 'billing_returned_cancel_failed');
      }
      yield* logWithLoggerEffect(logger, 'info', 'billing_payment_returned', {
        subscriptionId,
        transactionId,
      });
    }
    return held.user_id;
  });

  /** Reads a subscription the server holds from Paddle again and stores it. */
  const resync = Effect.fnUntraced(function* (subscriptionId: string) {
    if (paddle === null) return;
    const held = yield* readHolder(subscriptionId);
    if (held === undefined) return;
    yield* store(yield* paddle.getSubscription(subscriptionId));
  });

  /**
   * Lowers what the account holds ahead of telling Paddle, in the statement
   * that checks its boxes and its linked machines still fit (a privileged
   * account's always do); the answer names which would not.
   */
  const lowerFirst = Effect.fnUntraced(function* (userId: string, plan: PaidPlan, extras: Extras) {
    const boxesFit = sql<boolean>`${usedQuartersSql(userId)}
      <= ${PLAN_QUARTER_POOLS[plan] + extras.quarters}`;
    const machinesFit = sql<boolean>`(SELECT count(*) FROM daemons
      WHERE daemons.user_id = ${userId} AND daemons.box_id IS NULL)
      <= ${PLAN_MACHINES[plan] + extras.machines}`;
    const lowered = yield* query('lower', () =>
      db
        .updateTable('subscriptions')
        .set({ plan, extra_machines: extras.machines, extra_quarters: extras.quarters })
        .where('user_id', '=', userId)
        .where(sql<boolean>`(${privilegedSql(userId)} OR (${boxesFit} AND ${machinesFit}))`)
        .executeTakeFirst(),
    );
    if (Number(lowered.numUpdatedRows) === 1) return;
    const fit = yield* query('read-fit', () =>
      db.selectNoFrom([boxesFit.as('boxes')]).executeTakeFirstOrThrow(),
    );
    return yield* new BillingError({ code: fit.boxes ? 'machines_need_room' : 'boxes_need_pools' });
  });

  /** Sends new items to Paddle and stores its answer; a refusal restores Paddle's record. */
  const replaceItems = Effect.fnUntraced(function* (
    client: PaddleClient,
    subscriptionId: string,
    items: readonly PaddleItem[],
  ) {
    const updated = yield* client.replaceItems(subscriptionId, items).pipe(
      Effect.tapError(() =>
        resync(subscriptionId).pipe(
          // The next notification reads it again; until then the record holds the lower limit.
          Effect.catch((error) =>
            logWithLoggerEffect(logger, 'warn', 'billing_resync_failed', {
              subscriptionId,
              errorTag: error._tag,
            }),
          ),
        ),
      ),
    );
    yield* store(updated);
  });

  /** Refuses any purchase by an unlimited account, before Paddle hears of it. */
  const refuseUnlimited = Effect.fnUntraced(function* (userId: string) {
    const row = yield* query('read-privilege', () =>
      db.selectNoFrom([privilegedSql(userId).as('privileged')]).executeTakeFirstOrThrow(),
    );
    if (row.privileged) return yield* new BillingError({ code: 'account_unlimited' });
  });

  /**
   * Refuses a change that leaves the account holding `quarters` quarter pools
   * when the hosts have no room for what of them its boxes do not take yet.
   * Run under `selling`, up to the change's own record.
   */
  const requireRoom = Effect.fnUntraced(function* (userId: string, quarters: number) {
    const { forSale, used } = yield* roomForSale(db, boxHosts, logger, userId);
    if (Math.max(0, quarters - used) > forSale) {
      return yield* new BillingError({ code: 'room_sold_out' });
    }
  });

  /**
   * Ends a checkout nobody paid: cancels its transaction with Paddle and
   * forgets it. False, and kept, when it was paid: its subscription binds it.
   */
  const closeCheckout = Effect.fnUntraced(function* (client: PaddleClient, transactionId: string) {
    const transaction = yield* client.getTransaction(transactionId);
    if (transaction.status === 'draft' || transaction.status === 'ready') {
      yield* client.cancelTransaction(transactionId);
    } else if (transaction.status !== 'canceled') {
      return false;
    }
    yield* query('forget-checkout', () =>
      db.deleteFrom('billing_checkouts').where('transaction_id', '=', transactionId).execute(),
    );
    return true;
  });

  /** Creates the checkout's transaction with Paddle and records it for the account. */
  const openCheckout = Effect.fnUntraced(function* (
    client: PaddleClient,
    paddleConfig: PaddleConfig,
    userId: string,
    plan: PaidPlan,
    notice: BrowserNotice,
  ) {
    const created = yield* client.createCheckout(
      itemsFor(paddleConfig.prices, plan, NO_EXTRAS),
      userId,
      paddleConfig.checkoutUrl,
    );
    const now = yield* Clock.currentTimeMillis;
    yield* query('record-checkout', () =>
      db
        .insertInto('billing_checkouts')
        .values({ transaction_id: created.id, user_id: userId, plan, created_at: now })
        .execute(),
    );
    // After the checkout's own row, so a failed write leaves a transaction the
    // next checkout still finds and cancels. No notice, no page to pay on.
    yield* recordBrowserNotice(db, userId, notice, created.id);
    return created.url;
  });

  const checkout = Effect.fn('BillingService.checkout')(function* (
    userId: string,
    plan: PaidPlan,
    notice: BrowserNotice,
  ) {
    const { client, config: paddleConfig } = yield* requirePaddle();
    yield* refuseUnlimited(userId);
    const held = yield* readSubscription(userId);
    if (held !== undefined && held.status !== 'canceled') {
      return yield* new BillingError({ code: 'subscription_exists' });
    }
    // One open checkout per account: an earlier one nobody paid is cancelled,
    // so two tabs cannot both end in a subscription.
    const open = yield* query('read-checkouts', () =>
      db
        .selectFrom('billing_checkouts')
        .select('transaction_id')
        .where('user_id', '=', userId)
        .execute(),
    );
    for (const { transaction_id: transactionId } of open) {
      if (!(yield* closeCheckout(client, transactionId))) {
        return yield* new BillingError({ code: 'checkout_pending' });
      }
    }
    // The checkout's row holds Ultra's pool from its insert, so the room is
    // checked and the row written under one hold of `selling`.
    if (plan === 'ultra') {
      return yield* selling.withPermits(1)(
        Effect.gen(function* () {
          yield* requireRoom(userId, PLAN_QUARTER_POOLS.ultra);
          return yield* openCheckout(client, paddleConfig, userId, plan, notice);
        }),
      );
    }
    return yield* openCheckout(client, paddleConfig, userId, plan, notice);
  });

  const changePlan = Effect.fn('BillingService.changePlan')(function* (
    userId: string,
    plan: PaidPlan,
  ) {
    const { client, config: paddleConfig } = yield* requirePaddle();
    yield* refuseUnlimited(userId);
    const row = yield* entitledSubscription(userId);
    if (row.plan === plan) return yield* new BillingError({ code: 'plan_unchanged' });
    const extras = extrasOf(row);
    const items = itemsFor(paddleConfig.prices, plan, extras);
    // Pro holds fewer machines and no pool of its own, so moving to it lowers both first.
    if (plan === 'pro') {
      yield* lowerFirst(userId, 'pro', extras);
      return yield* replaceItems(client, row.subscription_id, items);
    }
    // Ultra adds its pool: sold only while the hosts have room for it.
    yield* selling.withPermits(1)(
      Effect.gen(function* () {
        yield* requireRoom(userId, PLAN_QUARTER_POOLS.ultra + extras.quarters);
        yield* replaceItems(client, row.subscription_id, items);
      }),
    );
  });

  /** Sets one of the subscription's extras; lowering one is checked against what the account uses. */
  const setExtras = Effect.fnUntraced(function* (userId: string, change: Partial<Extras>) {
    const { client, config: paddleConfig } = yield* requirePaddle();
    yield* refuseUnlimited(userId);
    const row = yield* entitledSubscription(userId);
    if (row.plan !== 'pro' && row.plan !== 'ultra') {
      return yield* new BillingError({ code: 'no_subscription' });
    }
    const held = extrasOf(row);
    const extras = { ...held, ...change };
    if (extras.machines === held.machines && extras.quarters === held.quarters) return;
    const items = itemsFor(paddleConfig.prices, row.plan, extras);
    if (extras.machines < held.machines || extras.quarters < held.quarters) {
      yield* lowerFirst(userId, row.plan, extras);
    }
    if (extras.quarters <= held.quarters) {
      return yield* replaceItems(client, row.subscription_id, items);
    }
    // More quarter pools are sold only while the hosts have room for them.
    const plan = row.plan;
    yield* selling.withPermits(1)(
      Effect.gen(function* () {
        yield* requireRoom(userId, PLAN_QUARTER_POOLS[plan] + extras.quarters);
        yield* replaceItems(client, row.subscription_id, items);
        // The Mini box the account waited for, or had held for it, is bought:
        // its place leaves the list, and a hold stops counting beside the sale.
        yield* query('forget-waited-quarter', () =>
          db
            .deleteFrom('room_waitlist')
            .where('quarters', '=', 1)
            .where('address', '=', (users) =>
              users.selectFrom('users').select('username').where('id', '=', userId),
            )
            .execute(),
        );
      }),
    );
  });

  /**
   * Refunds the first payment, less what the account's boxes used of the pool
   * it bought (`refundKeeps`), and ends the subscription at once. Only the first: pools bought later in
   * the window are server resources, and refunding them would let an account
   * run a hundred pools for two weeks and pay nothing.
   */
  const refund = Effect.fn('BillingService.refund')(function* (userId: string) {
    const { client } = yield* requirePaddle();
    const now = yield* Clock.currentTimeMillis;
    const row = yield* query('read-pool-use', () =>
      db
        .selectFrom('subscriptions')
        .selectAll()
        .select(poolUseSql(now).as('poolUse'))
        .where('user_id', '=', userId)
        .executeTakeFirst(),
    );
    if (
      row === undefined ||
      !ENTITLED.has(row.status) ||
      row.first_billed_at === null ||
      row.period_ends_at === null ||
      now >= row.first_billed_at + REFUND_WINDOW_MS
    ) {
      return yield* new BillingError({ code: 'refund_unavailable' });
    }
    const { use, of } = refundKeeps(
      { ...row, first_billed_at: row.first_billed_at, period_ends_at: row.period_ends_at },
      Number(row.poolUse),
    );
    const first = yield* client.getPayment(row.first_transaction_id);
    const part =
      use === 0
        ? null
        : { itemId: first.itemId, amount: Math.floor((first.refundable * (of - use)) / of) };
    if (part !== null && part.amount <= 0) {
      return yield* new BillingError({ code: 'refund_unavailable' });
    }
    // The claim comes first: its unique keys are what make the refund once
    // per account, Paddle customer and card, even for two requests at once.
    const claimed = yield* Effect.tryPromise({
      try: () =>
        db
          .insertInto('billing_refunds')
          .values({
            user_id: userId,
            customer_id: row.customer_id,
            card: first.card === null ? null : cardFingerprint(first.card),
            subscription_id: row.subscription_id,
            refunded_at: now,
            transaction_id: row.first_transaction_id,
            amount: part?.amount ?? first.refundable,
            currency: row.currency,
          })
          .execute()
          .then(() => true),
      catch: (cause) => cause,
    }).pipe(
      Effect.catch((cause) =>
        cause instanceof Error && /UNIQUE constraint failed/.test(cause.message)
          ? Effect.succeed(false)
          : Effect.fail(infrastructureError('billing', 'claim-refund')(cause)),
      ),
    );
    if (!claimed) return yield* new BillingError({ code: 'refund_unavailable' });

    const refunded = yield* Effect.result(client.refundTransaction(row.first_transaction_id, part));
    if (Result.isFailure(refunded)) {
      const { status } = refunded.failure;
      if (status !== null && status >= 400 && status < 500) {
        // Paddle refused the request: nothing was refunded, and the account may ask again.
        yield* query('release-refund', () =>
          db.deleteFrom('billing_refunds').where('user_id', '=', userId).execute(),
        ).pipe(
          // The claim stays: this account cannot ask again until an operator clears it.
          Effect.catch((error) =>
            logWithLoggerEffect(logger, 'error', 'billing_refund_release_failed', {
              userId,
              errorTag: error._tag,
            }),
          ),
        );
        return yield* Effect.fail(refunded.failure);
      }
      // No answer, or one that says nothing (a 5xx): Paddle may have refunded.
      // The claim stands, the plan ends, and `followRefunds` reads which it was.
      yield* refundAndCancel(row.subscription_id, null, 'billing_refund_unanswered');
      return;
    }
    yield* followRefund(row.first_transaction_id, [refunded.success]);
    // Refunded: the cancellation is owed from here, and a refusal leaves it
    // queued for the maintenance loop rather than charging the next renewal.
    const cancelled = yield* Effect.result(
      client.cancelSubscription(row.subscription_id, 'immediately'),
    );
    if (Result.isSuccess(cancelled)) {
      yield* store(cancelled.success);
    } else {
      yield* refundAndCancel(row.subscription_id, null, 'billing_refund_cancel_failed');
    }
    yield* logWithLoggerEffect(logger, 'info', 'billing_refunded', {
      subscriptionId: row.subscription_id,
      poolUse: use,
      poolOf: of,
    });
  });

  /**
   * One billing change per account at a time. A change reads what the account
   * holds, asks Paddle, then stores Paddle's answer; two of them interleaved
   * could store an older answer last and leave pools nobody pays for, or open
   * two checkouts that both get paid. A second change while one runs is
   * refused, as snapshot saves are (one server process holds every account).
   */
  const exclusive = <A, E, R>(
    userId: string,
    change: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | BillingError, R> =>
    // Taking and releasing the account are uninterruptible, so a request
    // aborted at any point leaves no account held.
    Effect.acquireUseRelease(
      Effect.suspend(() => {
        if (changing.has(userId)) return Effect.fail(new BillingError({ code: 'change_pending' }));
        changing.add(userId);
        return Effect.void;
      }),
      () => change,
      () =>
        Effect.sync(() => {
          changing.delete(userId);
        }),
    );

  return {
    read: Effect.fn('BillingService.read')(function* (userId: string) {
      const now = yield* Clock.currentTimeMillis;
      const row = yield* query('read', () =>
        db
          .selectFrom('users')
          .leftJoin('subscriptions', 'subscriptions.user_id', 'users.id')
          .leftJoin('billing_refunds', 'billing_refunds.user_id', 'users.id')
          .select([
            'users.privileged_at',
            'subscriptions.status',
            'subscriptions.currency',
            'users.created_at',
            'users.trial_spent',
            'subscriptions.plan',
            'subscriptions.extra_machines',
            'subscriptions.extra_quarters',
            'subscriptions.first_billed_at',
            'subscriptions.period_ends_at',
            'subscriptions.cancel_at',
            'subscriptions.ended_at',
            'subscriptions.first_plan',
            'subscriptions.subscription_id',
            'billing_refunds.status as refundStatus',
            'billing_refunds.amount as refundAmount',
            'billing_refunds.currency as refundCurrency',
            'billing_refunds.subscription_id as refundSubscriptionId',
            sql<
              number | null
            >`COALESCE(billing_refunds.decided_at, billing_refunds.refunded_at)`.as('refundAt'),
            poolUseSql(now).as('poolUse'),
            poolQuartersSql(userId).as('poolQuarters'),
            usedQuartersSql(userId).as('usedQuarters'),
            sql<number>`EXISTS (SELECT 1 FROM billing_refunds AS spent
              WHERE spent.user_id = ${userId}
                OR spent.customer_id = subscriptions.customer_id)`.as('refunded'),
            sql<number>`COALESCE((SELECT room_waitlist.quarters FROM room_waitlist
              WHERE room_waitlist.address = users.username), 0)`.as('waiting'),
            sql<number | null>`(SELECT room_waitlist.held_until FROM room_waitlist
              WHERE room_waitlist.address = users.username
                AND room_waitlist.held_until > ${now})`.as('heldUntil'),
          ])
          .where('users.id', '=', userId)
          .executeTakeFirstOrThrow(),
      );
      const { machineUsage } = yield* query('read-machines', () =>
        readMachineUsage(db, userId, now, trialMoment(paddle !== null, now)),
      );
      const entitled = row.status !== null && ENTITLED.has(row.status);
      const trialEnds = trialEndsAt(row.created_at, row.trial_spent);
      const paid = entitled && (row.plan === 'pro' || row.plan === 'ultra') ? row.plan : null;
      // A server that sells no plan ends no trial.
      const plan = paid ?? (paddle === null || now < trialEnds ? 'trial' : 'none');
      const unlimited = row.privileged_at !== null;
      const firstBilledAt = row.first_billed_at;
      const periodEndsAt = row.period_ends_at;
      const firstPlan = row.first_plan;
      const offer =
        entitled &&
        firstBilledAt !== null &&
        periodEndsAt !== null &&
        firstPlan !== null &&
        !row.refunded &&
        now < firstBilledAt + REFUND_WINDOW_MS
          ? {
              until: firstBilledAt + REFUND_WINDOW_MS,
              ...refundKeeps(
                {
                  first_plan: firstPlan,
                  first_billed_at: firstBilledAt,
                  period_ends_at: periodEndsAt,
                },
                Number(row.poolUse),
              ),
            }
          : null;
      // What the account could add: the room on sale to it, less what it
      // already holds and its boxes do not take. A deployment that sells
      // nothing asks its hosts only for an unlimited account, the one that
      // places boxes there.
      const unplaced = Math.max(0, Number(row.poolQuarters) - Number(row.usedQuarters));
      const room =
        paddle === null && !unlimited
          ? 0
          : Math.max(0, (yield* roomForSale(db, boxHosts, logger, userId)).forSale - unplaced);
      return {
        available: paddle !== null,
        plan,
        trialEndsAt: trialEnds,
        unlimited,
        status: parseStatus(row.status),
        currency: row.currency ?? null,
        extraMachines: paid === null ? 0 : (row.extra_machines ?? 0),
        extraQuarters: paid === null ? 0 : (row.extra_quarters ?? 0),
        pools: {
          total: unlimited ? null : Number(row.poolQuarters) / 4,
          used: Number(row.usedQuarters) / 4,
        },
        machines: machineUsage,
        periodEndsAt: row.period_ends_at ?? null,
        cancelAt: row.cancel_at ?? null,
        ended: endedPlan(row),
        refund: offer === null ? null : { until: offer.until, used: offer.use / offer.of },
        refunded: shownRefund(row),
        room,
        waitlist: waitlist ? waited(Number(row.waiting)) : null,
        heldUntil: waitlist && row.heldUntil !== null ? Number(row.heldUntil) : null,
      } satisfies BillingResponse;
    }),

    checkout: (userId, plan, notice) => exclusive(userId, checkout(userId, plan, notice)),
    changePlan: (userId, plan) => exclusive(userId, changePlan(userId, plan)),
    setExtraQuarters: (userId, extraQuarters) =>
      exclusive(userId, setExtras(userId, { quarters: extraQuarters })),
    setExtraMachines: (userId, extraMachines) =>
      exclusive(userId, setExtras(userId, { machines: extraMachines })),
    refund: (userId) => exclusive(userId, refund(userId)),

    portal: Effect.fn('BillingService.portal')(function* (userId: string) {
      const { client } = yield* requirePaddle();
      const row = yield* readSubscription(userId);
      if (row === undefined) return yield* new BillingError({ code: 'no_subscription' });
      return yield* client.portalUrl(row.customer_id, row.subscription_id);
    }),

    cancelAtPeriodEnd: Effect.fn('BillingService.cancelAtPeriodEnd')(function* (userId: string) {
      if (paddle === null) return;
      const row = yield* readSubscription(userId);
      if (row === undefined || !ENTITLED.has(row.status) || row.cancel_at !== null) return;
      yield* store(yield* paddle.cancelSubscription(row.subscription_id, 'next_billing_period'));
    }),

    confirmEnded: Effect.fn('BillingService.confirmEnded')(function* (userId: string) {
      if (paddle === null) return false;
      const row = yield* readSubscription(userId);
      if (row === undefined) return false;
      const subscription = yield* paddle.getSubscription(row.subscription_id);
      yield* store(subscription);
      return subscription.status === 'canceled';
    }),

    verify: (signature, body) =>
      config !== undefined &&
      verifyPaddleSignature(signature, body, Redacted.value(config.webhookSecret)),

    notify: Effect.fn('BillingService.notify')(function* (notification: PaddleNotification) {
      if (notification.kind === 'other' || paddle === null) return null;
      if (notification.kind === 'adjustment') {
        const settled = yield* settleAdjustments(paddle, notification.transactionId);
        if (settled !== null) yield* announce(settled);
        return null;
      }
      const { subscriptionId, transactionId } = notification;
      const held = yield* readHolder(subscriptionId);
      if (held !== undefined) {
        yield* store(yield* paddle.getSubscription(subscriptionId));
        yield* announce(held.user_id);
        return null;
      }
      // Only its creation, or the payment that created it, names the checkout.
      if (transactionId === null) return null;
      const checkout = yield* query('read-checkout', () =>
        db
          .selectFrom('billing_checkouts')
          .select(['user_id', 'plan'])
          .where('transaction_id', '=', transactionId)
          .executeTakeFirst(),
      );
      if (checkout !== undefined) {
        const subscription = yield* paddle.getSubscription(subscriptionId);
        const purchase = yield* bind(paddle, checkout, subscription, transactionId);
        yield* announce(checkout.user_id);
        return purchase;
      }
      // Paid on a checkout no account can claim: one opened with the public
      // token elsewhere, an account's second at once, or an erased account's.
      yield* refundAndCancel(subscriptionId, transactionId, 'billing_unbound_subscription');
      return null;
    }),

    followRefunds: Effect.fn('BillingService.followRefunds')(function* () {
      if (paddle === null) return;
      const open = yield* query('read-open-refunds', () =>
        db
          .selectFrom('billing_refunds')
          .select('transaction_id')
          .where('transaction_id', 'is not', null)
          .where((eb) => eb.or([eb('status', 'is', null), eb('status', '=', 'pending')]))
          .execute(),
      );
      for (const { transaction_id: transactionId } of open) {
        if (transactionId === null) continue;
        yield* settleAdjustments(paddle, transactionId).pipe(
          Effect.flatMap((userId) => (userId === null ? Effect.void : announce(userId))),
          Effect.catch((error) =>
            logWithLoggerEffect(logger, 'warn', 'billing_refund_follow_failed', {
              transactionId,
              errorTag: error._tag,
            }),
          ),
        );
      }
    }),

    drainCancellations: Effect.fn('BillingService.drainCancellations')(function* () {
      if (paddle === null) return;
      const owed = yield* query('read-cancellations', () =>
        db
          .selectFrom('subscription_cancellations')
          .select(['subscription_id', 'refund_transaction_id'])
          .orderBy('requested_at')
          .execute(),
      );
      for (const row of owed) {
        const subscriptionId = row.subscription_id;
        if (row.refund_transaction_id !== null) {
          // Owed as unbound, then bound by a notification handled beside the
          // one that queued it: an account holds it, so it stays.
          const held = yield* readHolder(subscriptionId);
          if (held !== undefined) {
            yield* query('forget-cancellation', () =>
              db
                .deleteFrom('subscription_cancellations')
                .where('subscription_id', '=', subscriptionId)
                .execute(),
            );
            continue;
          }
        }
        // Cancelled first, so no refund Paddle refuses can let it renew.
        // Cancelled already (by the account, or an earlier pass whose answer
        // was lost) is done too: Paddle refuses to cancel it again.
        const cancelled = yield* paddle.cancelSubscription(subscriptionId, 'immediately').pipe(
          Effect.as(true),
          Effect.catch(() =>
            paddle.getSubscription(subscriptionId).pipe(
              Effect.map((subscription) => subscription.status === 'canceled'),
              Effect.catch(() => Effect.succeed(false)),
            ),
          ),
        );
        if (!cancelled) {
          yield* logWithLoggerEffect(logger, 'warn', 'billing_cancellation_failed', {
            subscriptionId,
          });
          continue;
        }
        if (row.refund_transaction_id !== null) {
          const refunded = yield* Effect.result(
            paddle.refundTransaction(row.refund_transaction_id, null),
          );
          if (Result.isFailure(refunded)) {
            // Cancelled, so nothing more is charged; the refund is asked again
            // each pass, and logged for an operator until Paddle takes it.
            yield* logWithLoggerEffect(logger, 'error', 'billing_unbound_refund_failed', {
              subscriptionId,
            });
            continue;
          }
        }
        yield* query('forget-cancellation', () =>
          db
            .deleteFrom('subscription_cancellations')
            .where('subscription_id', '=', subscriptionId)
            .execute(),
        );
        yield* logWithLoggerEffect(logger, 'info', 'billing_subscription_cancelled', {
          subscriptionId,
          refunded: row.refund_transaction_id !== null,
        });
      }
    }),

    expireCheckouts: Effect.fn('BillingService.expireCheckouts')(function* () {
      if (paddle === null) return;
      const now = yield* Clock.currentTimeMillis;
      const expired = yield* query('read-expired-checkouts', () =>
        db
          .selectFrom('billing_checkouts')
          .select('transaction_id')
          .where('created_at', '<=', now - CHECKOUT_HOLD_MS)
          .orderBy('created_at')
          .execute(),
      );
      for (const { transaction_id: transactionId } of expired) {
        // Paid meanwhile, it stays for its subscription to bind; a refusal
        // stays for the next pass, its room still held.
        const closed = yield* Effect.result(closeCheckout(paddle, transactionId));
        if (Result.isFailure(closed)) {
          if (Predicate.isTagged(closed.failure, 'InfrastructureError')) {
            return yield* closed.failure;
          }
          yield* logWithLoggerEffect(logger, 'warn', 'billing_checkout_expiry_failed', {
            transactionId,
            errorTag: closed.failure._tag,
          });
        }
      }
    }),

    clientToken: config?.clientToken ?? null,

    offer: (clientIp) =>
      Effect.gen(function* () {
        const { client, config } = yield* requirePaddle();
        const [locale, { forSale }] = yield* Effect.all(
          [
            // No address to place (a socket without one) is a visitor Paddle cannot place.
            isIpAddress(clientIp)
              ? client.previewLocale(config.prices.pro, clientIp)
              : Effect.succeed({ country: null, currency: null }),
            roomForSale(db, boxHosts, logger, null),
          ],
          { concurrency: 'unbounded' },
        );
        return {
          locale:
            locale.country === null ? null : { country: locale.country, currency: locale.currency },
          room: Math.min(PLAN_QUARTER_POOLS.ultra, Math.max(0, forSale)),
        } satisfies Offer;
      }),
  };
}

/** A stored waitlist place's room; 0 for none (the column allows nothing else). */
function waited(quarters: number): WaitedQuarters | 0 {
  return quarters === 1 || quarters === 4 ? quarters : 0;
}

function parseStatus(value: string | null): SubscriptionStatus | null {
  if (value === null) return null;
  if (
    value === 'active' ||
    value === 'trialing' ||
    value === 'past_due' ||
    value === 'paused' ||
    value === 'canceled'
  ) {
    return value;
  }
  throw new Error(`Unknown subscription status: ${value}`);
}
