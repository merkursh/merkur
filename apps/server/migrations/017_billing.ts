import { type Kysely, sql } from 'kysely';

import type { DatabaseSchema } from '../src/db/types';

/**
 * Paid plans through Paddle, in place of the operator-approved box waitlist.
 *
 * `billing_checkouts` is every checkout the server opened: Paddle's id for the
 * transaction and the account it was opened for. It is the only way a
 * subscription is tied to an account. Paddle copies a transaction's custom data
 * to the subscription it creates, but anyone holding the public client token
 * can open a checkout with custom data of their choosing, so the server never
 * reads it; a subscription belongs to the account whose checkout created it.
 * A row goes once its subscription is bound, or when the account opens another.
 *
 * `subscriptions` is each account's one subscription as Paddle last reported
 * it, re-read from Paddle's API on every notification rather than taken from
 * the notification, and written only when Paddle's own `updated_at` has not
 * gone backwards, so notifications arriving out of order or twice change
 * nothing. `extra_pools` is the quantity of the extra pool price; `plan` the
 * plan price on it. `first_transaction_id` is the checkout that created it,
 * which a refund refunds.
 *
 * A subscription that stops entitling has `ended_at`: Paddle's cancellation
 * time, or when Paddle first reported it paused. From then its account's boxes
 * are deleted 14 days later, and its snapshots 30 days later, unless the
 * account subscribes again first (`billing-lapse.ts`). Whenever an account's
 * boxes take more than its pools, ended or not, they are stopped
 * (`boxes_stopped_at`) until they fit again.
 *
 * `subscription_cancellations` is each subscription owed an immediate
 * cancellation in Paddle: one whose account was erased (queued in the
 * erasure's own transaction), one paid on a checkout no account can claim
 * (refunded first), and one a refund could not cancel at once. Carried out
 * after, so nobody keeps paying for what no account holds.
 *
 * `billing_refunds` is each first payment refunded, kept 24 months (retention
 * expires it). It outlives the account, because the refund is once per account, Paddle customer (which Paddle keys
 * by email) and card, and an account erased and opened again is not a new
 * person. `card` is a SHA-256 over the card's brand, last four digits and
 * expiry, as Paddle reports them; null for a payment made without a card.
 *
 * The waitlists go: a plan with pools decides box access now, and the
 * website's list of addresses waiting for boxes to open has nothing left to
 * wait for.
 */
export async function up(db: Kysely<DatabaseSchema>): Promise<void> {
  await db.schema
    .createTable('billing_checkouts')
    .addColumn('transaction_id', 'text', (column) => column.primaryKey().notNull())
    .addColumn('user_id', 'text', (column) =>
      column.notNull().references('users.id').onDelete('cascade'),
    )
    .addColumn('plan', 'text', (column) => column.notNull().check(sql`plan in ('pro', 'ultra')`))
    .addColumn('created_at', 'integer', (column) => column.notNull())
    .execute();
  await db.schema
    .createIndex('billing_checkouts_user')
    .on('billing_checkouts')
    .column('user_id')
    .execute();

  await db.schema
    .createTable('subscriptions')
    .addColumn('user_id', 'text', (column) =>
      column.primaryKey().notNull().references('users.id').onDelete('cascade'),
    )
    .addColumn('subscription_id', 'text', (column) => column.notNull().unique())
    .addColumn('customer_id', 'text', (column) => column.notNull())
    .addColumn('status', 'text', (column) =>
      column
        .notNull()
        .check(sql`status in ('active', 'trialing', 'past_due', 'paused', 'canceled')`),
    )
    .addColumn('plan', 'text', (column) => column.notNull().check(sql`plan in ('pro', 'ultra')`))
    .addColumn('extra_pools', 'integer', (column) =>
      column.notNull().check(sql`extra_pools between 0 and 99`),
    )
    .addColumn('first_transaction_id', 'text', (column) => column.notNull())
    .addColumn('first_billed_at', 'integer')
    .addColumn('period_ends_at', 'integer')
    .addColumn('cancel_at', 'integer')
    .addColumn('ended_at', 'integer')
    .addColumn('boxes_stopped_at', 'integer')
    .addColumn('paddle_updated_at', 'integer', (column) => column.notNull())
    .execute();
  await db.schema
    .createIndex('subscriptions_ended')
    .on('subscriptions')
    .column('ended_at')
    .where(sql.ref('ended_at'), 'is not', null)
    .execute();

  await db.schema
    .createTable('subscription_cancellations')
    .addColumn('subscription_id', 'text', (column) => column.primaryKey().notNull())
    // The payment to refund before cancelling, for a subscription nobody's
    // checkout can claim; null once refunded, and for an erased account's.
    .addColumn('refund_transaction_id', 'text')
    .addColumn('requested_at', 'integer', (column) => column.notNull())
    .execute();

  await db.schema
    .createTable('billing_refunds')
    .addColumn('user_id', 'text', (column) => column.primaryKey().notNull())
    .addColumn('customer_id', 'text', (column) => column.notNull().unique())
    .addColumn('card', 'text', (column) => column.unique())
    .addColumn('subscription_id', 'text', (column) => column.notNull())
    .addColumn('refunded_at', 'integer', (column) => column.notNull())
    .execute();

  await db.schema.dropTable('box_access').execute();
  await db.schema.dropTable('box_waitlist').execute();
}

export async function down(db: Kysely<DatabaseSchema>): Promise<void> {
  await db.schema
    .createTable('box_waitlist')
    .addColumn('email', 'text', (column) => column.primaryKey().notNull())
    .addColumn('created_at', 'integer', (column) => column.notNull())
    .execute();
  await db.schema
    .createIndex('box_waitlist_created_at')
    .on('box_waitlist')
    .column('created_at')
    .execute();
  await db.schema
    .createTable('box_access')
    .addColumn('user_id', 'text', (column) =>
      column.primaryKey().notNull().references('users.id').onDelete('cascade'),
    )
    .addColumn('status', 'text', (column) => column.notNull())
    .addColumn('requested_at', 'integer', (column) => column.notNull())
    .addColumn('decided_at', 'integer')
    .addCheckConstraint('box_access_status', sql`status in ('waitlisted', 'approved')`)
    .execute();
  await db.schema
    .createIndex('box_access_requested_at_idx')
    .on('box_access')
    .column('requested_at')
    .execute();
  await db.schema.dropTable('billing_refunds').execute();
  await db.schema.dropTable('subscription_cancellations').execute();
  await db.schema.dropTable('subscriptions').execute();
  await db.schema.dropTable('billing_checkouts').execute();
}
