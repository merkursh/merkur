import {
  BOX_SIZE_QUARTER_POOLS,
  type BoxSize,
  PLAN_MACHINES,
  PLAN_QUARTER_POOLS,
  REFUND_WINDOW_MS,
  TRIAL_MS,
} from '@merkur/shared/api-schema';
import { Data, Effect } from 'effect';
import { type Expression, type Kysely, sql } from 'kysely';

import type { DatabaseSchema } from '../db/types';
import { type InfrastructureError, infrastructureError } from './errors';

/**
 * What an account's plan entitles it to, as SQL each limit is checked in.
 *
 * Every limit is evaluated inside the statement that would exceed it (the
 * claim approval for machines, the box insert for pools), so two requests
 * racing at a limit cannot both pass a count taken before either wrote. A
 * subscription entitles while Paddle reports it `active` or `past_due`: a
 * failed renewal keeps the plan's machines through Paddle's retries. Without
 * one, an account is on its trial for `TRIAL_MS` from its creation, and on
 * nothing after; an account whose mailbox already had a trial
 * (`users.trial_spent`, `trial_mailboxes`) has none. On a server that sells
 * no plan (no Paddle configured) the
 * trial never ends (`TrialMoment`). Its pools are held only while it is `active`: an unpaid
 * renewal stops the boxes (`billing-lapse.ts`) until Paddle collects, and
 * deletes nothing. Pools are counted in quarter pools, the size of a Mini
 * box. A privileged account (`users.privileged_at`) has no limit of any kind.
 */

/** Subscription statuses that entitle, as an SQL list. */
const ENTITLED = sql`('active', 'past_due')`;

/**
 * The account a limit is read for: an id, or a column of the row a statement
 * is on (`sql.ref('subscriptions.user_id')`). Each subquery names its own
 * table under an alias, so an outer row's column is never shadowed by it.
 */
type Account = string | Expression<string>;

/**
 * When an account's trial is judged: the moment, or null on a server that
 * sells no plan, where no trial ends and every account keeps its allowance.
 */
export type TrialMoment = number | null;

/** The moment trials are judged at on a server that does, or does not, sell plans. */
export function trialMoment(sellsPlans: boolean, now: number): TrialMoment {
  return sellsPlans ? now : null;
}

/**
 * When an account's trial ends: `TRIAL_MS` after its creation, or at it for an
 * account whose mailbox already had a trial (`users.trial_spent`).
 */
export function trialEndsAt(createdAt: number, trialSpent: number): number {
  return trialSpent === 0 ? createdAt + TRIAL_MS : createdAt;
}

/** Whether the account is inside its trial at `at`, as `trialEndsAt` reads it. */
function trialSql(userId: Account, at: TrialMoment) {
  if (at === null) return sql<boolean>`1`;
  return sql<boolean>`EXISTS (SELECT 1 FROM users AS own_trial
    WHERE own_trial.id = ${userId} AND own_trial.trial_spent = 0
      AND own_trial.created_at + ${TRIAL_MS} > ${at})`;
}

/** Whether the account holds a subscription that entitles. */
function subscribedSql(userId: Account) {
  return sql<boolean>`EXISTS (SELECT 1 FROM subscriptions AS own_plan
    WHERE own_plan.user_id = ${userId} AND own_plan.status IN ${ENTITLED})`;
}

/**
 * How many of its own machines the account may link: its plan's and the extra
 * machines it bought, its trial's without a plan, and none after.
 */
export function machineLimitSql(userId: Account, at: TrialMoment) {
  return sql<number>`coalesce((SELECT (CASE own_limit.plan
        WHEN 'ultra' THEN ${PLAN_MACHINES.ultra} ELSE ${PLAN_MACHINES.pro} END)
      + own_limit.extra_machines
    FROM subscriptions AS own_limit
    WHERE own_limit.user_id = ${userId} AND own_limit.status IN ${ENTITLED}),
    CASE WHEN ${trialSql(userId, at)} THEN ${PLAN_MACHINES.trial} ELSE ${PLAN_MACHINES.none} END)`;
}

/**
 * Whether the account may use the service at `at`: open, resume and renew
 * sessions, and have its daemons admitted to the edge and STUN. It needs its
 * trial or a plan, and no more linked machines than that allows (an account
 * re-subscribing to a smaller plan unlinks the rest first). An operator
 * account always may.
 */
export function accessSql(userId: Account, at: TrialMoment) {
  return sql<boolean>`(${privilegedSql(userId)}
    OR ((${subscribedSql(userId)} OR ${trialSql(userId, at)})
      AND ${linkedMachinesSql(userId)} <= ${machineLimitSql(userId, at)}))`;
}

