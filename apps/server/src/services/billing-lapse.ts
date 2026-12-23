import { moneyText } from '@merkur/shared';
import { Clock, DateTime, Effect, Result } from 'effect';
import { type Expression, type Kysely, sql } from 'kysely';

import { ServerConfigService } from '../config';
import { DatabaseService } from '../db/client';
import type { DatabaseSchema } from '../db/types';
import { type Logger, logWithLoggerEffect } from '../logger';
import { type BillingService, BillingServiceTag, refundStatus } from './billing-service';
import { type BoxHostService, BoxHostServiceTag } from './box-host-service';
import { queueBoxRemovals } from './box-removal';
import { queueSnapshotRemovals } from './box-snapshot-service';
import { maintainConnectionsEffect } from './connections-service';
import { heldSql, sourcesHeldSql } from './data-hold';
import { type DeviceService, DeviceServiceTag } from './device-service';
import { accessSql, boxesFitSql, trialMoment } from './entitlement';
import { type InfrastructureError, infrastructureError } from './errors';
import { createResendMailSender, type MailSender } from './mail-sender';
import type { PushNotificationServiceTag } from './push-notification-service';
import { RoomWaitlistServiceTag } from './room-waitlist';
import { SessionServiceTag } from './session-service';

/**
 * How often billing's own maintenance runs. It paces only how long a box
 * keeps running past its plan's payment, how soon an ended plan's data is
 * deleted, and how soon an erased account's subscription is cancelled; none
 * is measured in less than minutes.
 */
export const BILLING_MAINTENANCE_INTERVAL = '5 minutes';

/** What one pass works with: the database, billing, the hosts, the devices, the mail and the clock. */
interface Pass {
  readonly db: Kysely<DatabaseSchema>;
  readonly billing: Pick<BillingService, 'confirmEnded'>;
  readonly boxHosts: BoxHostService;
  readonly devices: DeviceService;
  readonly logger: Logger;
  readonly now: number;
}

/** An account the pass has something to do for. */
interface Lapsed {
  readonly userId: string;
  readonly endedAt: number | null;
  readonly boxesStoppedAt: number | null;
}

/** One of an account's boxes not yet queued for removal. */
interface HeldBox {
  readonly id: string;
  readonly hostId: string;
}

const query = <A>(operation: string, run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: infrastructureError('billing-lapse', operation) });

const day = (at: number): string => DateTime.formatIsoDateUtc(DateTime.makeUnsafe(at));

/**
 * What happens to an account's boxes when its pools no longer hold them, and
 * to its boxes and snapshots once its plan has ended.
 *
 * Boxes that take more than the account's pools (a plan unpaid or ended, or
 * pools a change left short) are stopped, once (`boxes_stopped_at`), and a
 * stopped box is not started while that lasts; the mark clears once they fit
 * again, so the next shortfall stops them anew. Stopping deletes nothing.
 *
 * A plan that ended (`ended_at`) has every box and snapshot of its account
 * deleted, with nothing kept, once Paddle, asked just then, confirms the
 * subscription `canceled` (`BillingService.confirmEnded`). The server's own
 * record only picks which accounts to ask about: a wrong `ended_at` can delay
 * a deletion, never cause one. A transfer of the account's data waits for
 * its exports first (`sourcesHeldSql`). The owner is told beforehand, once
 * per scheduled end and once per unpaid renewal (`notifyEnding`); nothing is
 * sent after. An operator account is never swept.
 *
 * Each step is read again from the rows on every pass and leaves its mark only
 * once done, so a host, Paddle or a database that fails a pass is asked again
 * on the next.
 */
export function sweepLapsedPlansEffect(
  logger: Logger,
  /** How the owner is told the plan ends; null without email delivery, where nobody is. */
  mail: MailSender | null,
): Effect.Effect<
  void,
  InfrastructureError,
  DatabaseService | BillingServiceTag | BoxHostServiceTag | DeviceServiceTag
