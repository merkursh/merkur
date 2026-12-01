import { Clock, DateTime, Effect, Result } from 'effect';
import { type Kysely, sql } from 'kysely';

import { ServerConfigService } from '../config';
import { DatabaseService } from '../db/client';
import type { DatabaseSchema } from '../db/types';
import { type Logger, logWithLoggerEffect } from '../logger';
import { BillingServiceTag } from './billing-service';
import { type BoxHostService, BoxHostServiceTag } from './box-host-service';
import { queueBoxRemovals } from './box-removal';
import { keepSnapshot, queueSnapshotRemovals } from './box-snapshot-service';
import { maintainConnectionsEffect } from './connections-service';
import { heldSql, LAPSED_MS } from './data-hold';
import { type DeviceService, DeviceServiceTag } from './device-service';
import { boxesFitSql } from './entitlement';
import { type InfrastructureError, infrastructureError } from './errors';
import { createResendMailSender, type MailSender } from './mail-sender';
import type { PushNotificationServiceTag } from './push-notification-service';

/**
 * How often billing's own maintenance runs. It paces only how long a lapsed
 * box keeps running past its plan, and how soon an erased account's
 * subscription is cancelled; neither is measured in less than minutes.
 */
export const BILLING_MAINTENANCE_INTERVAL = '5 minutes';

/** A snapshot's name holds at most this many characters (`SnapshotName`). */
const SNAPSHOT_NAME_MAX = 63;

/** What one pass works with: the database, the hosts, the devices, the mail and the clock. */
interface Pass {
  readonly db: Kysely<DatabaseSchema>;
  readonly boxHosts: BoxHostService;
  readonly devices: DeviceService;
  readonly mail: MailSender | null;
  readonly logger: Logger;
  readonly now: number;
}

/** An account the pass has something to do for. */
interface Lapsed {
  readonly userId: string;
  readonly endedAt: number | null;
  readonly boxesStoppedAt: number | null;
  readonly noticeFor: number | null;
  readonly username: string;
}

/** One of an account's boxes not yet queued for removal. */
interface HeldBox {
  readonly id: string;
  readonly hostId: string;
  readonly name: string | null;
}

const query = <A>(operation: string, run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: infrastructureError('billing-lapse', operation) });

const day = (at: number): string => DateTime.formatIsoDateUtc(DateTime.makeUnsafe(at));

/**
 * What happens to an account's boxes when its pools no longer hold them, and
 * to its boxes and snapshots once its plan has ended.
 *
 * Boxes that take more than the account's pools (a plan that ended, or pools
 * a change left short) are stopped, once (`boxes_stopped_at`), and a stopped
 * box is not started while that lasts; the mark clears once they fit again, so
 * the next shortfall stops them anew.
 *
 * A plan that ended (`ended_at`) then moves, pass by pass, through:
 * 1. its boxes stopped (above);
 * 2. each box saved as a `final` snapshot, outside the allowance, kept until
 *    `ended_at` + `LAPSED_MS`;
 * 3. once every final snapshot is stored off the host: the boxes' device rows
 *    deleted and the boxes removed from their host (they lose nothing: their
 *    disks are stored), and every stored snapshot of the account archived, so
 *    nothing of it holds the host's disk; then one email that says so;
 * 4. at `ended_at` + `LAPSED_MS`, every snapshot deleted, unless the account's
 *    data is held (`data-hold.ts`), which keeps it until the hold ends.
 * Subscribing again clears `ended_at`, and nothing more is removed; a final
 * snapshot is still deleted at its `expires_at` once nothing holds it. An
 * operator account is never swept.
 *
 * Each step is read again from the rows on every pass and leaves its mark only
 * once done, so a host or a database that fails a pass is asked again on the
 * next.
 */
export function sweepLapsedPlansEffect(
  logger: Logger,
  /** How the owner is told the plan ended; null without email delivery, where nobody is. */
  mail: MailSender | null,
): Effect.Effect<
  void,
  InfrastructureError,
  DatabaseService | BoxHostServiceTag | DeviceServiceTag
