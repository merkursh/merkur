import { type Kysely, sql } from 'kysely';

import type { DatabaseSchema } from '../src/db/types';

/**
 * The account's secrets index, delivery epochs, and refusals.
 *
 * `users.secrets_index_*` replaces the box list: the account's secrets index,
 * sealed in the browser under the account's vault key, names the boxes a
 * browser of the account listed (each with its identity's commitment, and the
 * ones taken off), the version of every profile and connection record, and
 * which connection of each provider is active. Every write that changes one
 * moves it by one (compare-and-set), and its version is the epoch each
 * delivery carries.
 *
 * `secret_delivery_epoch` is the secrets index version the stored delivery was
 * composed from, which its signature carries and the daemon never lets go
 * back. `secret_delivery_delegation` names the browser delegation that signed
 * it. `secret_delivery_refused` is set when the daemon refused the stored
 * delivery for what it is, so it is withheld; `secret_delivery_refusals` names
 * each browser delegation whose delivery the daemon refused under the
 * challenge it holds, so each seals it again at most once.
 *
 * Every delivery, profile and connection stored before is dropped: no index
 * names them. A browser puts an account's boxes on its index one by one, as
 * its user asks.
 */
export async function up(db: Kysely<DatabaseSchema>): Promise<void> {
  for (const column of ['box_list_ciphertext', 'box_list_nonce', 'box_list_version']) {
    await db.schema.alterTable('users').dropColumn(column).execute();
  }
  await db.schema
    .alterTable('users')
    .addColumn('secrets_index_version', 'integer', (column) => column.notNull().defaultTo(0))
    .execute();
  await db.schema.alterTable('users').addColumn('secrets_index_nonce', 'text').execute();
  await db.schema.alterTable('users').addColumn('secrets_index_ciphertext', 'text').execute();
  await db.schema
    .alterTable('daemons')
    .addColumn('secret_delivery_epoch', 'integer', (column) => column.notNull().defaultTo(0))
    .execute();
  await db.schema.alterTable('daemons').addColumn('secret_delivery_delegation', 'text').execute();
  await db.schema
    .alterTable('daemons')
    .addColumn('secret_delivery_refused', 'integer', (column) => column.notNull().defaultTo(0))
    .execute();
  await db.schema
    .createTable('secret_delivery_refusals')
    .addColumn('daemon_id', 'text', (column) =>
      column.notNull().references('daemons.id').onDelete('cascade'),
    )
    .addColumn('delegation_id', 'text', (column) => column.notNull())
    .addPrimaryKeyConstraint('secret_delivery_refusals_pk', ['daemon_id', 'delegation_id'])
    .execute();
  await sql`UPDATE daemons SET secret_delivery = NULL, secret_delivery_certificate = NULL,
    secret_delivery_signature = NULL, secret_delivery_challenge = NULL,
    secret_delivery_revision = 0, secret_applied_revision = 0`.execute(db);
  await db.deleteFrom('secret_profiles').execute();
  await db.deleteFrom('connections').execute();
}

export async function down(db: Kysely<DatabaseSchema>): Promise<void> {
  await db.schema.dropTable('secret_delivery_refusals').execute();
  for (const column of [
    'secret_delivery_refused',
    'secret_delivery_delegation',
    'secret_delivery_epoch',
  ]) {
    await db.schema.alterTable('daemons').dropColumn(column).execute();
  }
  for (const column of [
    'secrets_index_ciphertext',
    'secrets_index_nonce',
    'secrets_index_version',
  ]) {
    await db.schema.alterTable('users').dropColumn(column).execute();
  }
  await db.schema
    .alterTable('users')
    .addColumn('box_list_version', 'integer', (column) => column.notNull().defaultTo(0))
    .execute();
  await db.schema.alterTable('users').addColumn('box_list_nonce', 'text').execute();
  await db.schema.alterTable('users').addColumn('box_list_ciphertext', 'text').execute();
}