> {
  return Effect.gen(function* () {
    const db = yield* DatabaseService;
    const now = yield* Clock.currentTimeMillis;
    yield* clearStopped(db);
    yield* expireFinals(db, now);
    yield* notifyEnding(db, mail, logger);
    const lapsed = yield* readLapsed(db);
    if (lapsed.length === 0) return;
    const pass: Pass = {
      db,
      billing: yield* BillingServiceTag,
      boxHosts: yield* BoxHostServiceTag,
      devices: yield* DeviceServiceTag,
      logger,
      now,
    };
    for (const account of lapsed) yield* sweepAccount(pass, account);
  });
}

/**
 * Ends the live sessions of every account that may no longer use the service
 * (`accessSql`: its trial ended without a plan, its plan lapsed, or it links
 * more machines than its plan allows), once per ending (`access_ended_at`).
 * New sessions, renewals and relay tickets are refused from the instant it
 * ends; this revokes those already open, which the account's daemons evict at
 * once, within one pass of the end. An account entitled again is cleared, so
 * its next ending revokes anew. An operator account is never swept, and a
 * revocation that fails is tried again next pass.
 */
export const endLapsedAccessEffect = Effect.fnUntraced(function* (
  logger: Logger,
  sellsPlans: boolean,
) {
  const db = yield* DatabaseService;
  const sessions = yield* SessionServiceTag;
  const now = yield* Clock.currentTimeMillis;
  const access = accessSql(sql.ref<string>('users.id'), trialMoment(sellsPlans, now));
  yield* query('clear-access-ended', () =>
    db
      .updateTable('users')
      .set({ access_ended_at: null })
      .where('access_ended_at', 'is not', null)
      .where(access)
      .execute(),
  );
  const ended = yield* query('read-access-ended', () =>
    db
      .selectFrom('users')
      .select('id')
      .where('access_ended_at', 'is', null)
      .where('privileged_at', 'is', null)
      .where((eb) => eb.not(access))
      .execute(),
  );
  for (const { id } of ended) {
    if (id === null) continue;
    const revoked = yield* Effect.result(sessions.revokeAll(id));
    if (Result.isFailure(revoked)) {
      yield* logWithLoggerEffect(logger, 'warn', 'billing_access_revoke_failed', { userId: id });
      continue;
    }
    yield* query('mark-access-ended', () =>
      db.updateTable('users').set({ access_ended_at: now }).where('id', '=', id).execute(),
    );
  }
});

/** Boxes that fit again may be stopped again by the next shortfall. */
const clearStopped = (db: Kysely<DatabaseSchema>) =>
  query('clear-stopped', () =>
    db
      .updateTable('subscriptions')
      .set({ boxes_stopped_at: null })
      .where('boxes_stopped_at', 'is not', null)
      .where('ended_at', 'is', null)
      .where(boxesFitSql(sql.ref<string>('subscriptions.user_id')))
      .execute(),
  );

/** Snapshots saved for a data transfer, past their day, once the transfer no longer holds them. */
const expireFinals = (db: Kysely<DatabaseSchema>, now: number) =>
  query('expire-finals', () =>
    db.transaction().execute(async (trx) => {
      const expired = await trx
        .deleteFrom('box_snapshots')
        .where('final', '=', 1)
        .where('expires_at', '<=', now)
        .where((eb) => eb.not(heldSql(eb.ref('box_snapshots.user_id'), now)))
        .returning(['id', 'host_id', 'user_id'])
        .execute();
      for (const row of expired) {
        await queueSnapshotRemovals(trx, [{ id: row.id, hostId: row.host_id }], now, {
          userId: row.user_id,
          reason: 'lapse',
        });
      }
    }),
  );

/** The account holds a box not yet queued for removal, or a snapshot. */
const holdsDataSql = (userId: Expression<string>) =>
  sql<boolean>`(EXISTS (SELECT 1 FROM boxes AS kept_box
      WHERE kept_box.user_id = ${userId}
        AND NOT EXISTS (SELECT 1 FROM box_removals WHERE box_removals.box_id = kept_box.id))
    OR EXISTS (SELECT 1 FROM box_snapshots AS kept_snapshot
      WHERE kept_snapshot.user_id = ${userId}))`;

