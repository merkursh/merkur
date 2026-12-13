import { Clock, DateTime, Effect } from 'effect';
import { type Expression, type Kysely, type RawBuilder, sql } from 'kysely';

import { ServerConfigService } from '../config';
import { DatabaseService } from '../db/client';
import { tryDatabaseTransactionPromise, withDatabaseTransaction } from '../db/transaction';
import type { DatabaseSchema } from '../db/types';
import { type Logger, logWithLoggerEffect } from '../logger';
import { queueSubscriptionCancellation } from './billing-service';
import { queueBoxRemovals } from './box-removal';
import { queueSnapshotRemovals, readAccountSnapshots } from './box-snapshot-service';
import { heldSql, queueExportRemovals } from './data-hold';
import { readAccountBoxes } from './device-service';
import { infrastructureError } from './errors';
import { createResendMailSender, type MailSender } from './mail-sender';
import { queueRybbitErasure } from './rybbit-reporter';

export const DATA_RETENTION_INTERVAL = '1 day';
const NOTICE_PERIOD_MS = 30 * 24 * 60 * 60 * 1_000;

/** UTC calendar months, rather than treating every year as 365 days. */
/** `months` calendar months before `now`: a leap day counts, so a year is not 365 days. */
export function monthsAgo(now: number, months: number): number {
  return DateTime.toEpochMillis(DateTime.subtract(DateTime.makeUnsafe(now), { months }));
}

/**
 * True while the account's plan runs (`subscriptions.ended_at` unset, as for
 * `active` and `past_due`). A customer is never inactive: the account is not
 * sent an inactivity notice or deleted for inactivity until its plan has ended.
 */
function planRunsSql(userId: Expression<string | null>): RawBuilder<boolean> {
  return sql<boolean>`EXISTS (
    SELECT 1 FROM subscriptions AS running
    WHERE running.user_id = ${userId}
      AND running.ended_at IS NULL
  )`;
}

export const enforceDataRetentionEffect = Effect.fn('DataRetention.sweep')(function* (
  logger: Logger,
) {
  const db = yield* DatabaseService;
  const config = yield* ServerConfigService;
  const mail =
    config.emailDelivery === undefined
      ? null
      : createResendMailSender(config.emailDelivery, config.publicOrigin);
  yield* enforceDataRetention(db, mail, logger);
});

export const enforceDataRetention = Effect.fn('DataRetention.enforce')(function* (
  db: Kysely<DatabaseSchema>,
  mail: MailSender | null,
  logger: Logger,
) {
  const now = yield* Clock.currentTimeMillis;
  const inactiveBefore = monthsAgo(now, 12);
  const suspendedBefore = monthsAgo(now, 24);
  // A refund record holds the one-time refund for 24 months, then goes.
  const refunds = yield* Effect.tryPromise({
    try: () =>
      db
        .deleteFrom('billing_refunds')
        .where('refunded_at', '<=', monthsAgo(now, 24))
        .executeTakeFirst(),
    catch: infrastructureError('data-retention', 'expire-refunds'),
  });
  // A mailbox's trial digest bars a second trial for 24 months, then goes.
  const trials = yield* Effect.tryPromise({
    try: () =>
      db
        .deleteFrom('trial_mailboxes')
        .where('claimed_at', '<=', monthsAgo(now, 24))
        .executeTakeFirst(),
    catch: infrastructureError('data-retention', 'expire-trials'),
  });
  // Never infer a mailbox from a username. Only email sign-in verifies addresses.
  if (mail !== null) {
    const pending = yield* Effect.tryPromise({
      try: () =>
        db
          .selectFrom('users')
          .select(['id', 'username', 'last_sign_in_at'])
          .where('last_sign_in_at', '<=', inactiveBefore)
          .where('suspended_at', 'is', null)
          .where('deletion_scheduled_at', 'is', null)
          .where('inactivity_notice_sent_at', 'is', null)
          .where((eb) => eb.not(planRunsSql(eb.ref('users.id'))))
          .execute(),
      catch: infrastructureError('data-retention', 'list-inactive-notices'),
    });
    for (const user of pending) {
      if (user.id === null) continue;
      const sent = yield* mail
        .sendInactivityNotice({
          to: user.username,
          idempotencyKey: `${user.id}:inactive:${user.last_sign_in_at}`,
        })
        .pipe(
          Effect.as(true),
          Effect.catch(() =>
            logWithLoggerEffect(logger, 'warn', 'inactivity_notice_failed', {
              userId: user.id,
            }).pipe(Effect.as(false)),
          ),
        );
      if (!sent) continue;
      // The clock starts after the provider accepts the notice. A sign-in that
      // raced delivery prevents the stale notice from scheduling any deletion.
      const sentAt = yield* Clock.currentTimeMillis;
      yield* Effect.tryPromise({
        try: () =>
          db
            .updateTable('users')
            .set({ inactivity_notice_sent_at: sentAt })
            .where('id', '=', user.id)
            .where('last_sign_in_at', '=', user.last_sign_in_at)
            .where('suspended_at', 'is', null)
            .where('deletion_scheduled_at', 'is', null)
            .where('inactivity_notice_sent_at', 'is', null)
            .execute(),
        catch: infrastructureError('data-retention', 'record-inactivity-notice'),
      });
    }
  }

  // Re-evaluate eligibility inside the same transaction that queues boxes and
  // deletes the account. A concurrent sign-in cannot leave an active account
  // whose box was already removed by an earlier candidate scan.
  const expired = yield* withDatabaseTransaction(db, (trx) =>
    tryDatabaseTransactionPromise({
      try: async () => {
        const due = await trx
          .selectFrom('users')
          .select('id')
          .where((eb) =>
            eb.or([
              eb('suspended_at', '<=', suspendedBefore),
              ...(mail === null
                ? []
                : [
                    eb.and([
                      eb('suspended_at', 'is', null),
                      eb('last_sign_in_at', '<=', inactiveBefore),
                      eb('inactivity_notice_sent_at', '<=', now - NOTICE_PERIOD_MS),
                      eb.not(planRunsSql(eb.ref('users.id'))),
                    ]),
                  ]),
            ]),
          )
          // An account taking its data elsewhere keeps it until its retrieval period ends.
          .where((eb) => eb.not(heldSql(eb.ref('users.id'), now)))
          .execute();
        let accounts = 0;
        let boxes = 0;
        for (const user of due) {
          if (user.id === null) continue;
          const owned = await readAccountBoxes(trx, user.id);
          // The account goes with this transaction, so nothing is held for it.
          const owner = { userId: null, reason: 'erasure' } as const;
          await queueBoxRemovals(trx, owned.owned, now, owner);
          await queueSnapshotRemovals(trx, await readAccountSnapshots(trx, user.id), now, owner);
          await queueExportRemovals(trx, user.id, now);
          await queueSubscriptionCancellation(trx, user.id, now);
          await queueRybbitErasure(trx, user.id, now);
          await trx.deleteFrom('users').where('id', '=', user.id).execute();
          accounts += 1;
          boxes += owned.owned.length;
        }
        return { accounts, boxes };
      },
      catch: infrastructureError('data-retention', 'expire-accounts'),
    }),
  );
  yield* logWithLoggerEffect(logger, 'info', 'data_retention_enforced', {
    refunds: Number(refunds.numDeletedRows),
    trials: Number(trials.numDeletedRows),
    ...expired,
  });
});