/** The account's linked machines; a box is not one of them. */
function linkedMachinesSql(userId: Account) {
  return sql<number>`(SELECT count(*) FROM daemons AS own_machine
    WHERE own_machine.user_id = ${userId} AND own_machine.box_id IS NULL)`;
}

/** Quarter pools a plan named by `plan` includes (`PLAN_QUARTER_POOLS`), as SQL. */
function planQuartersSql(plan: Expression<string>) {
  return sql<number>`(CASE ${plan} WHEN 'ultra' THEN ${PLAN_QUARTER_POOLS.ultra}
    ELSE ${PLAN_QUARTER_POOLS.pro} END)`;
}

/**
 * Quarter pools the account holds while it is paid: Ultra's whole pool and
 * the quarters either plan bought. A trial holds none.
 */
export function poolQuartersSql(userId: Account) {
  return sql<number>`coalesce((SELECT ${planQuartersSql(sql.ref('own_pools.plan'))}
      + own_pools.extra_quarters
    FROM subscriptions AS own_pools
    WHERE own_pools.user_id = ${userId} AND own_pools.status = 'active'), 0)`;
}

/**
 * Quarter pools of box room accounts other than `except` are owed and no box
 * of theirs takes yet: what a subscription that entitles holds beyond its
 * boxes (`past_due` too, whose pools come back once Paddle collects), and the
 * pool an open Ultra checkout would bring beyond the boxes its account still
 * has, and the room a waitlist place mailed at `now` still holds for its
 * address (`room-waitlist.ts`). A hold for Ultra stops counting once its
 * address's account has an Ultra checkout open or an Ultra subscription,
 * which count the pool themselves. `except` null counts every account.
 */
export function promisedQuartersSql(except: string | null, now: number) {
  return sql<number>`(coalesce((SELECT sum(max(0,
        ${planQuartersSql(sql.ref('promised.plan'))} + promised.extra_quarters
        - ${usedQuartersSql(sql.ref('promised.user_id'))}))
      FROM subscriptions AS promised
      WHERE promised.status IN ${ENTITLED} AND promised.user_id IS NOT ${except}), 0)
    + coalesce((SELECT sum(max(0,
        ${PLAN_QUARTER_POOLS.ultra} - ${usedQuartersSql(sql.ref('opened.user_id'))}))
      FROM billing_checkouts AS opened
      WHERE opened.plan = 'ultra' AND opened.user_id IS NOT ${except}), 0)
    + coalesce((SELECT sum(held.quarters)
      FROM room_waitlist AS held
      LEFT JOIN users AS holder ON holder.username = held.address
      WHERE held.held_until > ${now}
        AND (${except} IS NULL OR holder.id IS NOT ${except})
        AND NOT (held.quarters = ${PLAN_QUARTER_POOLS.ultra} AND (
          EXISTS (SELECT 1 FROM billing_checkouts AS holding
            WHERE holding.user_id = holder.id AND holding.plan = 'ultra')
          OR EXISTS (SELECT 1 FROM subscriptions AS holding
            WHERE holding.user_id = holder.id AND holding.plan = 'ultra'
              AND holding.status IN ${ENTITLED})))), 0))`;
}

/** Quarter pools the account's boxes take, those being created included. */
export function usedQuartersSql(userId: Account) {
  return sql<number>`coalesce((SELECT sum(CASE own_box.size
      WHEN 'mini' THEN ${BOX_SIZE_QUARTER_POOLS.mini}
      WHEN 'small' THEN ${BOX_SIZE_QUARTER_POOLS.small}
      WHEN 'standard' THEN ${BOX_SIZE_QUARTER_POOLS.standard}
      ELSE ${BOX_SIZE_QUARTER_POOLS.large} END)
    FROM boxes AS own_box WHERE own_box.user_id = ${userId}), 0)`;
}

/**
 * `pool_use` of the subscription row a statement is on, brought up to `now`:
 * what of the room the first payment bought (its plan's quarter pools, never
 * the extra pools bought later) its account's boxes hold, times how long
 * they have held it since `pool_use_at`, counted inside the refund window
 * only. A row Paddle has not yet reported a first payment for counts none.
 */
export function poolUseSql(now: number) {
  return sql<number>`(subscriptions.pool_use + coalesce(
    min(${planQuartersSql(sql.ref('subscriptions.first_plan'))},
      ${usedQuartersSql(sql.ref('subscriptions.user_id'))})
      * max(0, min(${now}, subscriptions.first_billed_at + ${REFUND_WINDOW_MS})
        - max(subscriptions.pool_use_at, subscriptions.first_billed_at)), 0))`;
}

