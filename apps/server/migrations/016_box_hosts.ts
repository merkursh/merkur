import type { Kysely } from 'kysely';

import type { DatabaseSchema } from '../src/db/types';

/**
 * Which box host each box and snapshot lives on.
 *
 * `boxes` has a row for every box a host was asked to create, written before
 * it is asked and deleted only once that host confirms the box is gone: the
 * host a box is started, saved or destroyed on is read from it, and a box with
 * no row exists on no host. Its key is also what keeps box names unique across
 * every host. It names no account, for the reason `box_removals` names none:
 * a destruction outlives the account that owned the box.
 *
 * A snapshot lives on the host of the box it was taken from, and a box made
 * from it is created there, so `box_snapshots` and `snapshot_removals` record
 * that host. They are recreated rather than altered: every row in them belongs
 * to the single box host this replaces, which no longer exists.
 */
export async function up(db: Kysely<DatabaseSchema>): Promise<void> {
  await db.schema
    .createTable('boxes')
    .addColumn('id', 'text', (column) => column.primaryKey().notNull())
    .addColumn('host_id', 'text', (column) => column.notNull())
    .addColumn('created_at', 'integer', (column) => column.notNull())
    .execute();

  await db.schema.dropTable('snapshot_removals').execute();
  await db.schema.dropTable('box_snapshots').execute();
  await db.schema
    .createTable('box_snapshots')
    .addColumn('id', 'text', (column) => column.primaryKey().notNull())
    .addColumn('user_id', 'text', (column) =>
      column.notNull().references('users.id').onDelete('cascade'),
    )
    .addColumn('host_id', 'text', (column) => column.notNull())
    .addColumn('name', 'text', (column) => column.notNull())
    // Null while the box host is still saving it; set from its answer.
    .addColumn('box_size', 'text')
    .addColumn('bytes', 'integer', (column) => column.notNull())
    .addColumn('source_box_id', 'text', (column) => column.notNull())
    .addColumn('created_at', 'integer', (column) => column.notNull())
    .addColumn('stored_at', 'integer')
    .addUniqueConstraint('box_snapshots_user_name', ['user_id', 'name'])
    .execute();
  await db.schema
    .createTable('snapshot_removals')
    .addColumn('snapshot_id', 'text', (column) => column.primaryKey().notNull())
    .addColumn('host_id', 'text', (column) => column.notNull())
    .addColumn('requested_at', 'integer', (column) => column.notNull())
    .execute();
}

export async function down(db: Kysely<DatabaseSchema>): Promise<void> {
  await db.schema.dropTable('snapshot_removals').execute();
  await db.schema.dropTable('box_snapshots').execute();
  await db.schema
    .createTable('box_snapshots')
    .addColumn('id', 'text', (column) => column.primaryKey().notNull())
    .addColumn('user_id', 'text', (column) =>
      column.notNull().references('users.id').onDelete('cascade'),
    )
    .addColumn('name', 'text', (column) => column.notNull())
    .addColumn('box_size', 'text')
    .addColumn('bytes', 'integer', (column) => column.notNull())
    .addColumn('source_box_id', 'text', (column) => column.notNull())
    .addColumn('created_at', 'integer', (column) => column.notNull())
    .addColumn('stored_at', 'integer')
    .addUniqueConstraint('box_snapshots_user_name', ['user_id', 'name'])
    .execute();
  await db.schema
    .createTable('snapshot_removals')
    .addColumn('snapshot_id', 'text', (column) => column.primaryKey().notNull())
    .addColumn('requested_at', 'integer', (column) => column.notNull())
    .execute();
  await db.schema.dropTable('boxes').execute();
}
