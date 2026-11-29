import { type Kysely, sql } from 'kysely';

import type { DatabaseSchema } from '../src/db/types';

/**
 * Secret deliveries sealed to the daemon's challenge, and the account's box list.
 *
 * A box's delivery is sealed under the challenge its daemon last announced
 * (`secret_challenge`); `secret_delivery_challenge` is the one the stored
 * delivery was sealed under, so a delivery the daemon can no longer open is
 * known to be stale and is sealed again. `secret_delivery_revision` and
 * `secret_applied_revision` are the server's count of a box's deliveries and
 * the one its daemon reports holding: a compare-and-set, in no key or
 * signature. Every delivery stored before is sealed the old way and opens
 * nowhere, so it is dropped and each box waits for a browser to seal anew.
 *
 * `users.box_list_*` is the account's box list, sealed in the browser under the
 * account's vault key: the boxes a browser of the account linked, each with
 * its identity's commitment, which a delivery is sealed to only if it is on.
 * `box_list_version` is compare-and-set, as a profile's version is.
 */
export async function up(db: Kysely<DatabaseSchema>): Promise<void> {
  await sql`ALTER TABLE daemons RENAME COLUMN secret_delivery_version TO secret_delivery_revision`.execute(
    db,
  );
  await sql`ALTER TABLE daemons RENAME COLUMN secret_applied_version TO secret_applied_revision`.execute(
    db,
  );
  await db.schema.alterTable('daemons').addColumn('secret_challenge', 'text').execute();
  await db.schema.alterTable('daemons').addColumn('secret_delivery_challenge', 'text').execute();
  await sql`UPDATE daemons SET secret_delivery = NULL, secret_delivery_certificate = NULL,
    secret_delivery_signature = NULL, secret_delivery_revision = 0, secret_applied_revision = 0`.execute(
    db,
  );
  await db.schema
    .alterTable('users')
    .addColumn('box_list_version', 'integer', (column) => column.notNull().defaultTo(0))
    .execute();
  await db.schema.alterTable('users').addColumn('box_list_nonce', 'text').execute();
  await db.schema.alterTable('users').addColumn('box_list_ciphertext', 'text').execute();
}

export async function down(db: Kysely<DatabaseSchema>): Promise<void> {
  for (const column of ['box_list_ciphertext', 'box_list_nonce', 'box_list_version']) {
    await db.schema.alterTable('users').dropColumn(column).execute();
  }
  await db.schema.alterTable('daemons').dropColumn('secret_delivery_challenge').execute();
  await db.schema.alterTable('daemons').dropColumn('secret_challenge').execute();
  await sql`ALTER TABLE daemons RENAME COLUMN secret_applied_revision TO secret_applied_version`.execute(
    db,
  );
  await sql`ALTER TABLE daemons RENAME COLUMN secret_delivery_revision TO secret_delivery_version`.execute(
    db,
  );
}
