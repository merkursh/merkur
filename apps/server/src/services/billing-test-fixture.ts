import type { Kysely } from 'kysely';

import type { DatabaseSchema } from '../db/types';

/**
 * Gives an account a subscription as Paddle would have reported it: Ultra with
 * its one pool unless told otherwise. What a test of box creation, snapshots
 * or machine limits needs in place of a checkout.
 */
export async function insertTestSubscription(
  db: Kysely<DatabaseSchema>,
  userId: string,
  options: {
    readonly plan?: 'pro' | 'ultra';
    readonly extraMachines?: number;
    readonly extraQuarters?: number;
    readonly status?: 'active' | 'past_due' | 'paused' | 'canceled';
    readonly firstBilledAt?: number;
  } = {},
): Promise<void> {
  await db
    .insertInto('subscriptions')
    .values({
      user_id: userId,
      subscription_id: `sub_${userId.replace(/[^a-z0-9]/g, '')}`,
      customer_id: `ctm_${userId.replace(/[^a-z0-9]/g, '')}`,
      status: options.status ?? 'active',
      plan: options.plan ?? 'ultra',
      extra_machines: options.extraMachines ?? 0,
      extra_quarters: options.extraQuarters ?? 0,
      first_transaction_id: `txn_${userId.replace(/[^a-z0-9]/g, '')}`,
      first_plan: options.plan ?? 'ultra',
      first_billed_at: options.firstBilledAt ?? 0,
      period_ends_at: null,
      cancel_at: null,
      ended_at: null,
      paddle_updated_at: 0,
    })
    .execute();
}
