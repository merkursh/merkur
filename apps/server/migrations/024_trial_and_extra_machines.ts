import { type Kysely, sql } from 'kysely';

import type { DatabaseSchema } from '../src/db/types';
import { trialClaimDay, trialMailboxDigest } from '../src/services/email-admission';

/**
 * Extra machines, box room bought a quarter pool at a time, and the end of an
 * account's access.
 *
 * `subscriptions.extra_machines` is the quantity of the extra machine price,
 * on Pro and Ultra alike. `extra_quarters` replaces `extra_pools`: room is
 * bought in quarter pools, on Pro too, so a whole pool bought before is four.
 *
 * `users.access_ended_at` is when the maintenance loop last revoked the
 * account's sessions because neither its trial nor a plan entitled it, so it
 * does so once per ending; it clears once the account is entitled again.
 *
 * `trial_mailboxes` holds a digest of every mailbox an account has had a
 * trial through (`trialMailboxDigest`), kept after the account is deleted;
 * `users.trial_spent` is 1 for an account that signed up through a mailbox
 * already there, which has no trial. Every existing account's mailbox is
 * recorded, on the day its account was created.
 */
export async function up(db: Kysely<DatabaseSchema>): Promise<void> {
  await db.schema
    .alterTable('subscriptions')
    .addColumn('extra_machines', 'integer', (column) =>
      column.notNull().defaultTo(0).check(sql`extra_machines between 0 and 99`),
    )
    .execute();
  await db.schema
    .alterTable('subscriptions')
    .addColumn('extra_quarters', 'integer', (column) =>
      column.notNull().defaultTo(0).check(sql`extra_quarters between 0 and 396`),
    )
    .execute();
  await sql`UPDATE subscriptions SET extra_quarters = 4 * extra_pools`.execute(db);
  await db.schema.alterTable('subscriptions').dropColumn('extra_pools').execute();
  await db.schema.alterTable('users').addColumn('access_ended_at', 'integer').execute();
  await db.schema
    .alterTable('users')
    .addColumn('trial_spent', 'integer', (column) =>
      column.notNull().defaultTo(0).check(sql`trial_spent in (0, 1)`),
    )
    .execute();
  await db.schema
    .createTable('trial_mailboxes')
    .addColumn('digest', 'text', (column) => column.primaryKey().notNull())
    .addColumn('claimed_at', 'integer', (column) => column.notNull())
    .execute();
  const accounts = await db
    .selectFrom('users')
    .select(['username', 'created_at'])
    .orderBy('created_at')
    .execute();
  for (const account of accounts) {
    await db
      .insertInto('trial_mailboxes')
      .values({
        digest: trialMailboxDigest(account.username),
        claimed_at: trialClaimDay(account.created_at),
      })
      .onConflict((conflict) => conflict.column('digest').doNothing())
      .execute();
  }
}

export async function down(db: Kysely<DatabaseSchema>): Promise<void> {
  await db.schema.dropTable('trial_mailboxes').execute();
  await db.schema.alterTable('users').dropColumn('trial_spent').execute();
  await db.schema.alterTable('users').dropColumn('access_ended_at').execute();
  await db.schema
    .alterTable('subscriptions')
    .addColumn('extra_pools', 'integer', (column) =>
      column.notNull().defaultTo(0).check(sql`extra_pools between 0 and 99`),
    )
    .execute();
  await sql`UPDATE subscriptions SET extra_pools = min(99, extra_quarters / 4)`.execute(db);
  await db.schema.alterTable('subscriptions').dropColumn('extra_quarters').execute();
  await db.schema.alterTable('subscriptions').dropColumn('extra_machines').execute();
}