/**
 * Tells each account with boxes or snapshots, once, that its plan is set to
 * end and they go with it, and once per unpaid renewal that its boxes are
 * stopped and go if the plan ends. A deployment without email delivery has no
 * address to tell, so each is marked told as well. A send that fails is tried
 * again next pass.
 */
const notifyEnding = Effect.fnUntraced(function* (
  db: Kysely<DatabaseSchema>,
  mail: MailSender | null,
  logger: Logger,
) {
  const owed = yield* query('read-notices', () =>
    db
      .selectFrom('subscriptions')
      .innerJoin('users', 'users.id', 'subscriptions.user_id')
      .select([
        'subscriptions.user_id as userId',
        'users.username as username',
        'subscriptions.status as status',
        'subscriptions.cancel_at as cancelAt',
        'subscriptions.period_ends_at as periodEndsAt',
        'subscriptions.ending_notice_for as endingNoticeFor',
        'subscriptions.payment_notice_for as paymentNoticeFor',
      ])
      .where('users.privileged_at', 'is', null)
      .where('subscriptions.ended_at', 'is', null)
      .where(holdsDataSql(sql.ref<string>('users.id')))
      .where((eb) =>
        eb.or([
          eb.and([
            eb('subscriptions.cancel_at', 'is not', null),
            eb.or([
              eb('subscriptions.ending_notice_for', 'is', null),
              eb('subscriptions.ending_notice_for', '!=', eb.ref('subscriptions.cancel_at')),
            ]),
          ]),
          eb.and([
            eb('subscriptions.status', '=', 'past_due'),
            eb('subscriptions.period_ends_at', 'is not', null),
            eb.or([
              eb('subscriptions.payment_notice_for', 'is', null),
              eb('subscriptions.payment_notice_for', '!=', eb.ref('subscriptions.period_ends_at')),
            ]),
          ]),
        ]),
      )
      .execute(),
  );
  for (const account of owed) {
    const sent = (effect: Effect.Effect<void, InfrastructureError>, event: string) =>
      effect.pipe(
        Effect.as(true),
        Effect.catch(() =>
          logWithLoggerEffect(logger, 'warn', event, { userId: account.userId }).pipe(
            Effect.as(false),
          ),
        ),
      );
    const cancelAt = account.cancelAt;
    if (cancelAt !== null && account.endingNoticeFor !== cancelAt) {
      const told =
        mail === null ||
        (yield* sent(
          mail.sendPlanEndingNotice({
            to: account.username,
            endsAt: day(cancelAt),
            idempotencyKey: `${account.userId}:plan-ending:${cancelAt}`,
          }),
          'billing_plan_ending_notice_failed',
        ));
      if (told) {
        yield* query('mark-ending-told', () =>
          db
            .updateTable('subscriptions')
            .set({ ending_notice_for: cancelAt })
            .where('user_id', '=', account.userId)
            .execute(),
        );
      }
    }
    const period = account.periodEndsAt;
    if (account.status === 'past_due' && period !== null && account.paymentNoticeFor !== period) {
      const told =
        mail === null ||
        (yield* sent(
          mail.sendPaymentFailedNotice({
            to: account.username,
            idempotencyKey: `${account.userId}:payment-failed:${period}`,
          }),
          'billing_payment_failed_notice_failed',
        ));
      if (told) {
        yield* query('mark-payment-told', () =>
          db
            .updateTable('subscriptions')
            .set({ payment_notice_for: period })
            .where('user_id', '=', account.userId)
            .execute(),
        );
      }
    }
  }
});

/**
 * Emails each account where its refund stands, once per answer from Paddle: a
 * refund Paddle decides within one pass is told only as decided. One Paddle has
 * not answered for is not told yet. As for `notifyEnding`, a deployment without
 * email marks each told, and a send that fails is tried again next pass.
 */