> {
  return Effect.gen(function* () {
    const db = yield* DatabaseService;
    const now = yield* Clock.currentTimeMillis;
    yield* clearStopped(db);
    yield* expireFinals(db, now);
    const lapsed = yield* readLapsed(db);
    if (lapsed.length === 0) return;
    const pass: Pass = {
      db,
      boxHosts: yield* BoxHostServiceTag,
      devices: yield* DeviceServiceTag,
      mail,
      logger,
      now,
    };
    for (const account of lapsed) yield* sweepAccount(pass, account);
  });
}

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

/** Final snapshots past their day, of accounts nothing holds. */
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

/**
 * The accounts with something to do: an ended plan that still holds boxes or
 * snapshots or has not been told, or boxes beyond a plan's pools not stopped.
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
        'subscriptions.ended_notice_for as noticeFor',
        'users.username as username',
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
              eb('subscriptions.ended_notice_for', 'is', null),
              eb('subscriptions.ended_notice_for', '!=', eb.ref('subscriptions.ended_at')),
            ]),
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
      .leftJoin('daemons', 'daemons.box_id', 'boxes.id')
      .select(['boxes.id', 'boxes.host_id as hostId', 'daemons.name as name'])
      .where('boxes.user_id', '=', account.userId)
      .where('box_removals.box_id', 'is', null)
      .execute(),
  );
  // 1. Stopped, for a plan that ended and for pools that fell short alike.
  if (account.boxesStoppedAt === null && boxes.length > 0) {
    yield* stopBoxes(pass, account.userId, boxes);
    return;
  }
  if (account.endedAt === null) return;
  // Read again just before removing anything: a subscription bound since
  // the list was read has cleared it.
  const ended =
    (yield* query('reread-ended', () =>
      pass.db
        .selectFrom('subscriptions')
        .select('ended_at')
        .where('user_id', '=', account.userId)
        .executeTakeFirst(),
    ))?.ended_at ?? null;
  if (ended === null) return;
  if (!(yield* saveFinals(pass, account.userId, boxes, ended))) return;
  yield* removeBoxes(pass, account.userId, boxes);
  if (!(yield* archiveSnapshots(pass, account.userId))) return;
  if (account.noticeFor !== ended) yield* notifyEnded(pass, account, ended);
  if (pass.now >= ended + LAPSED_MS) yield* deleteKept(pass, account.userId);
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
 * 2. Each box's disk saved as a final snapshot, once per ending. True once
 * every box has one and every one is stored off its host.
 */
const saveFinals = Effect.fnUntraced(function* (
  pass: Pass,
  userId: string,
  boxes: readonly HeldBox[],
  ended: number,
) {
  const finals = yield* query('read-finals', () =>
    pass.db
      .selectFrom('box_snapshots')
      .select(['source_box_id', 'stored_at'])
      .where('user_id', '=', userId)
      .where('final', '=', 1)
      .where('created_at', '>=', ended)
      .where('box_size', 'is not', null)
      .execute(),
  );
  let allStored = true;
  for (const box of boxes) {
    const final = finals.find((row) => row.source_box_id === box.id);
    if (final !== undefined) {
      allStored &&= final.stored_at !== null;
      continue;
    }
    allStored = false;
    const saved = yield* Effect.result(
      keepSnapshot(pass.db, pass.boxHosts, {
        userId,
        hostId: box.hostId,
        boxId: box.id,
        name: `${(box.name ?? box.id).slice(0, SNAPSHOT_NAME_MAX - 18)}, plan ended ${day(ended)}`,
        allowedBytes: Number.MAX_SAFE_INTEGER,
        reservedBytes: 0,
        expiresAt: ended + LAPSED_MS,
      }),
    );
    if (Result.isFailure(saved)) {
      yield* logWithLoggerEffect(pass.logger, 'warn', 'billing_lapsed_final_failed', {
        userId,
        box: box.id,
        errorTag: saved.failure._tag,
      });
    }
  }
  return allStored;
});

/**
 * 3. The boxes leave their host, their disks kept as stored finals. The device
 * row goes first, as an unlink takes it: the box's daemon stops serving the
 * account, and open lists drop the row.
 */
