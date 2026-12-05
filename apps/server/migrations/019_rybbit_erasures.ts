import type { Kysely } from 'kysely';

import type { DatabaseSchema } from '../src/db/types';

/**
 * `rybbit_erasures` is each erased account whose analytics Rybbit still holds:
 * queued in the erasure's own transaction, and carried out after
 * (`rybbit-reporter.ts`), so an erasure never waits on Rybbit and a Rybbit that
 * is down loses none. The row goes once Rybbit has erased the account's user,
 * or at once on a deployment that reports nothing to Rybbit.
 */
export async function up(db: Kysely<DatabaseSchema>): Promise<void> {
  await db.schema
    .createTable('rybbit_erasures')
    .addColumn('user_id', 'text', (column) => column.primaryKey().notNull())
    .addColumn('requested_at', 'integer', (column) => column.notNull())
    .execute();
}

export async function down(db: Kysely<DatabaseSchema>): Promise<void> {
  await db.schema.dropTable('rybbit_erasures').execute();
}
