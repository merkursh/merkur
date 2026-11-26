import { type Kysely, sql } from 'kysely';

import type { DatabaseSchema } from '../src/db/types';

/**
 * The box hosts, and which one each box and snapshot lives on.
 *
 * `box_hosts` is the list a new box is placed from: an operator adds a host by
 * inserting its id, origin and TLS certificate, as with every other operator
 * decision, and closes it to new boxes by stamping `closed_at`; a closed host
 * keeps serving the boxes and snapshots it has, and still takes boxes made
 * from its own snapshots. The certificate is the host's own self-signed one, and
 * the only one the server accepts from it, so no CA or DNS name stands between
 * the server and a host. A host's bearer token is derived from the server's
 * `BOX_HOST_TOKEN_KEY` over the id, origin and certificate together: no secret
 * is stored here, and a row changed to send a host's calls elsewhere derives a
 * token no host accepts. The checks refuse an id, origin or certificate the
 * server could not use, at the insert that would add it. Every row naming a
 * host references it, so a host with anything left on it cannot be deleted.
 *
 * A snapshot lives on the host of the box it was taken from, and a box made
 * from it is created there, so `box_snapshots` and `snapshot_removals` record
 * that host. They are recreated rather than altered: every row in them belongs
 * to the single box host this replaces, which no longer exists.
 */
export async function up(db: Kysely<DatabaseSchema>): Promise<void> {
  await db.schema
    .createTable('box_hosts')
    .addColumn('id', 'text', (column) => column.primaryKey().notNull())
    .addColumn('origin', 'text', (column) => column.notNull().unique())
    .addColumn('certificate', 'text', (column) => column.notNull())
    .addColumn('added_at', 'integer', (column) =>
      column.notNull().defaultTo(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
    )
    .addColumn('closed_at', 'integer')
    // 1-32 lowercase letters, digits and `-`, not starting with `-`.
    .addCheckConstraint(
      'box_hosts_id',
      sql`length(id) between 1 and 32 and id glob '[a-z0-9]*' and id not glob '*[^a-z0-9-]*'`,
    )
    // An HTTPS origin: a lowercase host or IP literal, an optional port, and nothing after.
    .addCheckConstraint(
      'box_hosts_origin',
      sql`origin glob 'https://?*' and substr(origin, 9) not glob '*[^]a-z0-9.:[-]*'`,
    )
    // One PEM certificate and nothing else: no chain, no key.
    .addCheckConstraint(
      'box_hosts_certificate',
      sql`certificate glob '-----BEGIN CERTIFICATE-----?*-----END CERTIFICATE-----*' and certificate not glob '*-----END CERTIFICATE-----*-----BEGIN*'`,
    )
    .execute();

  await db.schema
    .createTable('boxes')
    .addColumn('id', 'text', (column) => column.primaryKey().notNull())
    .addColumn('host_id', 'text', (column) => column.notNull().references('box_hosts.id'))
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
    .addColumn('host_id', 'text', (column) => column.notNull().references('box_hosts.id'))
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
    .addColumn('host_id', 'text', (column) => column.notNull().references('box_hosts.id'))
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
  await db.schema.dropTable('box_hosts').execute();
}
