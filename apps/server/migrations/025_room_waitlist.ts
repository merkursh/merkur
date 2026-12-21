import { type Kysely, sql } from 'kysely';

import type { DatabaseSchema } from '../src/db/types';

/**
 * The waitlist for box room the hosts have sold out (`room-waitlist.ts`).
 *
 * `room_waitlist` holds one place per address: the quarter pools it waits for
 * (4 for Ultra's pool, 1 for a Mini box's quarter pool) and when it joined,
 * which orders the list. An account's place names it (`user_id`) and goes
 * with it; a visitor's, joined from the website with a mailed code, names only
 * the address. A place is deleted once its one email is sent, or when it leaves.
 *
 * `room_waitlist_codes` holds the code mailed to a visitor's address, as a MAC
 * bound to it, and the room it asked to wait for, until it is confirmed,
 * guessed wrong too often, or expires.
 */
export async function up(db: Kysely<DatabaseSchema>): Promise<void> {
  await db.schema
    .createTable('room_waitlist')
    .addColumn('address', 'text', (column) => column.primaryKey().notNull())
    .addColumn('user_id', 'text', (column) => column.references('users.id').onDelete('cascade'))
    .addColumn('quarters', 'integer', (column) => column.notNull().check(sql`quarters in (1, 4)`))
    .addColumn('joined_at', 'integer', (column) => column.notNull())
    .execute();
  await db.schema
    .createIndex('room_waitlist_joined_at')
    .on('room_waitlist')
    .columns(['joined_at', 'address'])
    .execute();
  await db.schema
    .createIndex('room_waitlist_user_id')
    .on('room_waitlist')
    .column('user_id')
    .execute();
  await db.schema
    .createTable('room_waitlist_codes')
    .addColumn('address', 'text', (column) => column.primaryKey().notNull())
    .addColumn('quarters', 'integer', (column) => column.notNull().check(sql`quarters in (1, 4)`))
    .addColumn('code_mac', 'text', (column) => column.notNull())
    .addColumn('attempts', 'integer', (column) => column.notNull().defaultTo(0))
    .addColumn('sent_at', 'integer', (column) => column.notNull())
    .execute();
}

export async function down(db: Kysely<DatabaseSchema>): Promise<void> {
  await db.schema.dropTable('room_waitlist_codes').execute();
  await db.schema.dropTable('room_waitlist').execute();
}