const removeBoxes = Effect.fnUntraced(function* (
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
    yield* query('queue-box', () =>
      pass.db
        .transaction()
        .execute((trx) =>
          queueBoxRemovals(trx, [box.id], pass.now, { userId, reason: 'archived' }),
        ),
    );
    yield* logWithLoggerEffect(pass.logger, 'info', 'billing_lapsed_box_removed', {
      userId,
      box: box.id,
    });
  }
});

/**
 * Every stored snapshot of the account leaves its host. True once none is left
 * there; one not yet copied off stays until it is.
 */
const archiveSnapshots = Effect.fnUntraced(function* (pass: Pass, userId: string) {
  const onHost = yield* query('read-on-host', () =>
    pass.db
      .selectFrom('box_snapshots')
      .select(['id', 'host_id', 'stored_at'])
      .where('user_id', '=', userId)
      .where('archived_at', 'is', null)
      .where('box_size', 'is not', null)
      .execute(),
  );
  let archived = true;
  for (const snapshot of onHost) {
    if (snapshot.stored_at === null) {
      archived = false;
      continue;
    }
    const result = yield* Effect.result(
      pass.boxHosts.archiveSnapshot(snapshot.host_id, snapshot.id),
    );
    if (Result.isFailure(result)) {
      archived = false;
      yield* logWithLoggerEffect(pass.logger, 'warn', 'billing_lapsed_archive_failed', {
        userId,
        snapshotId: snapshot.id,
        errorTag: result.failure._tag,
      });
      continue;
    }
    yield* query('mark-archived', () =>
      pass.db
        .updateTable('box_snapshots')
        .set({ archived_at: pass.now })
        .where('id', '=', snapshot.id)
        .execute(),
    );
  }
  return archived;
});

/**
 * Told once per ending, after the boxes are gone from the host. A deployment
 * without email delivery has no address to tell, so that ending is marked
 * told as well.
 */
const notifyEnded = Effect.fnUntraced(function* (pass: Pass, account: Lapsed, ended: number) {
  const sent =
    pass.mail === null
      ? true
      : yield* pass.mail
          .sendPlanEndedNotice({
            to: account.username,
            keptUntil: day(ended + LAPSED_MS),
            idempotencyKey: `${account.userId}:plan-ended:${ended}`,
          })
          .pipe(
            Effect.as(true),
            Effect.catch(() =>
              logWithLoggerEffect(pass.logger, 'warn', 'billing_plan_ended_notice_failed', {
                userId: account.userId,
              }).pipe(Effect.as(false)),
            ),
          );
  if (!sent) return;
  yield* query('mark-notified', () =>
    pass.db
      .updateTable('subscriptions')
      .set({ ended_notice_for: ended })
      .where('user_id', '=', account.userId)
      .execute(),
  );
});

/** 4. Deleted once kept long enough, unless the account's data is held. */
const deleteKept = Effect.fnUntraced(function* (pass: Pass, userId: string) {
  const removed = yield* query('queue-snapshots', () =>
    pass.db.transaction().execute(async (trx) => {
      const expired = await trx
        .deleteFrom('box_snapshots')
        .where('user_id', '=', userId)
        .where(({ not }) => not(heldSql(userId, pass.now)))
        .returning(['id', 'host_id'])
        .execute();
      await queueSnapshotRemovals(
        trx,
        expired.map((row) => ({ id: row.id, hostId: row.host_id })),
        pass.now,
        { userId, reason: 'lapse' },
      );
      return expired.length;
    }),
  );
  if (removed === 0) return;
  yield* logWithLoggerEffect(pass.logger, 'info', 'billing_lapsed_snapshots_removed', {
    userId,
    snapshots: removed,
  });
});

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
  | ServerConfigService
> {
  return Effect.gen(function* () {
    const config = yield* ServerConfigService;
    const mail =
      config.emailDelivery === undefined
        ? null
        : createResendMailSender(config.emailDelivery, config.publicOrigin);
    yield* (yield* BillingServiceTag).drainCancellations();
    yield* sweepLapsedPlansEffect(logger, mail);
    yield* maintainConnectionsEffect(logger);
  });
}
