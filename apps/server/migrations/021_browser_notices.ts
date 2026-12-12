import { type Kysely, sql } from 'kysely';

import type { DatabaseSchema } from '../src/db/types';

/**
 * `browser_notices` is what the app told an account about the browser it was
 * using: where (`place`: the sign-in card, a machine's connect card, or a
 * checkout), which session features the browser lacked (`missing`, space
 * separated, empty when it had both), the browser's own User-Agent header and
 * the release (`build`) whose wording was on screen. A checkout's row names the
 * Paddle transaction it opened; any other notice is kept once per browser and
 * release. It goes with the account.
 */
export async function up(db: Kysely<DatabaseSchema>): Promise<void> {
  await db.schema
    .createTable('browser_notices')
    .addColumn('id', 'text', (column) => column.primaryKey().notNull())
    .addColumn('user_id', 'text', (column) =>
      column.notNull().references('users.id').onDelete('cascade'),
    )
    .addColumn('place', 'text', (column) => column.notNull())
    .addColumn('missing', 'text', (column) => column.notNull())
    .addColumn('user_agent', 'text', (column) => column.notNull())
    .addColumn('build', 'text', (column) => column.notNull())
    .addColumn('transaction_id', 'text')
    .addColumn('shown_at', 'integer', (column) => column.notNull())
    .execute();
  await sql`CREATE UNIQUE INDEX browser_notices_once
    ON browser_notices (user_id, place, missing, user_agent, build)
    WHERE transaction_id IS NULL`.execute(db);
}

export async function down(db: Kysely<DatabaseSchema>): Promise<void> {
  await db.schema.dropTable('browser_notices').execute();
}
