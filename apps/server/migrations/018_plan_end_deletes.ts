import { type Kysely, sql } from 'kysely';

import type { DatabaseSchema } from '../src/db/types';

/**
 * A plan's boxes and snapshots are deleted when Paddle confirms it ended,
 * rather than kept off the host for a while.
 *
 * `box_snapshots.archived_at` goes: no snapshot leaves its host to wait in the
 * store any more. One that did is deleted with the rest of its account's when
 * its plan's end is confirmed.
 *
 * `subscriptions.ended_notice_for` goes with the email that told an ended plan
 * its boxes were kept. The owner is told before the end instead:
 * `ending_notice_for` is the `cancel_at` an account was last told its boxes
 * are deleted on, and `payment_notice_for` the `period_ends_at` of the renewal
 * it was last told went unpaid, so each is written once.
 *
 * `data_exports.name` keeps the name of the snapshot an export was made from:
 * the snapshot can be deleted while its export is still downloadable.
 */
export async function up(db: Kysely<DatabaseSchema>): Promise<void> {
  await db.schema.alterTable('box_snapshots').dropColumn('archived_at').execute();
  await db.schema.alterTable('subscriptions').dropColumn('ended_notice_for').execute();
  await db.schema.alterTable('subscriptions').addColumn('ending_notice_for', 'integer').execute();
  await db.schema.alterTable('subscriptions').addColumn('payment_notice_for', 'integer').execute();
  await db.schema
    .alterTable('data_exports')
    .addColumn('name', 'text', (column) => column.notNull().defaultTo(''))
    .execute();
  await sql`UPDATE data_exports SET name = coalesce(
    (SELECT box_snapshots.name FROM box_snapshots WHERE box_snapshots.id = data_exports.snapshot_id),
    data_exports.snapshot_id)`.execute(db);
}
