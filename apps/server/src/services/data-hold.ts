import { LAPSED_DAYS, RETRIEVAL_DAYS } from '@merkur/shared/api-schema';
import { type Expression, type Kysely, type RawBuilder, sql, type Transaction } from 'kysely';

import type { DatabaseSchema } from '../db/types';

/**
 * Whether an account's data is held: the one rule every deletion path reads.
 *
 * An account that asked to take its data elsewhere (the EU Data Act's
 * switching, `data-request-service.ts`) is held from its request until its
 * retrieval period ends, which follows its transitional period however that
 * ended: at its deadline, or when the owner said they had everything. While it
 * is held, nothing deletes what it can still take: not a lapsed plan, not a
 * password reset, not the retention sweep. Removals already queued wait in
 * their queue (`box_removals`, `snapshot_removals`), checked again on every
 * pass just before the host is asked. Only the owner's own deletion of the
 * account, signed during the transfer (`erasure_confirmed_at`), erases it
 * sooner: the purge itself reads that.
 */

const DAY_MS = 86_400_000;

/**
 * How long a plan's boxes stay restorable once it ends, as copies in the
 * store: long enough to notice the email that says so and subscribe again.
 * Once nothing sits on the host the window costs only object storage, so cost
 * does not set it.
 */
export const LAPSED_MS = LAPSED_DAYS * DAY_MS;

/** The Data Act's maximum transitional period (Art. 25(2)(a)). */
export const TRANSITION_MS = 30 * DAY_MS;

/** The Data Act's minimum retrieval period, which follows the transition (Art. 25(2)(g)). */
export const RETRIEVAL_MS = RETRIEVAL_DAYS * DAY_MS;

/** The longest alternative transition an operator may set when 30 days are technically infeasible (Art. 25(4)). */
export const INFEASIBLE_TRANSITION_MS = 7 * 30 * DAY_MS;

/**
 * Why a box or snapshot is owed its removal. `owner`, `archived`, `erasure`
 * and `hold_ended` go ahead while a hold lasts: the owner asked for them, the
 * box's disk is already kept as a stored final snapshot, the account is gone,
 * or the hold is what ended. The others wait.
 */
export type RemovalReason =
  | 'owner'
  | 'archived'
  | 'lapse'
  | 'reset'
  | 'retention'
  | 'erasure'
  | 'hold_ended';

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
 * True while the account `userId` names holds its data at `now`. False for an
 * account that no longer exists.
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