export const notifyRefundsEffect = Effect.fnUntraced(function* (
  logger: Logger,
  mail: MailSender | null,
) {
  const db = yield* DatabaseService;
  const owed = yield* query('read-refund-notices', () =>
    db
      .selectFrom('billing_refunds')
      .innerJoin('users', 'users.id', 'billing_refunds.user_id')
      .select([
        'billing_refunds.user_id as userId',
        'users.username as username',
        'billing_refunds.adjustment_id as adjustmentId',
        'billing_refunds.amount as amount',
        'billing_refunds.currency as currency',
        'billing_refunds.status as status',
      ])
      .where('billing_refunds.status', 'is not', null)
      .where((eb) =>
        eb.or([
          eb('billing_refunds.told', 'is', null),
          eb('billing_refunds.told', '!=', eb.ref('billing_refunds.status')),
        ]),
      )
      .execute(),
  );
  for (const { userId, username, adjustmentId, amount, currency, status } of owed) {
    if (amount === null || currency === null || status === null) continue;
    if (mail !== null) {
      const sent = yield* Effect.result(
        mail.sendRefundNotice({
          to: username,
          status: refundStatus(status),
          amount: moneyText(amount, currency, 'en'),
          idempotencyKey: `${userId}:refund:${adjustmentId}:${status}`,
        }),
      );
      if (Result.isFailure(sent)) {
        yield* logWithLoggerEffect(logger, 'warn', 'billing_refund_notice_failed', { userId });
        continue;
      }
    }
    // Only the status just told: a decision stored meanwhile is told next pass.
    yield* query('mark-refund-told', () =>
      db
        .updateTable('billing_refunds')
        .set({ told: status })
        .where('user_id', '=', userId)
        .execute(),
    );
  }
});

/**
 * The accounts with something to do: an ended plan that still holds boxes or
 * snapshots, or boxes beyond a plan's pools not stopped.
 */
const readLapsed = (db: Kysely<DatabaseSchema>) =>
  query('read-lapsed', () =>
    db
      .selectFrom('subscriptions')
      .innerJoin('users', 'users.id', 'subscriptions.user_id')
      .select([
        'subscriptions.user_id as userId',
        'subscriptions.ended_at as endedAt',
        'subscriptions.boxes_stopped_at as boxesStoppedAt',
      ])
      .where('users.privileged_at', 'is', null)
      .where((eb) =>
        eb.or([
          eb.and([
            eb('subscriptions.ended_at', 'is not', null),
            holdsDataSql(sql.ref<string>('users.id')),
          ]),
          eb.and([
            eb('subscriptions.boxes_stopped_at', 'is', null),
            eb.not(boxesFitSql(sql.ref<string>('subscriptions.user_id'))),
          ]),
        ]),
      )
      .execute(),
  );

/** One account, one step further along. */
const sweepAccount = Effect.fnUntraced(function* (pass: Pass, account: Lapsed) {
  const boxes: readonly HeldBox[] = yield* query('read-boxes', () =>
    pass.db
      .selectFrom('boxes')
      .leftJoin('box_removals', 'box_removals.box_id', 'boxes.id')
      .select(['boxes.id', 'boxes.host_id as hostId'])
      .where('boxes.user_id', '=', account.userId)
      .where('box_removals.box_id', 'is', null)
      .execute(),
  );
  // Stopped, for a plan unpaid or ended and for pools that fell short alike.
  if (account.boxesStoppedAt === null && boxes.length > 0) {
    yield* stopBoxes(pass, account.userId, boxes);
    return;
  }
  if (account.endedAt === null) return;
  // A transfer still waiting on these boxes and snapshots: nothing to ask yet.
  const held = yield* query('read-held', () =>
    pass.db
      .selectNoFrom([sourcesHeldSql(account.userId, pass.now).as('held')])
      .executeTakeFirstOrThrow(),
  );
  if (held.held) return;
  // Paddle has the last word, asked just before anything is deleted: an
  // answer that says the plan still runs is stored, which clears `ended_at`.
  const confirmed = yield* pass.billing.confirmEnded(account.userId).pipe(
    Effect.catch((error) =>
      logWithLoggerEffect(pass.logger, 'warn', 'billing_plan_end_unconfirmed', {
        userId: account.userId,
        errorTag: error._tag,
      }).pipe(Effect.as(false)),
    ),
  );
  if (!confirmed) return;
  yield* deleteEnded(pass, account.userId, boxes);
});

