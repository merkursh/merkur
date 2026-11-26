import type { Kysely } from 'kysely';

import type { DatabaseSchema } from '../src/db/types';

/**
 * Secret profiles, and what each machine has been delivered.
 *
 * `secret_profiles` holds ciphertext only: the browser seals a profile's name
 * and entries under a key derived from the account root, which the server
 * never sees. `version` is compare-and-set: a save names the version it
 * replaces, so two browsers cannot silently overwrite each other.
 *
 * Which machines receive a profile is sealed inside it, so the server cannot
 * add a recipient.
 *
 * On `daemons`: `secret_key*` is the machine's delivery key and its identity's
 * two signatures over it, as the daemon announced them (null until it does, or
 * forever on a custody that keeps its secret in a chip). `secret_delivery` is
 * the latest delivery a browser sealed to it, with the delegation certificate
 * and signature that let the daemon check a browser of the account sealed it,
 * for `secret_delivery_version`,
 * which only ever grows; `secret_applied_version` is the version the daemon
 * reports its shells hold.
 */
export async function up(db: Kysely<DatabaseSchema>): Promise<void> {
  await db.schema
    .createTable('secret_profiles')
    .addColumn('id', 'text', (column) => column.primaryKey().notNull())
    .addColumn('user_id', 'text', (column) =>
      column.notNull().references('users.id').onDelete('cascade'),
    )
    .addColumn('version', 'integer', (column) => column.notNull())
    .addColumn('nonce', 'text', (column) => column.notNull())
    .addColumn('ciphertext', 'text', (column) => column.notNull())
    .addColumn('created_at', 'integer', (column) => column.notNull())
    .addColumn('updated_at', 'integer', (column) => column.notNull())
    .execute();
  await db.schema
    .createIndex('secret_profiles_user')
    .on('secret_profiles')
    .column('user_id')
    .execute();
  await db.schema.alterTable('daemons').addColumn('secret_key', 'text').execute();
  await db.schema.alterTable('daemons').addColumn('secret_key_signature', 'text').execute();
  await db.schema.alterTable('daemons').addColumn('secret_key_p256_signature', 'text').execute();
  await db.schema
    .alterTable('daemons')
    .addColumn('secret_delivery_version', 'integer', (column) => column.notNull().defaultTo(0))
    .execute();
  await db.schema.alterTable('daemons').addColumn('secret_delivery', 'text').execute();
  await db.schema
    .alterTable('daemons')
    .addColumn('secret_delivery_certificate', 'text')
    .execute();
  await db.schema.alterTable('daemons').addColumn('secret_delivery_signature', 'text').execute();
  await db.schema
    .alterTable('daemons')
    .addColumn('secret_applied_version', 'integer', (column) => column.notNull().defaultTo(0))
    .execute();
}

export async function down(db: Kysely<DatabaseSchema>): Promise<void> {
  for (const column of [
    'secret_applied_version',
    'secret_delivery_signature',
    'secret_delivery_certificate',
    'secret_delivery',
    'secret_delivery_version',
    'secret_key_p256_signature',
    'secret_key_signature',
    'secret_key',
  ]) {
    await db.schema.alterTable('daemons').dropColumn(column).execute();
  }
  await db.schema.dropTable('secret_profiles').execute();
}