/**
 * Brings the account's `pool_use` up to `now`, inside the transaction that
 * next inserts or deletes one of its boxes, so the time until now is counted
 * at what the boxes held before that write.
 */
export async function settlePoolUse(
  db: Kysely<DatabaseSchema>,
  userId: Account,
  now: number,
): Promise<void> {
  await db
    .updateTable('subscriptions')
    .set({ pool_use: poolUseSql(now), pool_use_at: now })
    .where('user_id', '=', userId)
    .execute();
}

/** Deletes a box's row, which frees its room; run inside a transaction. */
export async function deleteBoxRow(
  db: Kysely<DatabaseSchema>,
  boxId: string,
  now: number,
): Promise<void> {
  await settlePoolUse(
    db,
    sql<string>`(SELECT gone.user_id FROM boxes AS gone WHERE gone.id = ${boxId})`,
    now,
  );
  await db.deleteFrom('boxes').where('id', '=', boxId).execute();
}

export function privilegedSql(userId: Account) {
  return sql<boolean>`EXISTS (SELECT 1 FROM users AS own_user
    WHERE own_user.id = ${userId} AND own_user.privileged_at IS NOT NULL)`;
}

/** Whether the account's plan holds any pools; an operator account's always does. */
export function holdsPoolsSql(userId: Account) {
  return sql<boolean>`(${privilegedSql(userId)} OR ${poolQuartersSql(userId)} > 0)`;
}

/** Whether the account's boxes all fit in its pools; an operator account's always do. */
export function boxesFitSql(userId: Account) {
  return sql<boolean>`(${privilegedSql(userId)}
    OR ${usedQuartersSql(userId)} <= ${poolQuartersSql(userId)})`;
}

/** Whether a box of `size` fits in what the account's pools have left. */
export function boxFitsSql(userId: string, size: BoxSize) {
  return sql<boolean>`(${privilegedSql(userId)}
    OR ${usedQuartersSql(userId)} + ${BOX_SIZE_QUARTER_POOLS[size]} <= ${poolQuartersSql(userId)})`;
}

/** The account's pools have no room for the box asked for, or it has no pools at all. */
export class BoxPoolsError extends Data.TaggedError('BoxPoolsError')<{
  readonly size: BoxSize | null;
}> {}

/**
 * Refuses an account whose pools could not take a box of `size`, or with no
 * pools at all when `size` is null, before any work is spent on the box. Only
 * a first answer: the box insert checks again in its own statement.
 */
export function requireBoxRoom(
  db: Kysely<DatabaseSchema>,
  userId: string,
  size: BoxSize | null,
): Effect.Effect<void, BoxPoolsError | InfrastructureError> {
  return Effect.gen(function* () {
    const row = yield* Effect.tryPromise({
      try: () =>
        db
          .selectNoFrom([
            (size === null ? holdsPoolsSql(userId) : boxFitsSql(userId, size)).as('fits'),
          ])
          .executeTakeFirstOrThrow(),
      catch: infrastructureError('entitlement', 'read-room'),
    });
    if (!row.fits) return yield* new BoxPoolsError({ size });
  });
}

/**
 * Refuses an account whose boxes no longer all fit its pools: a plan that
 * ended or is unpaid, or one moved below what its boxes take. Starting a
 * stopped box is refused then, so such an account's boxes stay stopped.
 */
export function requireBoxesFit(
  db: Kysely<DatabaseSchema>,
  userId: string,
): Effect.Effect<void, BoxPoolsError | InfrastructureError> {
  return Effect.gen(function* () {
    const row = yield* Effect.tryPromise({
      try: () => db.selectNoFrom([boxesFitSql(userId).as('fits')]).executeTakeFirstOrThrow(),
      catch: infrastructureError('entitlement', 'read-fit'),
    });
    if (!row.fits) return yield* new BoxPoolsError({ size: null });
  });
}

/** The account's quarter pools for its snapshot allowance; `null` is an operator account, unlimited. */
export function accountPoolQuarters(
  db: Kysely<DatabaseSchema>,
  userId: string,
): Effect.Effect<number | null, InfrastructureError> {
  return Effect.tryPromise({
    try: () =>
      db
        .selectNoFrom([
          privilegedSql(userId).as('privileged'),
          poolQuartersSql(userId).as('quarters'),
        ])
        .executeTakeFirstOrThrow(),
    catch: infrastructureError('entitlement', 'read-pools'),
  }).pipe(Effect.map((row) => (row.privileged ? null : Number(row.quarters))));
}
