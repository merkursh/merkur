import { type Kysely, sql } from 'kysely';

import type { DatabaseSchema } from '../src/db/types';

/**
 * Secret profiles, box hosts, boxes, snapshots, and paid plans through Paddle.
 *
 * `secret_profiles` holds ciphertext only: the browser seals a profile's name
 * and entries under a key derived from the account root, which the server
 * never sees. `version` is compare-and-set: a save names the version it
 * replaces, so two browsers cannot silently overwrite each other. Which
 * machines receive a profile is sealed inside it, so the server cannot add a
 * recipient. On `daemons`: `secret_key*` is the machine's delivery key and its
 * identity's two signatures over it, as the daemon announced them (null until
 * it does, or forever on a custody that keeps its secret in a chip).
 * `secret_delivery` is the latest delivery a browser sealed to it, with the
 * delegation certificate and signature that let the daemon check a browser of
 * the account sealed it, for `secret_delivery_version`, which only ever grows;
 * `secret_applied_version` is the version the daemon reports its shells hold.
 *
 * `box_hosts` is the list a new box is placed from: an operator adds a host by
 * inserting its id, origin and TLS certificate, as with every other operator
 * decision, and closes it to new boxes by stamping `closed_at`; a closed host
 * keeps serving the boxes and snapshots it has, and still takes boxes made
 * from its own snapshots. The certificate is the host's own self-signed one, and
 * the only one the server accepts from it, so no CA or DNS name stands between
 * the server and a host. A host's bearer token is derived from the server's
 * `BOX_HOST_TOKEN_KEY` over the id, origin and certificate together: no secret
 * is stored here, and a row changed to send a host's calls elsewhere derives a
 * token no host accepts. `link_key` is the host's own ML-KEM-1024 box-link key
 * and `link_key_signature` the box-host authority's certificate of it, which
 * the browser checks against the authority it pins before sealing a link
 * request to that host; the server only serves the two, being the party the
 * certificate guards against. The checks refuse an id, origin, certificate or
 * link key the server could not use, at the insert that would add it. Every row
 * naming a host references it, so a host with anything left on it cannot be
 * deleted.
 *
 * `box_snapshots` is the account's record of a saved box: its name, the size of
 * the box it came from (it restores into that size or larger), and `bytes`,
 * what the account's allowance sums. A row is written before the box host is
 * asked, with `box_size` null and `bytes` the whole room the save was offered,
 * so a save that is abandoned, times out or outlives a restart still holds its
 * place and is queued for deletion rather than left on the host unowned. The
 * box host's answer fills `box_size` and the measured `bytes`; the copy off the
 * host replaces `bytes` with the stored length and sets `stored_at`. A snapshot
 * lives on the host of the box it was taken from, and a box made from it is
 * created there. `snapshot_removals` outlives the account for the same reason
 * `box_removals` does: erasing an account drops its snapshot rows in the
 * transaction that queues these, and a snapshot leaves the queue only when the
 * box host confirms it is gone, on the host and in the store.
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
 * which a refund refunds, and `first_plan` the plan that checkout bought.
 * `boxes_since` is when the account first held a box under this subscription
 * (null until it does): a refund of an Ultra first payment keeps a daily share
 * from then, because the box's server resources were used.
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
 * expires it). It outlives the account, because the refund is once per
 * account, Paddle customer (which Paddle keys by email) and card, and an
 * account erased and opened again is not a new person. `card` is a SHA-256
 * over the card's brand, last four digits and expiry, as Paddle reports them;
 * null for a payment made without a card.
 *
 * `connections` is each AI subscription an account signed in to (Claude Code,
 * Codex), as ciphertext the browser sealed under the account's vault key: the
 * renewable material only a browser of the account opens. One per provider is
 * `active`, the one its boxes are delivered. `version` is compare-and-set, as
 * on `secret_profiles`. `renew_at` and `expires_at` are not secret, so the
 * server can nudge the account to renew; `renewing_until` is the lease one
 * browser takes before renewing, so two browsers never spend one refresh token,
 * and `nudged_at` the last push sent about it.
 *
 * `connector_jobs` is each sign-in or renewal the account started on a box
 * host, kept a day for the one-at-a-time and daily limits; the job itself, and
 * everything it carries, lives only on the host. A job is live until
 * `ended_at`; failing that, a reservation never started until its start window
 * closes, and a started one until the host's own limit on its life has passed.
 *
 * Both waitlists go: a plan with pools decides box access, so neither the
 * operator-approved `box_access` nor the website's `box_waitlist` of addresses
 * has anything left to wait for.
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
  await db.schema.alterTable('daemons').addColumn('secret_delivery_certificate', 'text').execute();
  await db.schema.alterTable('daemons').addColumn('secret_delivery_signature', 'text').execute();
  await db.schema
    .alterTable('daemons')
    .addColumn('secret_applied_version', 'integer', (column) => column.notNull().defaultTo(0))
    .execute();

  await db.schema
    .createTable('box_hosts')
    .addColumn('id', 'text', (column) => column.primaryKey().notNull())
    .addColumn('origin', 'text', (column) => column.notNull().unique())
    .addColumn('certificate', 'text', (column) => column.notNull())
    .addColumn('link_key', 'text', (column) => column.notNull())
    .addColumn('link_key_signature', 'text', (column) => column.notNull())
    .addColumn('added_at', 'integer', (column) =>
      column.notNull().defaultTo(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
    )
    .addColumn('closed_at', 'integer')
    // 1-32 lowercase letters, digits and `-`, not starting with `-`.
    .addCheckConstraint(
      'box_hosts_id',
      sql`length(id) between 1 and 32 and id glob '[a-z0-9]*' and id not glob '*[^a-z0-9-]*'`,
    )
    // An HTTPS origin: a lowercase host or IP literal, an optional port, and nothing after.
    .addCheckConstraint(
      'box_hosts_origin',
      sql`origin glob 'https://?*' and substr(origin, 9) not glob '*[^]a-z0-9.:[-]*'`,
    )
    // One PEM certificate and nothing else: no chain, no key.
    .addCheckConstraint(
      'box_hosts_certificate',
      sql`certificate glob '-----BEGIN CERTIFICATE-----?*-----END CERTIFICATE-----*' and certificate not glob '*-----END CERTIFICATE-----*-----BEGIN*'`,
    )
    // Canonical unpadded base64url of a 1,568-byte ML-KEM-1024 key and a 4,627-byte
    // ML-DSA-87 signature: the length, the alphabet, and a last character with no spare bits.
    .addCheckConstraint(
      'box_hosts_link_key',
      sql`length(link_key) = 2091 and link_key not glob '*[^A-Za-z0-9_-]*' and substr(link_key, 2091) glob '[AEIMQUYcgkosw048]' and length(link_key_signature) = 6170 and link_key_signature not glob '*[^A-Za-z0-9_-]*' and substr(link_key_signature, 6170) glob '[AQgw]'`,
    )
    .execute();

  await db.schema
    .createTable('boxes')
    .addColumn('id', 'text', (column) => column.primaryKey().notNull())
    .addColumn('host_id', 'text', (column) => column.notNull().references('box_hosts.id'))
    // The account whose pools the box takes room in. An erased account leaves
    // the row ownerless rather than gone: the box is queued for removal, and
    // the queue needs its host until the host confirms it destroyed it.
    .addColumn('user_id', 'text', (column) => column.references('users.id').onDelete('set null'))
    .addColumn('size', 'text', (column) =>
      column.notNull().check(sql`size in ('small', 'standard', 'large')`),
    )
    .addColumn('created_at', 'integer', (column) => column.notNull())
    .execute();
  await db.schema.createIndex('boxes_user').on('boxes').column('user_id').execute();

  await db.schema
    .createTable('box_snapshots')
    .addColumn('id', 'text', (column) => column.primaryKey().notNull())
    .addColumn('user_id', 'text', (column) =>
      column.notNull().references('users.id').onDelete('cascade'),
    )
    .addColumn('host_id', 'text', (column) => column.notNull().references('box_hosts.id'))
    .addColumn('name', 'text', (column) => column.notNull())
    // Null while the box host is still saving it; set from its answer.
    .addColumn('box_size', 'text')
    .addColumn('bytes', 'integer', (column) => column.notNull())
    .addColumn('source_box_id', 'text', (column) => column.notNull())
    .addColumn('created_at', 'integer', (column) => column.notNull())
    .addColumn('stored_at', 'integer')
    .addUniqueConstraint('box_snapshots_user_name', ['user_id', 'name'])
    .execute();
  await db.schema
    .createTable('snapshot_removals')
    .addColumn('snapshot_id', 'text', (column) => column.primaryKey().notNull())
    .addColumn('host_id', 'text', (column) => column.notNull().references('box_hosts.id'))
    .addColumn('requested_at', 'integer', (column) => column.notNull())
    .execute();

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
    .addColumn('first_plan', 'text', (column) =>
      column.notNull().check(sql`first_plan in ('pro', 'ultra')`),
    )
    .addColumn('first_billed_at', 'integer')
    .addColumn('period_ends_at', 'integer')
    .addColumn('cancel_at', 'integer')
    .addColumn('ended_at', 'integer')
    .addColumn('boxes_stopped_at', 'integer')
    .addColumn('boxes_since', 'integer')
    .addColumn('paddle_updated_at', 'integer', (column) => column.notNull())
    .execute();
  await db.schema
    .createIndex('subscriptions_ended')
    .on('subscriptions')
    .column('ended_at')
    .where(sql.ref('ended_at'), 'is not', null)
    .execute();
  // The first box an account places under its subscription starts the box
  // use a refund keeps; kept in the insert's own statement, whoever inserts.
  await sql`CREATE TRIGGER subscriptions_boxes_since AFTER INSERT ON boxes
    BEGIN
      UPDATE subscriptions SET boxes_since = coalesce(boxes_since, NEW.created_at)
        WHERE user_id = NEW.user_id;
    END`.execute(db);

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

  await db.schema
    .createTable('connections')
    .addColumn('id', 'text', (column) => column.primaryKey().notNull())
    .addColumn('user_id', 'text', (column) =>
      column.notNull().references('users.id').onDelete('cascade'),
    )
    .addColumn('provider', 'text', (column) =>
      column.notNull().check(sql`provider in ('claude', 'codex')`),
    )
    .addColumn('label', 'text', (column) => column.notNull())
    .addColumn('nonce', 'text', (column) => column.notNull())
    .addColumn('ciphertext', 'text', (column) => column.notNull())
    .addColumn('version', 'integer', (column) => column.notNull())
    .addColumn('active', 'integer', (column) => column.notNull().check(sql`active in (0, 1)`))
    .addColumn('renew_at', 'integer', (column) => column.notNull())
    .addColumn('expires_at', 'integer', (column) => column.notNull())
    .addColumn('renewing_until', 'integer')
    .addColumn('nudged_at', 'integer')
    .addColumn('created_at', 'integer', (column) => column.notNull())
    .addColumn('updated_at', 'integer', (column) => column.notNull())
    .execute();
  await db.schema.createIndex('connections_user').on('connections').column('user_id').execute();
  await db.schema
    .createIndex('connections_active')
    .on('connections')
    .columns(['user_id', 'provider'])
    .unique()
    .where(sql.ref('active'), '=', 1)
    .execute();

  await db.schema
    .createTable('connector_jobs')
    .addColumn('id', 'text', (column) => column.primaryKey().notNull())
    .addColumn('user_id', 'text', (column) =>
      column.notNull().references('users.id').onDelete('cascade'),
    )
    // Accounting only: a host leaving takes its job rows with it.
    .addColumn('host_id', 'text', (column) =>
      column.notNull().references('box_hosts.id').onDelete('cascade'),
    )
    .addColumn('provider', 'text', (column) =>
      column.notNull().check(sql`provider in ('claude', 'codex')`),
    )
    .addColumn('kind', 'text', (column) =>
      column.notNull().check(sql`kind in ('sign-in', 'renew')`),
    )
    .addColumn('created_at', 'integer', (column) => column.notNull())
    // When the browser asked its host to start it: the host's limit on the
    // job's life runs from about then. Null for a reservation never started.
    .addColumn('started_at', 'integer')
    // When the job stopped being live: cancelled, refused by its host, or done.
    .addColumn('ended_at', 'integer')
    .execute();
  await db.schema
    .createIndex('connector_jobs_user')
    .on('connector_jobs')
    .columns(['user_id', 'created_at'])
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
  await db.schema.dropTable('connector_jobs').execute();
  await db.schema.dropTable('connections').execute();
  await db.schema.dropTable('billing_refunds').execute();
  await db.schema.dropTable('subscription_cancellations').execute();
  await db.schema.dropTable('subscriptions').execute();
  await db.schema.dropTable('billing_checkouts').execute();
  await db.schema.dropTable('snapshot_removals').execute();
  await db.schema.dropTable('box_snapshots').execute();
  await db.schema.dropTable('boxes').execute();
  await db.schema.dropTable('box_hosts').execute();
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
