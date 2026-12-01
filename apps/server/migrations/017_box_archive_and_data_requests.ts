import { type Kysely, sql } from 'kysely';

import type { DatabaseSchema } from '../src/db/types';

/**
 * Boxes leave their host when a plan ends, kept as copies in the host's
 * snapshot store, and an account can ask to take its data elsewhere (the EU
 * Data Act's switching).
 *
 * `box_snapshots` gains:
 * - `final`: a box's disk saved when its plan ended, or for an export; it sits
 *   outside the allowance;
 * - `archived_at`: set once the snapshot has left its host and lives in the
 *   store only;
 * - `expires_at`: when a final snapshot is deleted, unless a hold keeps it;
 * - `base_guid`: the base image its stored disk is incremental from.
 * The store now keeps each snapshot as its disk, its config and a shared base,
 * so every snapshot is stored again: `stored_at` clears.
 *
 * `snapshot_bases` names each base a host's store holds; it is deleted there
 * once no snapshot names it.
 *
 * `box_removals` and `snapshot_removals` gain `user_id` and `reason`, so a
 * removal waits while its owner's data is held, unless the owner asked for it.
 * Rows queued before this go ahead as they would have: no hold exists yet.
 *
 * `users` gains the Data Act request: when it was made, when its transition
 * and retrieval periods end, whether the owner extended the transition, why an
 * operator found it technically infeasible, and when the owner confirmed the
 * switch complete or asked for erasure during it.
 *
 * `data_exports` names each snapshot disk prepared for its owner to download,
 * and `export_removals` each one owed its deletion on its host.
 *
 * `subscriptions.ended_notice_for` is the `ended_at` the owner was last told
 * of, so each end of a plan is written once.
 */
export async function up(db: Kysely<DatabaseSchema>): Promise<void> {
  await db.schema
    .alterTable('box_snapshots')
    .addColumn('final', 'integer', (column) =>
      column.notNull().defaultTo(0).check(sql`final IN (0, 1)`),
    )
    .execute();
  await db.schema.alterTable('box_snapshots').addColumn('archived_at', 'integer').execute();
  await db.schema.alterTable('box_snapshots').addColumn('expires_at', 'integer').execute();
  await db.schema.alterTable('box_snapshots').addColumn('base_guid', 'text').execute();
  await db.updateTable('box_snapshots').set({ stored_at: null }).execute();

  await db.schema
    .createTable('snapshot_bases')
    .addColumn('host_id', 'text', (column) => column.notNull().references('box_hosts.id'))
    .addColumn('guid', 'text', (column) => column.notNull())
    .addPrimaryKeyConstraint('snapshot_bases_pk', ['host_id', 'guid'])
    .execute();

  for (const table of ['box_removals', 'snapshot_removals'] as const) {
    // No reference to `users`: a removal outlives the account it came from.
    await db.schema.alterTable(table).addColumn('user_id', 'text').execute();
    await db.schema
      .alterTable(table)
      .addColumn('reason', 'text', (column) =>
        column
          .notNull()
          .defaultTo('erasure')
          .check(
            sql`reason IN ('owner', 'archived', 'lapse', 'reset', 'retention', 'erasure', 'hold_ended')`,
          ),
      )
      .execute();
  }

  await db.schema.alterTable('users').addColumn('data_requested_at', 'integer').execute();
  await db.schema.alterTable('users').addColumn('transition_ends_at', 'integer').execute();
  await db.schema
    .alterTable('users')
    .addColumn('transition_extended', 'integer', (column) =>
      column.notNull().defaultTo(0).check(sql`transition_extended IN (0, 1)`),
    )
    .execute();
  await db.schema.alterTable('users').addColumn('transition_infeasible_reason', 'text').execute();
  await db.schema.alterTable('users').addColumn('retrieval_ends_at', 'integer').execute();
  await db.schema.alterTable('users').addColumn('switch_completed_at', 'integer').execute();
  await db.schema.alterTable('users').addColumn('erasure_confirmed_at', 'integer').execute();

  await db.schema
    .createTable('data_exports')
    .addColumn('id', 'text', (column) => column.primaryKey().notNull())
    .addColumn('user_id', 'text', (column) =>
      column.notNull().references('users.id').onDelete('cascade'),
    )
    .addColumn('snapshot_id', 'text', (column) => column.notNull())
    .addColumn('host_id', 'text', (column) => column.notNull().references('box_hosts.id'))
    .addColumn('requested_at', 'integer', (column) => column.notNull())
    // Set from the host's answer once the file is written.
    .addColumn('bytes', 'integer')
    .addColumn('ready_at', 'integer')
    .addColumn('failed', 'text')
    .execute();
  await db.schema
    .createTable('export_removals')
    .addColumn('export_id', 'text', (column) => column.primaryKey().notNull())
    .addColumn('host_id', 'text', (column) => column.notNull().references('box_hosts.id'))
    .addColumn('requested_at', 'integer', (column) => column.notNull())
    .execute();

  await db.schema.alterTable('subscriptions').addColumn('ended_notice_for', 'integer').execute();
}
