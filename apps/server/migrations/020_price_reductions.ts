import type { Kysely } from 'kysely';

import type { DatabaseSchema } from '../src/db/types';

/**
 * `price_reductions` is each price reduction (§ 327n BGB) refunded through
 * Paddle: the one refund that never ends a plan, whatever share of a payment
 * it returns (`price-reduction.ts`). A row is written before Paddle is asked,
 * with `adjustment_id` null, and holds the adjustment's id once Paddle has
 * answered. It goes with the account.
 */
export async function up(db: Kysely<DatabaseSchema>): Promise<void> {
  await db.schema
    .createTable('price_reductions')
    .addColumn('id', 'text', (column) => column.primaryKey().notNull())
    .addColumn('user_id', 'text', (column) =>
      column.notNull().references('users.id').onDelete('cascade'),
    )
    .addColumn('transaction_id', 'text', (column) => column.notNull())
    .addColumn('adjustment_id', 'text', (column) => column.unique())
    .addColumn('requested_at', 'integer', (column) => column.notNull())
    .execute();
  await db.schema
    .createIndex('price_reductions_transaction')
    .on('price_reductions')
    .column('transaction_id')
    .execute();
}

export async function down(db: Kysely<DatabaseSchema>): Promise<void> {
  await db.schema.dropTable('price_reductions').execute();
}
