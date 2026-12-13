import { disposableEmailBlocklistSet } from 'disposable-email-domains-js';
import fakefilter from 'fakefilter/dist/json/data.json';
import type { Kysely } from 'kysely';

import type { DatabaseSchema } from '../db/types';

/**
 * Two maintained lists, merged once into one set. `disposable-email-domains`
 * is curated by submission with an allowlist; FakeFilter crawls the services it
 * watches and publishes their new domains daily, which a submitted list reaches
 * late. Both keep major mailboxes and forwarding relays (DuckDuckGo, SimpleLogin,
 * Firefox Relay) off; the larger aggregated lists do not.
 */
const DISPOSABLE_DOMAINS: ReadonlySet<string> = new Set([
  ...disposableEmailBlocklistSet(),
  ...Object.keys(fakefilter.domains),
]);

/** Google documents both domains as one mailbox that ignores dots in the local part. */
const GMAIL_DOMAIN = 'gmail.com';
const GMAIL_ALIAS_DOMAIN = 'googlemail.com';

/**
 * The mailbox an address delivers to, for deciding who may open an account.
 *
 * Drops a `+tag` (RFC 5233 subaddressing) and, on Gmail, the dots and the
 * googlemail alias, so `a.b+x@googlemail.com` and `ab@gmail.com` compare equal.
 * Never used as the account name: `normalizeAccountIdentifier` stays exact, so
 * two people are never merged into one account. Here a wrong merge only refuses
 * a sign-up that looks like a suspended account's address.
 *
 * Takes an address `normalizeAccountIdentifier` already accepted.
 */
export function canonicalMailbox(address: string): string {
  const at = address.lastIndexOf('@');
  const domain = address.slice(at + 1);
  const tagged = address.slice(0, at);
  const plus = tagged.indexOf('+');
  const local = plus > 0 ? tagged.slice(0, plus) : tagged;
  if (domain === GMAIL_DOMAIN || domain === GMAIL_ALIAS_DOMAIN) {
    return `${local.replaceAll('.', '')}@${GMAIL_DOMAIN}`;
  }
  return `${local}@${domain}`;
}

/** Domain separation for `trialMailboxDigest` from every other digest the server keeps. */
const TRIAL_MAILBOX_LABEL = 'merkur-trial-mailbox\0';

/**
 * The digest `trial_mailboxes` records for an account name: SHA-256 of its
 * `canonicalMailbox` (of the name itself on a server whose accounts are
 * usernames), hex. One mailbox has one trial however many addresses reach it,
 * and the digest outlives the account so deleting it and signing up again
 * starts none; the address itself is not kept.
 */
export function trialMailboxDigest(username: string): string {
  const mailbox = username.includes('@') ? canonicalMailbox(username) : username;
  return Bun.CryptoHasher.hash('sha256', `${TRIAL_MAILBOX_LABEL}${mailbox}`, 'hex');
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * When a trial digest is recorded as claimed: the UTC day of `at`, never the
 * moment, so a digest cannot be joined to the account created in that
 * millisecond. Its retention is counted from that day.
 */
export function trialClaimDay(at: number): number {
  return at - (at % DAY_MS);
}

/**
 * Whether the address is at a disposable-mail domain or any subdomain of one.
 * Takes an address `normalizeAccountIdentifier` already accepted.
 */
export function isDisposableAddress(address: string): boolean {
  let domain = address.slice(address.lastIndexOf('@') + 1);
  for (;;) {
    if (DISPOSABLE_DOMAINS.has(domain)) return true;
    const dot = domain.indexOf('.');
    if (dot < 0) return false;
    domain = domain.slice(dot + 1);
  }
}

/**
 * Whether a suspended account's address reaches the same mailbox.
 *
 * Suspension is the ban: an operator sets `users.suspended_at`, and sign-up
 * refuses every address `canonicalMailbox` folds onto one a suspended account
 * names. Suspended accounts are few and the refusal rare,
 * so they are folded here rather than stored folded in a column that would go
 * stale whenever the folding rules change.
 *
 * Takes an address `normalizeAccountIdentifier` already accepted.
 */
export async function suspendedMailboxTaken(
  db: Kysely<DatabaseSchema>,
  address: string,
): Promise<boolean> {
  const mailbox = canonicalMailbox(address);
  const suspended = await db
    .selectFrom('users')
    .select('username')
    .where('suspended_at', 'is not', null)
    .execute();
  return suspended.some((row) => canonicalMailbox(row.username) === mailbox);
}
