import { LAPSED_BOX_DAYS, LAPSED_SNAPSHOT_DAYS } from '@merkur/shared/api-schema';
import { Clock, Effect, Result } from 'effect';
import { sql } from 'kysely';

import { DatabaseService } from '../db/client';
import { type Logger, logWithLoggerEffect } from '../logger';
import { BillingServiceTag } from './billing-service';
import { BoxHostServiceTag } from './box-host-service';
import { queueBoxRemovals } from './box-removal';
import { queueSnapshotRemovals, readAccountSnapshots } from './box-snapshot-service';
import { maintainConnectionsEffect } from './connections-service';
import { DeviceServiceTag } from './device-service';
import { boxesFitSql } from './entitlement';
import { type InfrastructureError, infrastructureError } from './errors';
import type { PushNotificationServiceTag } from './push-notification-service';

/**
 * How often billing's own maintenance runs. It paces only how long a lapsed
 * box keeps running past its plan, and how soon an erased account's
 * subscription is cancelled; neither is measured in less than minutes.
 */
export const BILLING_MAINTENANCE_INTERVAL = '5 minutes';

const DAY_MS = 86_400_000;

/**
 * What happens to an account's boxes when its pools no longer hold them, and
 * to its boxes and snapshots once its plan has ended.
 *
 * Boxes that take more than the account's pools (a plan that ended, or pools
 * a change left short) are stopped, once (`boxes_stopped_at`), and a stopped
 * box is not started while that lasts; the mark clears once they fit again, so
 * the next shortfall stops them anew. A plan that ended (`ended_at`) also has
 * its boxes removed with their device rows after `LAPSED_BOX_DAYS`, and its
 * snapshots after `LAPSED_SNAPSHOT_DAYS`. Subscribing again first clears
 * `ended_at`, and nothing is removed. An operator account is never swept.
 *
 * Each step is idempotent and leaves its mark only once done, so a host or a
 * database that fails a pass is asked again on the next. Removal goes through
 * the same queue erasure uses (`box_removals`, `snapshot_removals`).
 */
export function sweepLapsedPlansEffect(
  logger: Logger,
): Effect.Effect<
  void,
  InfrastructureError,
  DatabaseService | BoxHostServiceTag | DeviceServiceTag
> {
  return Effect.gen(function* () {
    const db = yield* DatabaseService;
    const now = yield* Clock.currentTimeMillis;
    const query = <A>(operation: string, run: () => Promise<A>) =>
      Effect.tryPromise({ try: run, catch: infrastructureError('billing-lapse', operation) });

    const account = sql.ref<string>('subscriptions.user_id');
    // Boxes that fit again may be stopped again by the next shortfall.
    yield* query('clear-stopped', () =>
      db
        .updateTable('subscriptions')
        .set({ boxes_stopped_at: null })
        .where('boxes_stopped_at', 'is not', null)
        .where('ended_at', 'is', null)
        .where(boxesFitSql(account))
        .execute(),
    );
    const lapsed = yield* query('read-lapsed', () =>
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
              eb.or([
                eb.exists(
                  eb
                    .selectFrom('boxes')
                    .select('boxes.id')
                    .whereRef('boxes.user_id', '=', 'users.id'),
                ),
                eb.exists(
                  eb
                    .selectFrom('box_snapshots')
                    .select('box_snapshots.id')
                    .whereRef('box_snapshots.user_id', '=', 'users.id'),
                ),
              ]),
            ]),
            eb.and([
              eb('subscriptions.boxes_stopped_at', 'is', null),
              eb.not(boxesFitSql(account)),
            ]),
          ]),
        )
        .execute(),
    );
    if (lapsed.length === 0) return;

    const boxHosts = yield* BoxHostServiceTag;
    const devices = yield* DeviceServiceTag;

    for (const { userId, endedAt, boxesStoppedAt } of lapsed) {
      const boxes = yield* query('read-boxes', () =>
        db
          .selectFrom('boxes')
          .leftJoin('box_removals', 'box_removals.box_id', 'boxes.id')
          .select(['boxes.id', 'boxes.host_id as hostId'])
          .where('boxes.user_id', '=', userId)
          .where('box_removals.box_id', 'is', null)
          .execute(),
      );

      // Read again just before removing anything: a subscription bound since
      // the list was read has cleared it.
      const ended =
        endedAt === null
          ? null
          : ((yield* query('reread-ended', () =>
              db
                .selectFrom('subscriptions')
                .select('ended_at')
                .where('user_id', '=', userId)
                .executeTakeFirst(),
            ))?.ended_at ?? null);

      if (ended !== null && now >= ended + LAPSED_BOX_DAYS * DAY_MS) {
        for (const box of boxes) {
          // The device row goes first, as an unlink takes it: the box's daemon
          // stops serving the account, and open lists drop the row.
          const rows = yield* query('read-box-devices', () =>
            db
              .selectFrom('daemons')
              .select('id')
              .where('user_id', '=', userId)
              .where('box_id', '=', box.id)
              .execute(),
          );
          for (const row of rows) {
            if (row.id !== null) yield* devices.deleteDevice(userId, row.id);
          }
          yield* query('queue-box', () =>
            db.transaction().execute((trx) => queueBoxRemovals(trx, [box.id], now)),
          );
          yield* logWithLoggerEffect(logger, 'info', 'billing_lapsed_box_removed', {
            userId,
            box: box.id,
          });
        }
      } else if (boxesStoppedAt === null && boxes.length > 0) {
        let stopped = 0;
        for (const box of boxes) {
          const result = yield* Effect.result(boxHosts.stop(box.hostId, box.id));
          if (Result.isSuccess(result)) stopped += 1;
          else {
            yield* logWithLoggerEffect(logger, 'warn', 'billing_lapsed_box_stop_failed', {
              userId,
              box: box.id,
              errorTag: result.failure._tag,
            });
          }
        }
        if (stopped === boxes.length) {
          yield* query('mark-stopped', () =>
            db
              .updateTable('subscriptions')
              .set({ boxes_stopped_at: now })
              .where('user_id', '=', userId)
              .execute(),
          );
          yield* logWithLoggerEffect(logger, 'info', 'billing_lapsed_boxes_stopped', {
            userId,
            boxes: stopped,
          });
        }
      }

      if (ended !== null && now >= ended + LAPSED_SNAPSHOT_DAYS * DAY_MS) {
        const removed = yield* query('queue-snapshots', () =>
          db.transaction().execute(async (trx) => {
            const held = await readAccountSnapshots(trx, userId);
            await queueSnapshotRemovals(trx, held, now);
            await trx.deleteFrom('box_snapshots').where('user_id', '=', userId).execute();
            return held.length;
          }),
        );
        if (removed > 0) {
          yield* logWithLoggerEffect(logger, 'info', 'billing_lapsed_snapshots_removed', {
            userId,
            snapshots: removed,
          });
        }
      }
    }
  });
}

/**
 * One pass of billing maintenance: erased accounts' cancellations, lapsed
 * plans, then the upkeep of the AI subscription connections a plan with pools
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
> {
  return Effect.gen(function* () {
    yield* (yield* BillingServiceTag).drainCancellations();
    yield* sweepLapsedPlansEffect(logger);
    yield* maintainConnectionsEffect(logger);
  });
}
