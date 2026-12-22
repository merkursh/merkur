import type { Kysely } from 'kysely';

import type { DatabaseSchema } from '../src/db/types';

/**
 * A waitlist place mailed that its room is back holds that room for it until
 * `held_until` (`room-waitlist.ts`): the room is on sale to its address alone
 * until then, and the place is deleted when the hold ends or the room is
 * bought. Null while the place still waits.
 */
export async function up(db: Kysely<DatabaseSchema>): Promise<void> {
  await db.schema.alterTable('room_waitlist').addColumn('held_until', 'integer').execute();
}
