import { Clock, Data, Effect } from 'effect';
import type { Transaction } from 'kysely';

import { DatabaseService } from '../db/client';
import type { DatabaseSchema } from '../db/types';
import { type Logger, logWithLoggerEffect } from '../logger';
import { BoxHostServiceTag } from './box-host-service';
import { HELD_REASONS, type RemovalOwner, sourcesHeldSql } from './data-hold';
import { deleteBoxRow } from './entitlement';
import { type InfrastructureError, infrastructureError } from './errors';

/**
 * How often the queue is drained.
 *
 * A queued box is already unreachable: its device row is gone and its sessions
 * are revoked. This only paces how long the container outlives that, and how
 * soon a host that refused is asked again. The queue is empty except after a
 * account erasure, password reset or retention expiry, so a pass is one read of an empty table.
 */
export const BOX_REMOVAL_INTERVAL = '1 minute';

/**
 * Records, inside the transaction that drops the rows naming them, that these
 * boxes of one owner are to be destroyed, and why. A box already queued stays
 * queued once, under its first reason.
 */
export async function queueBoxRemovals(
  db: Transaction<DatabaseSchema>,
  boxIds: readonly string[],
  now: number,
  owner: RemovalOwner,
): Promise<void> {
  if (boxIds.length === 0) return;
  await db
    .insertInto('box_removals')
    .values(
      boxIds.map((boxId) => ({
        box_id: boxId,
        requested_at: now,
        user_id: owner.userId,
        reason: owner.reason,
      })),
    )
    .onConflict((conflict) => conflict.column('box_id').doNothing())
    .execute();
}

/** A box of this name is still owed its destruction. */
export class BoxRemovalPendingError extends Data.TaggedError('BoxRemovalPendingError')<{
  readonly boxId: string;
}> {}

/** A box of this name exists, or a device row in any account still names one. */
export class BoxNameHeldError extends Data.TaggedError('BoxNameHeldError')<{
  readonly boxId: string;
}> {}

/**
 * Refuses a name a new box must not take. One whose previous box is still
 * queued: creating a box under it would hand the queued removal a container it
 * was never meant for. And one any device row still names, in any account: a
 * row left behind when its box went (an unlink the host finished and the server
 * did not) would otherwise share its name with the next account's box, and a
 * box ID two rows share cannot be started or unlinked by either account.
 */
export function requireBoxNameFree(
  boxId: string,
): Effect.Effect<
  void,
  InfrastructureError | BoxRemovalPendingError | BoxNameHeldError,
  DatabaseService
> {
  return Effect.gen(function* () {
    const db = yield* DatabaseService;
    const [pending, held, placed] = yield* Effect.tryPromise({
      try: () =>
        Promise.all([
          db
            .selectFrom('box_removals')
            .select('box_id')
            .where('box_id', '=', boxId)
            .executeTakeFirst(),
          db.selectFrom('daemons').select('id').where('box_id', '=', boxId).executeTakeFirst(),
          db.selectFrom('boxes').select('id').where('id', '=', boxId).executeTakeFirst(),
        ]),
      catch: infrastructureError('box-removal', 'read-pending'),
    });
    if (pending !== undefined) return yield* new BoxRemovalPendingError({ boxId });
    if (held !== undefined || placed !== undefined) return yield* new BoxNameHeldError({ boxId });
  });
}

/**
 * Destroys every queued box, oldest first, except those a hold keeps
 * (`data-hold.ts`): their owner's data is held, and the reason is one a hold
 * makes wait. That is read on every pass, just before the host is asked.
 *
 * Runs on the maintenance loop rather than in the reset's request, so a reset
 * never waits on the box host and a host that was down is asked again. A row
 * leaves the queue only when the host confirms the box is gone, which `remove`
 * also reports for a box it no longer has.
 */
export function drainBoxRemovalsEffect(
  logger: Logger,
): Effect.Effect<void, InfrastructureError, DatabaseService | BoxHostServiceTag> {
  return Effect.gen(function* () {
    const db = yield* DatabaseService;
    const now = yield* Clock.currentTimeMillis;
    const pending = yield* Effect.tryPromise({
      try: () =>
        db
          .selectFrom('box_removals')
          .leftJoin('boxes', 'boxes.id', 'box_removals.box_id')
          .select(['box_removals.box_id as box', 'boxes.host_id as hostId'])
          .where((eb) =>
            eb.or([
              eb('box_removals.reason', 'not in', HELD_REASONS),
              eb.not(sourcesHeldSql(eb.ref('box_removals.user_id'), now)),
            ]),
          )
          .orderBy('box_removals.requested_at', 'asc')
          .execute(),
      catch: infrastructureError('box-removal', 'list-pending'),
    });
    if (pending.length === 0) return;

    const boxHosts = yield* BoxHostServiceTag;
    for (const { box, hostId } of pending) {
      // A box no host was recorded for is on no host: nothing is owed.
      const removed =
        hostId === null
          ? true
          : yield* boxHosts.remove(hostId, box).pipe(
              Effect.as(true),
              Effect.catch((error) =>
                logWithLoggerEffect(logger, 'warn', 'box_removal_failed', {
                  box,
                  hostId,
                  errorTag: error._tag,
                }).pipe(Effect.as(false)),
              ),
            );
      if (!removed) continue;
      yield* Effect.tryPromise({
        try: () =>
          db.transaction().execute(async (trx) => {
            await deleteBoxRow(trx, box, now);
            await trx.deleteFrom('box_removals').where('box_id', '=', box).execute();
          }),
        catch: infrastructureError('box-removal', 'complete'),
      });
      yield* logWithLoggerEffect(logger, 'info', 'box_removed', { box, hostId });
    }
  });
}
