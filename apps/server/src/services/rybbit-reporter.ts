import { createHmac } from 'node:crypto';
import { isIP } from 'node:net';

import { Clock, Context, type Duration, Effect, Layer, Redacted, type Scope } from 'effect';
import type { Kysely } from 'kysely';

import { type RybbitConfig, ServerConfigService } from '../config';
import type { DatabaseSchema } from '../db/types';
import { createLogger, errorLogContext, type Logger, logWithLoggerEffect } from '../logger';
import { trialEndsAt } from './entitlement';
import { infrastructureError } from './errors';

/**
 * The product funnel and each account's plan, reported to Rybbit, the
 * website's analytics, on the website's own site: a page view the site's
 * Cloudflare Worker reports and a sign-up the server reports are steps of one
 * funnel.
 *
 * Nothing here reads the visitor's device. Every fact is one the server already
 * holds: the address and user agent a request arrived with, and what the
 * account did. An account reaches Rybbit only as `userId`, the HMAC of its id
 * under `RYBBIT_USER_KEY`, so Rybbit never holds an account id.
 */

/** Rybbit answers well under a second; a count is abandoned rather than held open. */
const REQUEST_TIMEOUT: Duration.Input = '5 seconds';
/** Rybbit refuses a longer user agent and the event with it. */
const MAX_USER_AGENT_LENGTH = 512;

export type FunnelEvent =
  | 'signup'
  | 'checkout_started'
  | 'purchase'
  | 'machine_linked'
  | 'box_ready';

/** The request a step arrived with: the person's address and user agent, as sent. */
export interface Visitor {
  readonly ip: string;
  readonly userAgent: string | null;
}

/** What Rybbit holds of an account, replaced whole on each write. */
export interface AccountTraits {
  /** `unlimited` for a privileged account, which buys nothing. */
  readonly plan: 'trial' | 'none' | 'pro' | 'ultra' | 'unlimited';
  /** Whether a subscription entitles the account now. */
  readonly paying: boolean;
  /** The account's first month, `YYYY-MM` in UTC: its cohort. */
  readonly registered: string;
}

export interface RybbitReporter {
  /**
   * A new account. Rybbit links the visitor's device of today to the account,
   * so the day's page views before the sign-up are the account's. Returns
   * without waiting for Rybbit; a failure is logged, never retried.
   */
  signedUp(userId: string, visitor: Visitor, traits: AccountTraits): Effect.Effect<void>;
  /**
   * One funnel step. `visitor` is the request's, or null for a step no
   * person's request carried (a payment Paddle reports, a machine linking
   * itself). Returns without waiting for Rybbit.
   */
  step(
    event: FunnelEvent,
    userId: string,
    visitor: Visitor | null,
    properties?: Readonly<Record<string, string>>,
  ): Effect.Effect<void>;
  /** Replaces the account's traits in Rybbit; whether Rybbit took them. */
  setTraits(userId: string, traits: AccountTraits): Effect.Effect<boolean>;
  /** Erases everything Rybbit holds of an account's user; whether Rybbit did. */
  erase(userId: string): Effect.Effect<boolean>;
  /** Whether this deployment reports anything. */
  readonly enabled: boolean;
}

export class RybbitReporterTag extends Context.Service<RybbitReporterTag, RybbitReporter>()(
  'RybbitReporter',
) {}

/** A reporter that reports nothing, for a deployment without Rybbit. */
export const SILENT_RYBBIT_REPORTER: RybbitReporter = {
  signedUp: () => Effect.void,
  step: () => Effect.void,
  setTraits: () => Effect.succeed(true),
  // Nothing reached Rybbit, so nothing is owed.
  erase: () => Effect.succeed(true),
  enabled: false,
};

export const RybbitReporterLive = Layer.effect(
  RybbitReporterTag,
  Effect.gen(function* () {
    const { rybbit, publicOrigin } = yield* ServerConfigService;
    if (rybbit === undefined) return SILENT_RYBBIT_REPORTER;
    // Sends are forked into the layer's scope, so one in flight at shutdown is
    // interrupted with the runtime instead of outliving it.
    const scope = yield* Effect.scope;
    return createRybbitReporter({
      rybbit,
      appHostname: new URL(publicOrigin).hostname,
      logger: createLogger('rybbit-reporter'),
      scope,
      timeout: REQUEST_TIMEOUT,
    });
  }),
);

/** A visitor as Rybbit takes one: an address it parses, a user agent it keeps. */
interface RybbitVisitorFields {
  ip_address?: string;
  user_agent?: string;
}

