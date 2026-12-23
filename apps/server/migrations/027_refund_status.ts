import { type Kysely, sql } from 'kysely';

import type { DatabaseSchema } from '../src/db/types';

/**
 * Where each refund stands with Paddle, which approves or refuses most of them
 * after they are asked for. `transaction_id` is the payment it returns, null
 * for a chargeback, which the card's issuer decides and Paddle does not.
 * `adjustment_id`, `amount` (in the smallest unit of `currency`) and `status`
 * are Paddle's: `pending`, `approved` or `refused`, and `status` is null until
 * Paddle has answered at all. `decided_at` is when the server learned of an
 * approval or refusal, and `told` the status its account was last emailed.
 */
export async function up(db: Kysely<DatabaseSchema>): Promise<void> {
  for (const [column, type] of [
    ['transaction_id', 'text'],
    ['adjustment_id', 'text'],
    ['amount', 'integer'],
    ['currency', 'text'],
    ['status', 'text'],
    ['decided_at', 'integer'],
    ['told', 'text'],
  ] as const) {
    await db.schema.alterTable('billing_refunds').addColumn(column, type).execute();
  }
  // A refund already asked for is followed like any other from here on.
  await sql`UPDATE billing_refunds SET transaction_id = (
    SELECT subscriptions.first_transaction_id FROM subscriptions
    WHERE subscriptions.subscription_id = billing_refunds.subscription_id
  )`.execute(db);
}