/** Stops each box, and marks the account stopped once every stop was taken. */
const stopBoxes = Effect.fnUntraced(function* (
  pass: Pass,
  userId: string,
  boxes: readonly HeldBox[],
) {
  let stopped = 0;
  for (const box of boxes) {
    const result = yield* Effect.result(pass.boxHosts.stop(box.hostId, box.id));
    if (Result.isSuccess(result)) {
      stopped += 1;
      continue;
    }
    yield* logWithLoggerEffect(pass.logger, 'warn', 'billing_lapsed_box_stop_failed', {
      userId,
      box: box.id,
      errorTag: result.failure._tag,
    });
  }
  if (stopped !== boxes.length) return;
  yield* query('mark-stopped', () =>
    pass.db
      .updateTable('subscriptions')
      .set({ boxes_stopped_at: pass.now })
      .where('user_id', '=', userId)
      .execute(),
  );
  yield* logWithLoggerEffect(pass.logger, 'info', 'billing_lapsed_boxes_stopped', {
    userId,
    boxes: stopped,
  });
});

/**
 * Every box and snapshot of an account whose plan Paddle confirmed ended, owed
 * its deletion. The device rows go first, as an unlink takes them: each box's
 * daemon stops serving the account, and open lists drop the row.
 */
const deleteEnded = Effect.fnUntraced(function* (
  pass: Pass,
  userId: string,
  boxes: readonly HeldBox[],
) {
  for (const box of boxes) {
    const rows = yield* query('read-box-devices', () =>
      pass.db
        .selectFrom('daemons')
        .select('id')
        .where('user_id', '=', userId)
        .where('box_id', '=', box.id)
        .execute(),
    );
    for (const row of rows) {
      if (row.id !== null) yield* pass.devices.deleteDevice(userId, row.id);
    }
  }
  const snapshots = yield* query('queue-ended', () =>
    pass.db.transaction().execute(async (trx) => {
      const owner = { userId, reason: 'lapse' } as const;
      await queueBoxRemovals(
        trx,
        boxes.map((box) => box.id),
        pass.now,
        owner,
      );
      const removed = await trx
        .deleteFrom('box_snapshots')
        .where('user_id', '=', userId)
        .returning(['id', 'host_id'])
        .execute();
      await queueSnapshotRemovals(
        trx,
        removed.map((row) => ({ id: row.id, hostId: row.host_id })),
        pass.now,
        owner,
      );
      return removed.length;
    }),
  );
  yield* logWithLoggerEffect(pass.logger, 'info', 'billing_ended_data_deleted', {
    userId,
    boxes: boxes.length,
    snapshots,
  });
});

/**
 * One pass of billing maintenance: erased accounts' cancellations, refunds
 * Paddle has yet to decide and the emails about them, checkouts
 * past their hold, the box room waitlist (once the room they held is free),
 * lapsed plans, then the upkeep of the AI subscription connections a plan with pools
 * holds (renewal nudges, old connector jobs).
 */
export function maintainBillingEffect(
  logger: Logger,
): Effect.Effect<
  void,
  InfrastructureError,
  | BillingServiceTag
  | DatabaseService
  | BoxHostServiceTag
  | DeviceServiceTag
  | PushNotificationServiceTag
  | RoomWaitlistServiceTag
  | ServerConfigService
  | SessionServiceTag
> {
  return Effect.gen(function* () {
    const config = yield* ServerConfigService;
    const mail =
      config.emailDelivery === undefined
        ? null
        : createResendMailSender(config.emailDelivery, config.publicOrigin);
    const billing = yield* BillingServiceTag;
    yield* billing.drainCancellations();
    yield* billing.followRefunds();
    yield* notifyRefundsEffect(logger, mail);
    yield* billing.expireCheckouts();
    // A failed read of the room or the list stops no lapsed plan's sweep.
    yield* (yield* RoomWaitlistServiceTag).notify().pipe(
      Effect.catch((error) =>
        logWithLoggerEffect(logger, 'warn', 'room_waitlist_pass_failed', {
          operation: error.operation,
        }),
      ),
    );
    yield* sweepLapsedPlansEffect(logger, mail);
    yield* endLapsedAccessEffect(logger, config.billing !== undefined);
    yield* maintainConnectionsEffect(logger);
  });
}