/** `/api/track`: one custom event of the website's site. */
interface RybbitTrackBody extends RybbitVisitorFields {
  readonly site_id: string;
  readonly type: 'custom_event';
  readonly hostname: string;
  readonly pathname: string;
  readonly event_name: FunnelEvent;
  readonly user_id: string;
  anonymous_id?: string;
  /** Rybbit takes an event's properties as a JSON string. */
  properties?: string;
}

/** `/api/identify`: today's device of the visitor is the user's. */
interface RybbitIdentifyBody extends RybbitVisitorFields {
  readonly site_id: string;
  readonly user_id: string;
  readonly traits: AccountTraits;
}

/** The body of one call to Rybbit; null for a call without one. */
type RybbitBody = RybbitTrackBody | RybbitIdentifyBody | { readonly traits: AccountTraits } | null;

function visitorFields(visitor: Visitor): RybbitVisitorFields {
  const fields: RybbitVisitorFields = {};
  // An address Rybbit cannot parse would refuse the event with it.
  if (isIP(visitor.ip) !== 0) fields.ip_address = visitor.ip;
  if (visitor.userAgent !== null) {
    fields.user_agent = visitor.userAgent.slice(0, MAX_USER_AGENT_LENGTH);
  }
  return fields;
}

export function createRybbitReporter(dependencies: {
  readonly rybbit: RybbitConfig;
  /** The app's hostname, which the server's events name as where they happened. */
  readonly appHostname: string;
  readonly logger: Logger;
  readonly scope: Scope.Scope;
  readonly timeout: Duration.Input;
}): RybbitReporter {
  const { rybbit, appHostname, logger, scope, timeout } = dependencies;
  const key = Redacted.value(rybbit.userKey);
  const rybbitUserId = (userId: string) =>
    createHmac('sha256', key).update(userId, 'utf8').digest('base64url');

  /**
   * One authenticated call. A request without a visitor names no user agent:
   * Rybbit would otherwise take the server's own (`Bun/…`), which it files as a
   * bot's.
   */
  const call = (
    operation: string,
    method: 'POST' | 'PUT' | 'DELETE',
    path: string,
    body: RybbitBody,
  ) =>
    Effect.tryPromise({
      try: async (signal) => {
        const headers = new Headers({
          authorization: `Bearer ${Redacted.value(rybbit.apiKey)}`,
          'user-agent': '',
        });
        if (body !== null) headers.set('content-type', 'application/json');
        const response = await fetch(`${rybbit.host}${path}`, {
          method,
          headers,
          body: body === null ? null : JSON.stringify(body),
          signal,
        });
        // Drained so the connection returns to the pool; nothing in it is used.
        await response.arrayBuffer();
        return response.status;
      },
      catch: infrastructureError('rybbit', operation),
    }).pipe(
      Effect.timeout(timeout),
      Effect.matchEffect({
        onSuccess: (status) =>
          status >= 200 && status < 300
            ? Effect.succeed(true)
            : logWithLoggerEffect(logger, 'warn', 'rybbit_report_failed', {
                operation,
                status,
              }).pipe(Effect.as(false)),
        // No answer at all: refused, reset, or past the timeout.
        onFailure: (error) =>
          logWithLoggerEffect(logger, 'warn', 'rybbit_report_failed', {
            operation,
            status: null,
            ...errorLogContext(error),
          }).pipe(Effect.as(false)),
      }),
    );

  const fork = (effect: Effect.Effect<unknown>) => effect.pipe(Effect.forkIn(scope), Effect.asVoid);

  const track = (
    event: FunnelEvent,
    userId: string,
    visitor: Visitor | null,
    properties: Readonly<Record<string, string>> | undefined,
  ) => {
    const user = rybbitUserId(userId);
    const body: RybbitTrackBody = {
      site_id: rybbit.siteId,
      type: 'custom_event',
      hostname: appHostname,
      pathname: '/',
      event_name: event,
      user_id: user,
      // Without a request of the person's, the account itself is the device.
      ...(visitor === null ? { anonymous_id: user } : visitorFields(visitor)),
    };
    if (properties !== undefined) body.properties = JSON.stringify(properties);
    return call(event, 'POST', '/api/track', body);
  };

  const userPath = (userId: string) =>
    `/api/sites/${encodeURIComponent(rybbit.siteId)}/users/${encodeURIComponent(rybbitUserId(userId))}`;

  return {
    enabled: true,
    signedUp: (userId, visitor, traits) =>
      fork(
        call('identify', 'POST', '/api/identify', {
          site_id: rybbit.siteId,
          user_id: rybbitUserId(userId),
          traits,
          ...visitorFields(visitor),
        }).pipe(Effect.andThen(track('signup', userId, visitor, undefined))),
      ),
    step: (event, userId, visitor, properties) => fork(track(event, userId, visitor, properties)),
    setTraits: (userId, traits) => call('traits', 'PUT', `${userPath(userId)}/traits`, { traits }),
    erase: (userId) => call('erase', 'DELETE', userPath(userId), null),
  };
}

