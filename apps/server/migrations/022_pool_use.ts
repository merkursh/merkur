import { type Kysely, sql } from 'kysely';

import type { DatabaseSchema } from '../src/db/types';

/**
 * `pool_use` is how much of the pool an Ultra first payment bought the
 * account's boxes held during the refund window, in half-pool milliseconds: a
 * Small box held for an hour adds 3,600,000, a Standard or a Large 7,200,000,
 * since the first payment bought one pool. `pool_use_at` is when it was last
 * brought up to date: every insert or delete of a box adds what the account's
 * boxes held since then, in the same transaction (`settlePoolUse`). A refund of
 * the first payment keeps `pool_use` over the pool the payment bought for its
 * first period, so it keeps exactly what the boxes used.
 *
 * Rows already here count from their first box (`boxes_since`), which this
 * replaces, together with the trigger that stamped it.
 */
export async function up(db: Kysely<DatabaseSchema>): Promise<void> {
  await sql`DROP TRIGGER subscriptions_boxes_since`.execute(db);
  await db.schema
    .alterTable('subscriptions')
    .addColumn('pool_use', 'integer', (column) => column.notNull().defaultTo(0))
    .execute();
  await db.schema
    .alterTable('subscriptions')
    .addColumn('pool_use_at', 'integer', (column) => column.notNull().defaultTo(0))
    .execute();
  await sql`UPDATE subscriptions SET pool_use_at = coalesce(boxes_since, 0)`.execute(db);
  await db.schema.alterTable('subscriptions').dropColumn('boxes_since').execute();
}

export async function down(db: Kysely<DatabaseSchema>): Promise<void> {
  await db.schema.alterTable('subscriptions').addColumn('boxes_since', 'integer').execute();
  await db.schema.alterTable('subscriptions').dropColumn('pool_use_at').execute();
  await db.schema.alterTable('subscriptions').dropColumn('pool_use').execute();
  await sql`CREATE TRIGGER subscriptions_boxes_since AFTER INSERT ON boxes
    BEGIN
      UPDATE subscriptions SET boxes_since = coalesce(boxes_since, NEW.created_at)
        WHERE user_id = NEW.user_id;
    END`.execute(db);
}
