import { type Kysely, sql } from 'kysely';

import type { DatabaseSchema } from '../src/db/types';

/**
 * Mini boxes, a quarter of a pool, room counted in quarter pools, and the
 * currency a subscription is billed in.
 *
 * `boxes.size` takes `mini`; SQLite keeps a column's CHECK in the table's
 * definition, so the table is rebuilt with it. Nothing references `boxes`,
 * and no trigger sits on it. `pool_use` was half-pool milliseconds and is now
 * quarter-pool milliseconds, so what is recorded doubles.
 *
 * `subscriptions.currency` is the ISO 4217 code of the currency Paddle bills
 * the subscription in: euros in Europe (each price's EUR override), else US
 * dollars or Paddle's conversion into the local currency. Every subscription
 * before it was billed in US dollars.
 */
export async function up(db: Kysely<DatabaseSchema>): Promise<void> {
  await rebuildBoxes(db, sql`('mini', 'small', 'standard', 'large')`);
  await sql`UPDATE subscriptions SET pool_use = pool_use * 2`.execute(db);
  await db.schema
    .alterTable('subscriptions')
    .addColumn('currency', 'text', (column) =>
      column.notNull().defaultTo('USD').check(sql`currency GLOB '[A-Z][A-Z][A-Z]'`),
    )
    .execute();
}

export async function down(db: Kysely<DatabaseSchema>): Promise<void> {
  await db.schema.alterTable('subscriptions').dropColumn('currency').execute();
  await sql`UPDATE subscriptions SET pool_use = pool_use / 2`.execute(db);
  await rebuildBoxes(db, sql`('small', 'standard', 'large')`);
}

async function rebuildBoxes(
  db: Kysely<DatabaseSchema>,
  sizes: ReturnType<typeof sql>,
): Promise<void> {
  await db.schema
    .createTable('boxes_rebuilt')
    .addColumn('id', 'text', (column) => column.primaryKey().notNull())
    .addColumn('host_id', 'text', (column) => column.notNull().references('box_hosts.id'))
    .addColumn('user_id', 'text', (column) => column.references('users.id').onDelete('set null'))
    .addColumn('size', 'text', (column) => column.notNull().check(sql`size in ${sizes}`))
    .addColumn('created_at', 'integer', (column) => column.notNull())
    .execute();
  await sql`INSERT INTO boxes_rebuilt (id, host_id, user_id, size, created_at)
    SELECT id, host_id, user_id, size, created_at FROM boxes`.execute(db);
  await db.schema.dropTable('boxes').execute();
  await sql`ALTER TABLE boxes_rebuilt RENAME TO boxes`.execute(db);
  await db.schema.createIndex('boxes_user').on('boxes').column('user_id').execute();
}