/** `YYYY-MM` of a UTC instant. */
export function cohortMonth(at: number): string {
  return new Date(at).toISOString().slice(0, 7);
}

/** Every account's traits as `syncRybbitAccounts` writes them, or one account's. */
export async function readAccountTraits(
  db: Kysely<DatabaseSchema>,
  now: number,
  only?: string,
): Promise<{ readonly userId: string; readonly traits: AccountTraits }[]> {
  let query = db
    .selectFrom('users')
    .leftJoin('subscriptions', 'subscriptions.user_id', 'users.id')
    .select([
      'users.id as userId',
      'users.created_at as createdAt',
      'users.trial_spent as trialSpent',
      'users.privileged_at as privilegedAt',
      'subscriptions.plan as plan',
      'subscriptions.status as status',
    ])
    .orderBy('users.id');
  if (only !== undefined) query = query.where('users.id', '=', only);
  const rows = await query.execute();
  return rows.flatMap((row) => {
    if (row.userId === null) return [];
    // The statuses that entitle an account, as billing reads them.
    const paying = row.status === 'active' || row.status === 'past_due';
    const plan: AccountTraits['plan'] =
      row.privilegedAt !== null
        ? 'unlimited'
        : paying && (row.plan === 'pro' || row.plan === 'ultra')
          ? row.plan
          : trialEndsAt(row.createdAt, row.trialSpent) > now
            ? 'trial'
            : 'none';
    return [
      {
        userId: row.userId,
        traits: {
          plan,
          paying: paying && plan !== 'unlimited',
          registered: cohortMonth(row.createdAt),
        },
      },
    ];
  });
}

/**
 * A purchase: the funnel step, and the account's traits written at once, so
 * Rybbit counts the account as paying from now rather than from the next sync.
 */
export const reportPurchase = Effect.fn('RybbitReporter.purchase')(function* (
  db: Kysely<DatabaseSchema>,
  reporter: RybbitReporter,
  purchase: { readonly userId: string; readonly plan: string },
) {
  if (!reporter.enabled) return;
  yield* reporter.step('purchase', purchase.userId, null, { plan: purchase.plan });
  const now = yield* Clock.currentTimeMillis;
  const accounts = yield* Effect.tryPromise({
    try: () => readAccountTraits(db, now, purchase.userId),
    catch: infrastructureError('rybbit', 'read-account'),
  });
  for (const account of accounts) yield* reporter.setTraits(account.userId, account.traits);
});

/** How often every account's traits are written again, and the erasure queue drained. */
export const RYBBIT_SYNC_INTERVAL = '1 day';

/**
 * Writes every account's traits to Rybbit, so its user count is the accounts
 * that exist and their plans are today's, then erases the users of erased
 * accounts. A trait Rybbit refused is written again by the next pass; an
 * erasure stays queued until Rybbit has carried it out.
 */
export const syncRybbitAccounts = Effect.fn('RybbitReporter.sync')(function* (
  db: Kysely<DatabaseSchema>,
  reporter: RybbitReporter,
  logger: Logger,
) {
  const query = <A>(operation: string, run: () => Promise<A>) =>
    Effect.tryPromise({ try: run, catch: infrastructureError('rybbit', operation) });

  const queued = yield* query('read-erasures', () =>
    db.selectFrom('rybbit_erasures').select('user_id').execute(),
  );
  let erased = 0;
  for (const { user_id: userId } of queued) {
    if (!(yield* reporter.erase(userId))) continue;
    yield* query('forget-erasure', () =>
      db.deleteFrom('rybbit_erasures').where('user_id', '=', userId).execute(),
    );
    erased += 1;
  }
  if (!reporter.enabled) return;

  const now = yield* Clock.currentTimeMillis;
  const accounts = yield* query('read-accounts', () => readAccountTraits(db, now));
  let refused = 0;
  for (const account of accounts) {
    if (!(yield* reporter.setTraits(account.userId, account.traits))) refused += 1;
  }
  yield* logWithLoggerEffect(logger, 'info', 'rybbit_accounts_synced', {
    accounts: accounts.length,
    refused,
    erased,
  });
});

/** Owes Rybbit the erasure of an account's user, inside the erasure's own transaction. */
export async function queueRybbitErasure(
  db: Kysely<DatabaseSchema>,
  userId: string,
  now: number,
): Promise<void> {
  await db
    .insertInto('rybbit_erasures')
    .values({ user_id: userId, requested_at: now })
    .onConflict((conflict) => conflict.column('user_id').doNothing())
    .execute();
}
