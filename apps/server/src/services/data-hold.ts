import { RETRIEVAL_DAYS, TRANSITION_DAYS } from '@merkur/shared/api-schema';
import { type Expression, type Kysely, type RawBuilder, sql, type Transaction } from 'kysely';

import type { DatabaseSchema } from '../db/types';

/**
 * What a transfer of an account's data elsewhere holds (the EU Data Act's
 * switching, `data-request-service.ts`), as the rules every deletion path reads.
 *
 * Two things are held, for different spans:
 * - the account itself and its prepared exports, from the request until its
 *   retrieval period ends (`heldSql`): nothing erases the account for being
 *   inactive or reset, and the exports stay downloadable. That period starts
 *   only once the transition has ended and every export is ready, so the hold
 *   lasts however long preparing takes;
 * - its boxes and snapshots, the sources the exports are made from, only until
 *   every export is ready (`sourcesHeldSql`). Then the exports are the copy the
 *   transfer owes, and a plan that ended deletes the rest as it would without
 *   one (`billing-lapse.ts`).
 * Removals a hold makes wait stay in their queue (`box_removals`,
 * `snapshot_removals`), checked again on every pass just before the host is
 * asked. Only the owner's own deletion of the account, signed during the
 * transfer (`erasure_confirmed_at`), erases it sooner: the purge itself reads
 * that.
 */

const DAY_MS = 86_400_000;

/** The Data Act's maximum transitional period (Art. 25(2)(a)). */
export const TRANSITION_MS = TRANSITION_DAYS * DAY_MS;

/** The Data Act's minimum retrieval period, which follows the transition (Art. 25(2)(g)). */
export const RETRIEVAL_MS = RETRIEVAL_DAYS * DAY_MS;

/** The longest alternative transition an operator may set when 30 days are technically infeasible (Art. 25(4)). */
export const INFEASIBLE_TRANSITION_MS = 7 * 30 * DAY_MS;

/**
 * Why a box or snapshot is owed its removal. `owner`, `erasure` and
 * `hold_ended` go ahead while a hold lasts: the owner asked for them, the
 * account is gone, or the hold is what ended. The others wait.
 */
export type RemovalReason = 'owner' | 'lapse' | 'reset' | 'retention' | 'erasure' | 'hold_ended';

/** The reasons a hold makes wait. */
export const HELD_REASONS: readonly RemovalReason[] = ['lapse', 'reset', 'retention'];

/** Whose removal it is and why; `userId` is null once the account is gone. */
export interface RemovalOwner {
  readonly userId: string | null;
  readonly reason: RemovalReason;
}

/**
 * Owes every export prepared for `userId` its deletion on its host, and
 * forgets the exports, inside the caller's transaction: once the hold ends,
 * or before the account's rows cascade away.
 */
export async function queueExportRemovals(
  db: Transaction<DatabaseSchema> | Kysely<DatabaseSchema>,
  userId: string,
  now: number,
): Promise<void> {
  const exports = await db
    .deleteFrom('data_exports')
    .where('user_id', '=', userId)
    .returning(['id', 'host_id'])
    .execute();
  if (exports.length === 0) return;
  await db
    .insertInto('export_removals')
    .values(exports.map((row) => ({ export_id: row.id, host_id: row.host_id, requested_at: now })))
    .onConflict((conflict) => conflict.column('export_id').doNothing())
    .execute();
}

/**
 * True while the account `userId` names has a transfer open at `now`: from
 * its request until its retrieval period ends. False for an account that no
 * longer exists.
 */
export function heldSql(
  userId: Expression<string | null> | string,
  now: number,
): RawBuilder<boolean> {
  return sql<boolean>`EXISTS (
    SELECT 1 FROM users AS held
    WHERE held.id = ${userId}
      AND held.data_requested_at IS NOT NULL
      AND (held.retrieval_ends_at IS NULL OR held.retrieval_ends_at > ${now})
  )`;
}

/**
 * True while the account's open transfer still needs its boxes and snapshots:
 * a box not yet saved for it since the request, or a snapshot (one being
 * saved included) without a ready export. A box an ended plan already gave up
 * (queued for removal as `lapse`) was saved before it was: it counts no more.
 * Bounded by the transfer's own span: once its retrieval period, which starts
 * only when everything is ready, ends, nothing is held.
 */
export function sourcesHeldSql(
  userId: Expression<string | null> | string,
  now: number,
): RawBuilder<boolean> {
  return sql<boolean>`EXISTS (
    SELECT 1 FROM users AS held
    WHERE held.id = ${userId}
      AND held.data_requested_at IS NOT NULL
      AND (held.retrieval_ends_at IS NULL OR held.retrieval_ends_at > ${now})
      AND (
        EXISTS (
          SELECT 1 FROM boxes AS held_box
          WHERE held_box.user_id = held.id
            AND NOT EXISTS (
              SELECT 1 FROM box_removals AS given_up
              WHERE given_up.box_id = held_box.id AND given_up.reason = 'lapse'
            )
            AND NOT EXISTS (
              SELECT 1 FROM box_snapshots AS saved
              WHERE saved.source_box_id = held_box.id
                AND saved.final = 1
                AND saved.box_size IS NOT NULL
                AND saved.created_at >= held.data_requested_at
            )
        )
        OR EXISTS (
          SELECT 1 FROM box_snapshots AS source
          WHERE source.user_id = held.id
            AND NOT EXISTS (
              SELECT 1 FROM data_exports AS prepared
              WHERE prepared.snapshot_id = source.id AND prepared.ready_at IS NOT NULL
            )
        )
      )
  )`;
}
