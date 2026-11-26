import type { Kysely } from 'kysely';

import type { DatabaseSchema } from '../src/db/types';

/**
 * Snapshots of hosted boxes, and the ones whose deletion is still owed.
 *
 * `box_snapshots` is the account's record: its name, the size of the box it
 * came from (it restores into that size or larger), and `bytes`, what the
 * account's allowance sums. A row is written before the box host is asked,
 * with `box_size` null and `bytes` the whole room the save was offered, so a
 * save that is abandoned, times out or outlives a restart still holds its
 * place and is queued for deletion rather than left on the host unowned. The
 * box host's answer fills `box_size` and the measured `bytes`; the copy off the
 * host replaces `bytes` with the stored length and sets `stored_at`.
 *
 * `snapshot_removals` outlives the account for the same reason `box_removals`
 * does: erasing an account drops its snapshot rows in the transaction that
 * queues these, and a snapshot leaves the queue only when the box host
 * confirms it is gone, on the host and in the store.
 */
export async function up(db: Kysely<DatabaseSchema>): Promise<void> {
  await db.schema
    .createTable('box_snapshots')
    .addColumn('id', 'text', (column) => column.primaryKey().notNull())
    .addColumn('user_id', 'text', (column) =>
      column.notNull().references('users.id').onDelete('cascade'),
    )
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
    .addColumn('requested_at', 'integer', (column) => column.notNull())
    .execute();
}

export async function down(db: Kysely<DatabaseSchema>): Promise<void> {
  await db.schema.dropTable('snapshot_removals').execute();
  await db.schema.dropTable('box_snapshots').execute();
}
