import { randomBytes } from 'node:crypto';

import {
  type ConnectionProvider,
  type ConnectionRecord,
  type ConnectionsResponse,
  type ConnectorJobKind,
  type ConnectorJobMessagesResponse,
  type ConnectorJobStartedResponse,
  MAX_CONNECTIONS,
  type SignedSecretsIndex,
  type SecretDelivery,
} from '@merkur/shared/api-schema';
import { Clock, Context, Data, Effect, Layer, Result } from 'effect';
import { type ExpressionBuilder, type Kysely, sql, type Transaction } from 'kysely';

import { DatabaseService } from '../db/client';
import { tryDatabaseTransactionPromise, withDatabaseTransaction } from '../db/transaction';
import type { DatabaseSchema } from '../db/types';
import { type Logger, logWithLoggerEffect } from '../logger';
import {
  BoxHostError,
  type BoxHostService,
  BoxHostServiceTag,
  type BoxHostUnconfiguredError,
} from './box-host-service';
import { publishSecretsChanged } from './browser-session-presence';
import { DaemonControlServiceTag } from './daemon-control-service';
import { holdsPoolsSql, privilegedSql } from './entitlement';
import { type InfrastructureError, infrastructureError } from './errors';
import { PushNotificationServiceTag } from './push-notification-service';
import { RedisServiceTag } from './redis-service';
import {
  isSecretDeliveryError,
  SECRETS_INDEX_COLUMNS,
  type SecretDeliveryError,
  storedSecretsIndex,
  type WritingBrowser,
  writeDeliveries,
  writeSecretsIndex,
} from './secret-deliveries';

/**
 * An account's AI subscription connections (Claude Code, Codex), and the
 * connector jobs that sign in to them and renew them on a box host.
 *
 * The server keeps ciphertext only. A connection record is sealed in the
 * browser under the account's vault key, and only a browser of the account
 * renews it; the account's boxes receive the short-lived part of it through
 * their secret delivery, sealed in the browser to each box, written here in
 * the same transaction as the record. A connector job's messages are sealed
 * between the browser and the box host's certified link key: the server picks
 * the host, keeps the limits, and relays ciphertext it holds no key to.
 *
 * What the server decides is order and admission: a record's `version` moves
 * by one per write, the renewal lease lets one browser renew at a time, one
 * job per account runs at once and twenty a day start, and a host runs no more
 * jobs than it takes.
 */

/** Jobs one account may start in a day. */
export const CONNECTOR_JOBS_PER_DAY = 20;
/** Jobs one box host runs at once: its `CONNECTOR_JOBS_MAX`. */
export const CONNECTOR_JOBS_PER_HOST = 4;
/** The box host destroys a job's container this long after it starts, whatever its state. */
export const CONNECTOR_JOB_LIFETIME_MS = 10 * 60_000;
/** A reserved job starts within this, or never. */
export const CONNECTOR_JOB_START_WINDOW_MS = 60_000;
/**
 * How long after the start was asked for a job may still be running on its
 * host: the host's limit, and room for the request to reach it. The server
 * counts it live that long unless the host confirmed it ended, so an account
 * never holds two at once.
 */
const CONNECTOR_JOB_RUNNING_MS = CONNECTOR_JOB_LIFETIME_MS + 30_000;
/** How long a browser's renewal lease holds a connection. */
export const CONNECTION_LEASE_MS = 2 * 60_000;
/** How long a job's row is kept: the daily limit's window. */
export const CONNECTOR_JOB_RETENTION_MS = 86_400_000;

/** The account's plan holds no pools, and it is not an operator account. */
export class ConnectionsNeedBoxesError extends Data.TaggedError('ConnectionsNeedBoxesError') {}

export class ConnectionNotFoundError extends Data.TaggedError('ConnectionNotFoundError')<{
  readonly connectionId: string;
}> {}

/**
 * The write was based on a version that has moved on, or names an id already
 * taken. The browser reads again and seals again.
 */
export class ConnectionConflictError extends Data.TaggedError('ConnectionConflictError')<{
  readonly reason: 'version' | 'exists';
}> {}

export class ConnectionLimitError extends Data.TaggedError('ConnectionLimitError')<{
  readonly limit: number;
}> {}

/** Another browser holds the renewal lease until `renewingUntil`. */
export class ConnectionRenewingError extends Data.TaggedError('ConnectionRenewingError')<{
  readonly renewingUntil: number;
}> {}

/** No job of the account's has that id, or it is no longer live. */
export class ConnectorJobNotFoundError extends Data.TaggedError('ConnectorJobNotFoundError')<{
  readonly jobId: string;
}> {}

/** The account already has a live job. */
export class ConnectorJobRunningError extends Data.TaggedError('ConnectorJobRunningError') {}

/** The account started as many jobs as a day allows. */
export class ConnectorJobsLimitError extends Data.TaggedError('ConnectorJobsLimitError')<{
  readonly limit: number;
}> {}

/** Every open box host runs as many jobs as it takes. */
export class ConnectorHostsBusyError extends Data.TaggedError('ConnectorHostsBusyError') {}

export type ConnectionWriteError =
  | ConnectionsNeedBoxesError
  | ConnectionNotFoundError
  | ConnectionConflictError
  | ConnectionLimitError
  | SecretDeliveryError
  | InfrastructureError;

type HostError = BoxHostError | BoxHostUnconfiguredError | InfrastructureError;

/** A new connection, sealed. */
export interface ConnectionCreate {
  readonly id: string;
  readonly provider: ConnectionProvider;
  readonly label: string;
  readonly nonce: string;
  readonly ciphertext: string;
  readonly renewAt: number;
  readonly expiresAt: number;
}

/** A connection's next version, sealed: `version` is the one it replaces plus one. */
export interface ConnectionUpdate {
  readonly version: number;
  readonly nonce: string;
  readonly ciphertext: string;
  readonly renewAt: number;
  readonly expiresAt: number;
}

export interface ConnectionsService {
  list(userId: string): Effect.Effect<ConnectionsResponse, InfrastructureError>;
  /**
   * Adds a connection as its provider's active one (the one active before
   * stays, inactive) and writes the deliveries, in one transaction.
   */
  create(
    browser: WritingBrowser,
    connection: ConnectionCreate,
    index: SignedSecretsIndex,
    deliveries: readonly SecretDelivery[],
  ): Effect.Effect<void, ConnectionWriteError>;
  /**
   * Writes the connection's next version, ending any lease, with the secrets
   * index's next version and its deliveries.
   */
  update(
    browser: WritingBrowser,
    connectionId: string,
    connection: ConnectionUpdate,
    index: SignedSecretsIndex,
    deliveries: readonly SecretDelivery[],
  ): Effect.Effect<void, ConnectionWriteError>;
  /** Takes the renewal lease on `version`, when no other browser holds it; answers its end. */
  lease(
    userId: string,
    connectionId: string,
    version: number,
  ): Effect.Effect<
    number,
    | ConnectionsNeedBoxesError
    | ConnectionNotFoundError
    | ConnectionConflictError
    | ConnectionRenewingError
    | InfrastructureError
  >;
  /**
   * Deletes the connection, with the secrets index's next version and the
   * deliveries that clear it from the boxes.
   */
  remove(
    browser: WritingBrowser,
    connectionId: string,
    index: SignedSecretsIndex,
    deliveries: readonly SecretDelivery[],
  ): Effect.Effect<void, ConnectionWriteError>;
  /** Records a job on a box host with room for it, within the account's limits. */
  reserveJob(
    userId: string,
    provider: ConnectionProvider,
    kind: ConnectorJobKind,
  ): Effect.Effect<
    { readonly jobId: string; readonly hostId: string },
    | ConnectionsNeedBoxesError
    | ConnectorJobRunningError
    | ConnectorJobsLimitError
    | ConnectorHostsBusyError
    | InfrastructureError
  >;
  /**
   * Starts the reserved job on its host with the browser's encapsulation to
   * the host's key, answering the host's channel nonce, relayed unchanged.
   */
  startJob(
    userId: string,
    jobId: string,
    ciphertext: string,
  ): Effect.Effect<
    ConnectorJobStartedResponse,
    ConnectorJobNotFoundError | ConnectorHostsBusyError | HostError
  >;
  sendJobMessage(
    userId: string,
    jobId: string,
    sealed: string,
  ): Effect.Effect<void, ConnectorJobNotFoundError | HostError>;
  pollJob(
    userId: string,
    jobId: string,
    after: number,
    waitSeconds: number,
  ): Effect.Effect<ConnectorJobMessagesResponse, ConnectorJobNotFoundError | HostError>;
  cancelJob(
    userId: string,
    jobId: string,
  ): Effect.Effect<void, ConnectorJobNotFoundError | HostError>;
}

export class ConnectionsServiceTag extends Context.Service<
  ConnectionsServiceTag,
  ConnectionsService
>()('ConnectionsService') {}

export const ConnectionsServiceLive = Layer.effect(
  ConnectionsServiceTag,
  Effect.gen(function* () {
    const db = yield* DatabaseService;
    const control = yield* DaemonControlServiceTag;
    const redis = yield* RedisServiceTag;
    return createConnectionsService(db, {
      boxHosts: yield* BoxHostServiceTag,
      deliveriesChanged: (userId) =>
        control.pushSecretsChanged(userId).pipe(
          // The rows are committed; a daemon also reads its delivery when it
          // next registers, so a lost wake delays a delivery, never loses it.
          Effect.ignore({ log: 'Warn', message: 'secret_delivery_wake_failed' }),
        ),
      secretsChanged: (userId) => publishSecretsChanged(redis, userId),
    });
  }),
);

interface Dependencies {
  readonly boxHosts: BoxHostService;
  /** Wakes the account's control connections to send what changed. */
  readonly deliveriesChanged: (userId: string) => Effect.Effect<void>;
  /** Tells the account's browsers to read their secrets and connections again. */
  readonly secretsChanged: (userId: string) => Effect.Effect<void>;
}

/** The columns' checks admit only these; the generated types are plain strings. */
function isProvider(value: string): value is ConnectionProvider {
  return value === 'claude' || value === 'codex';
}

function isJobKind(value: string): value is ConnectorJobKind {
  return value === 'sign-in' || value === 'renew';
}

/** Keeps the domain errors thrown inside a transaction as themselves. */
function domainOrInfrastructure(operation: string) {
  return (cause: unknown) =>
    cause instanceof ConnectionsNeedBoxesError ||
    cause instanceof ConnectionNotFoundError ||
    cause instanceof ConnectionConflictError ||
    cause instanceof ConnectionLimitError ||
    isSecretDeliveryError(cause)
      ? cause
      : infrastructureError('connections', operation)(cause);
}

async function requirePools(trx: Kysely<DatabaseSchema>, userId: string): Promise<void> {
  const row = await trx.selectNoFrom([holdsPoolsSql(userId).as('holds')]).executeTakeFirstOrThrow();
  if (!row.holds) throw new ConnectionsNeedBoxesError();
}

/** Why a write naming `connectionId` at `version` matched no row. */
async function missedWrite(
  trx: Transaction<DatabaseSchema>,
  userId: string,
  connectionId: string,
): Promise<never> {
  const exists = await trx
    .selectFrom('connections')
    .select('id')
    .where('id', '=', connectionId)
    .where('user_id', '=', userId)
    .executeTakeFirst();
  if (exists === undefined) throw new ConnectionNotFoundError({ connectionId });
  throw new ConnectionConflictError({ reason: 'version' });
}

/**
 * A live job: not ended, and either a reservation that may still be started
 * or a started job that may still be running on its host.
 */
function liveJobSql(alias: string, nowMs: number) {
  const started = sql.ref(`${alias}.started_at`);
  return sql<boolean>`(${sql.ref(`${alias}.ended_at`)} IS NULL AND (
    (${started} IS NULL AND ${sql.ref(`${alias}.created_at`)} > ${nowMs - CONNECTOR_JOB_START_WINDOW_MS})
    OR ${started} > ${nowMs - CONNECTOR_JOB_RUNNING_MS}))`;
}

function hasLiveJobSql(userId: string, nowMs: number) {
  return sql<boolean>`EXISTS (SELECT 1 FROM connector_jobs AS own_job
    WHERE own_job.user_id = ${userId} AND ${liveJobSql('own_job', nowMs)})`;
}

/** Whether the account may start another job today: an unlimited account always may. */
function withinDailyJobsSql(userId: string, nowMs: number) {
  return sql<boolean>`(${privilegedSql(userId)} OR (SELECT count(*) FROM connector_jobs AS day_job
    WHERE day_job.user_id = ${userId}
      AND day_job.created_at > ${nowMs - CONNECTOR_JOB_RETENTION_MS}) < ${CONNECTOR_JOBS_PER_DAY})`;
}

function hostLoadSql(hostId: string, nowMs: number) {
  return sql<number>`(SELECT count(*) FROM connector_jobs AS host_job
    WHERE host_job.host_id = ${hostId} AND ${liveJobSql('host_job', nowMs)})`;
}

export function createConnectionsService(
  db: Kysely<DatabaseSchema>,
  dependencies: Dependencies,
): ConnectionsService {
  const { boxHosts } = dependencies;

  const transaction = <A>(
    operation: string,
    work: (trx: Transaction<DatabaseSchema>) => Promise<A>,
  ) =>
    withDatabaseTransaction(db, (trx) =>
      tryDatabaseTransactionPromise({
        try: () => work(trx),
        catch: domainOrInfrastructure(operation),
      }),
    );

  const query = <A>(operation: string, run: () => Promise<A>) =>
    Effect.tryPromise({ try: run, catch: infrastructureError('connections', operation) });

  const requireEntitled = Effect.fnUntraced(function* (userId: string) {
    const row = yield* query('read-pools', () =>
      db.selectNoFrom([holdsPoolsSql(userId).as('holds')]).executeTakeFirstOrThrow(),
    );
    if (!row.holds) return yield* new ConnectionsNeedBoxesError();
  });

  /** The account's job `jobId` and its host, live or not; `null` when it has none. */
  const ownJob = Effect.fnUntraced(function* (userId: string, jobId: string) {
    const job = yield* query('read-job', () =>
      db
        .selectFrom('connector_jobs')
        .select(['host_id', 'provider', 'kind', 'created_at', 'started_at', 'ended_at'])
        .where('id', '=', jobId)
        .where('user_id', '=', userId)
        .executeTakeFirst(),
    );
    if (job === undefined) return yield* new ConnectorJobNotFoundError({ jobId });
    return job;
  });

  const endJob = (jobId: string) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) =>
        query('end-job', () =>
          db
            .updateTable('connector_jobs')
            .set({ ended_at: now })
            .where('id', '=', jobId)
            .where('ended_at', 'is', null)
            .execute(),
        ),
      ),
    );

  /** What the written rows change, told to the daemons and browsers that hold them. */
  const changed = Effect.fnUntraced(function* (
    userId: string,
    deliveries: readonly SecretDelivery[],
  ) {
    if (deliveries.length > 0) yield* dependencies.deliveriesChanged(userId);
    yield* dependencies.secretsChanged(userId);
  });

  return {
    list: Effect.fn('ConnectionsService.list')(function* (userId: string) {
      // Listed to every account: one without pools still holds the records its
      // secrets index names, and a browser reads them to write anything.
      const [rows, account, pools] = yield* query('list', () =>
        Promise.all([
          db
            .selectFrom('connections')
            .select([
              'id',
              'provider',
              'label',
              'version',
              'active',
              'renew_at',
              'expires_at',
              'renewing_until',
              'created_at',
              'nonce',
              'ciphertext',
            ])
            .where('user_id', '=', userId)
            .orderBy('created_at', 'asc')
            .orderBy('id', 'asc')
            .execute(),
          db
            .selectFrom('users')
            .select(SECRETS_INDEX_COLUMNS)
            .where('id', '=', userId)
            .executeTakeFirst(),
          db.selectNoFrom([holdsPoolsSql(userId).as('holds')]).executeTakeFirstOrThrow(),
        ]),
      );
      return {
        available: Boolean(pools.holds),
        index: storedSecretsIndex(account),
        connections: rows.flatMap((row): ConnectionRecord[] => {
          const { provider } = row;
          // The column's check admits only providers; the generated type is wider.
          return isProvider(provider)
            ? [
                {
                  id: row.id,
                  provider,
                  label: row.label,
                  version: row.version,
                  active: row.active === 1,
                  renewAt: row.renew_at,
                  expiresAt: row.expires_at,
                  renewingUntil: row.renewing_until,
                  createdAt: row.created_at,
                  nonce: row.nonce,
                  ciphertext: row.ciphertext,
                },
              ]
            : [];
        }),
      };
    }),

    create: Effect.fn('ConnectionsService.create')(function* (
      browser: WritingBrowser,
      connection: ConnectionCreate,
      index: SignedSecretsIndex,
      deliveries: readonly SecretDelivery[],
    ) {
      const { userId } = browser;
      const now = yield* Clock.currentTimeMillis;
      yield* transaction('create', async (trx) => {
        await requirePools(trx, userId);
        const epoch = await writeSecretsIndex(trx, browser, index, now);
        const held = await trx
          .selectFrom('connections')
          .select(({ fn }) => fn.countAll<number>().as('count'))
          .where('user_id', '=', userId)
          .executeTakeFirstOrThrow();
        if (Number(held.count) >= MAX_CONNECTIONS) {
          throw new ConnectionLimitError({ limit: MAX_CONNECTIONS });
        }
        const taken = await trx
          .selectFrom('connections')
          .select('id')
          .where('id', '=', connection.id)
          .executeTakeFirst();
        if (taken !== undefined) throw new ConnectionConflictError({ reason: 'exists' });
        await trx
          .updateTable('connections')
          .set({ active: 0, updated_at: now })
          .where('user_id', '=', userId)
          .where('provider', '=', connection.provider)
          .where('active', '=', 1)
          .execute();
        await trx
          .insertInto('connections')
          .values({
            id: connection.id,
            user_id: userId,
            provider: connection.provider,
            label: connection.label,
            nonce: connection.nonce,
            ciphertext: connection.ciphertext,
            version: 1,
            active: 1,
            renew_at: connection.renewAt,
            expires_at: connection.expiresAt,
            renewing_until: null,
            nudged_at: null,
            created_at: now,
            updated_at: now,
          })
          .execute();
        await writeDeliveries(trx, browser, deliveries, epoch, now);
      });
      yield* changed(userId, deliveries);
    }),

    update: Effect.fn('ConnectionsService.update')(function* (
      browser: WritingBrowser,
      connectionId: string,
      connection: ConnectionUpdate,
      index: SignedSecretsIndex,
      deliveries: readonly SecretDelivery[],
    ) {
      const { userId } = browser;
      const now = yield* Clock.currentTimeMillis;
      yield* transaction('update', async (trx) => {
        await requirePools(trx, userId);
        const epoch = await writeSecretsIndex(trx, browser, index, now);
        const written = await trx
          .updateTable('connections')
          .set({
            version: connection.version,
            nonce: connection.nonce,
            ciphertext: connection.ciphertext,
            renew_at: connection.renewAt,
            expires_at: connection.expiresAt,
            renewing_until: null,
            updated_at: now,
          })
          .where('id', '=', connectionId)
          .where('user_id', '=', userId)
          .where('version', '=', connection.version - 1)
          .executeTakeFirst();
        if (Number(written.numUpdatedRows) !== 1) await missedWrite(trx, userId, connectionId);
        await writeDeliveries(trx, browser, deliveries, epoch, now);
      });
      yield* changed(userId, deliveries);
    }),

    lease: Effect.fn('ConnectionsService.lease')(function* (
      userId: string,
      connectionId: string,
      version: number,
    ) {
      yield* requireEntitled(userId);
      const now = yield* Clock.currentTimeMillis;
      const renewingUntil = now + CONNECTION_LEASE_MS;
      const taken = yield* query('lease', () =>
        db
          .updateTable('connections')
          .set({ renewing_until: renewingUntil })
          .where('id', '=', connectionId)
          .where('user_id', '=', userId)
          .where('version', '=', version)
          .where((eb) => eb.or([eb('renewing_until', 'is', null), eb('renewing_until', '<=', now)]))
          .executeTakeFirst(),
      );
      if (Number(taken.numUpdatedRows) === 1) return renewingUntil;
      const row = yield* query('read-lease', () =>
        db
          .selectFrom('connections')
          .select(['version', 'renewing_until'])
          .where('id', '=', connectionId)
          .where('user_id', '=', userId)
          .executeTakeFirst(),
      );
      if (row === undefined) return yield* new ConnectionNotFoundError({ connectionId });
      if (row.version !== version) return yield* new ConnectionConflictError({ reason: 'version' });
      return yield* new ConnectionRenewingError({ renewingUntil: row.renewing_until ?? now });
    }),

    remove: Effect.fn('ConnectionsService.remove')(function* (
      browser: WritingBrowser,
      connectionId: string,
      index: SignedSecretsIndex,
      deliveries: readonly SecretDelivery[],
    ) {
      const { userId } = browser;
      const now = yield* Clock.currentTimeMillis;
      yield* transaction('remove', async (trx) => {
        const epoch = await writeSecretsIndex(trx, browser, index, now);
        const removed = await trx
          .deleteFrom('connections')
          .where('id', '=', connectionId)
          .where('user_id', '=', userId)
          .executeTakeFirst();
        if (Number(removed.numDeletedRows) !== 1) {
          throw new ConnectionNotFoundError({ connectionId });
        }
        await writeDeliveries(trx, browser, deliveries, epoch, now);
      });
      yield* changed(userId, deliveries);
    }),

    reserveJob: Effect.fn('ConnectionsService.reserveJob')(function* (
      userId: string,
      provider: ConnectionProvider,
      kind: ConnectorJobKind,
    ) {
      const now = yield* Clock.currentTimeMillis;
      /**
       * The account-level refusal, if any: entitlement, a live job, the daily
       * limit, which an unlimited account (`users.privileged_at`) does not have.
       */
      const refusal = Effect.fnUntraced(function* () {
        const row = yield* query('read-admission', () =>
          db
            .selectNoFrom([
              holdsPoolsSql(userId).as('holds'),
              hasLiveJobSql(userId, now).as('running'),
              withinDailyJobsSql(userId, now).as('within'),
            ])
            .executeTakeFirstOrThrow(),
        );
        if (!row.holds) return new ConnectionsNeedBoxesError();
        if (row.running) return new ConnectorJobRunningError();
        if (!row.within) {
          return new ConnectorJobsLimitError({ limit: CONNECTOR_JOBS_PER_DAY });
        }
        return null;
      });

      const first = yield* refusal();
      if (first !== null) return yield* first;
      const jobId = randomBytes(16).toString('hex');
      for (const hostId of yield* boxHosts.openHostIds()) {
        // Every limit is checked again in the insert that would exceed it, so
        // two reservations racing at a limit cannot both pass.
        const inserted = yield* query('reserve', () =>
          db
            .insertInto('connector_jobs')
            .columns(['id', 'user_id', 'host_id', 'provider', 'kind', 'created_at'])
            .expression(
              db
                .selectNoFrom([
                  sql.val(jobId).as('id'),
                  sql.val(userId).as('user_id'),
                  sql.val(hostId).as('host_id'),
                  sql.val(provider).as('provider'),
                  sql.val(kind).as('kind'),
                  sql.val(now).as('created_at'),
                ])
                .where(holdsPoolsSql(userId))
                .where(sql<boolean>`NOT ${hasLiveJobSql(userId, now)}`)
                .where(withinDailyJobsSql(userId, now))
                .where(sql<boolean>`${hostLoadSql(hostId, now)} < ${CONNECTOR_JOBS_PER_HOST}`),
            )
            .executeTakeFirst(),
        );
        if (Number(inserted.numInsertedOrUpdatedRows ?? 0) === 1) return { jobId, hostId };
        const raced = yield* refusal();
        if (raced !== null) return yield* raced;
      }
      return yield* new ConnectorHostsBusyError();
    }),

    startJob: Effect.fn('ConnectionsService.startJob')(function* (
      userId: string,
      jobId: string,
      ciphertext: string,
    ) {
      const job = yield* ownJob(userId, jobId);
      const { provider, kind } = job;
      const now = yield* Clock.currentTimeMillis;
      if (!isProvider(provider) || !isJobKind(kind)) {
        return yield* new ConnectorJobNotFoundError({ jobId });
      }
      // Marked before the host is asked, in one write that also checks the
      // job is unstarted, not ended and inside its window: from here the host
      // may be running it, and only one start ever reaches the host.
      const marked = yield* query('mark-started', () =>
        db
          .updateTable('connector_jobs')
          .set({ started_at: now })
          .where('id', '=', jobId)
          .where('user_id', '=', userId)
          .where('started_at', 'is', null)
          .where('ended_at', 'is', null)
          .where('created_at', '>', now - CONNECTOR_JOB_START_WINDOW_MS)
          .executeTakeFirst(),
      );
      if (Number(marked.numUpdatedRows) !== 1) {
        return yield* job.started_at !== null && job.ended_at === null
          ? new BoxHostError({
              operation: 'startConnectorJob',
              message: 'connector_job_exists',
              status: 409,
            })
          : new ConnectorJobNotFoundError({ jobId });
      }
      const started = yield* Effect.result(
        boxHosts.startConnectorJob(job.host_id, { jobId, provider, kind, ciphertext }),
      );
      if (Result.isSuccess(started)) return { hostNonce: started.success };
      const error = started.failure;
      // A start sent twice: the host has the job, which stays live.
      if (error instanceof BoxHostError && error.message === 'connector_job_exists') {
        return yield* error;
      }
      // A host with no room never started it: it is over at once.
      if (error instanceof BoxHostError && error.message === 'connector_capacity') {
        yield* endJob(jobId);
        return yield* new ConnectorHostsBusyError();
      }
      // Otherwise the host may have started it: it is told to stop, and the
      // job ends only once the host confirms, else when its time runs out.
      yield* boxHosts
        .cancelConnectorJob(job.host_id, jobId)
        .pipe(
          Effect.andThen(endJob(jobId)),
          Effect.ignore({ log: 'Warn', message: 'connector_job_cancel_failed' }),
        );
      return yield* error;
    }),

    sendJobMessage: Effect.fn('ConnectionsService.sendJobMessage')(function* (
      userId: string,
      jobId: string,
      sealed: string,
    ) {
      const job = yield* ownJob(userId, jobId);
      yield* boxHosts.sendConnectorMessage(job.host_id, jobId, sealed);
    }),

    pollJob: Effect.fn('ConnectionsService.pollJob')(function* (
      userId: string,
      jobId: string,
      after: number,
      waitSeconds: number,
    ) {
      const job = yield* ownJob(userId, jobId);
      const answer = yield* boxHosts.pollConnectorMessages(job.host_id, jobId, after, waitSeconds);
      if (answer.done) yield* endJob(jobId);
      return answer;
    }),

    cancelJob: Effect.fn('ConnectionsService.cancelJob')(function* (userId: string, jobId: string) {
      const job = yield* ownJob(userId, jobId);
      // Ended once the host confirms; a cancel it never answered leaves the
      // job live until its time runs out.
      yield* boxHosts.cancelConnectorJob(job.host_id, jobId);
      yield* endJob(jobId);
    }),
  };
}

/**
 * Connection upkeep, one pass: a push asking the account to open Merkur for
 * each active connection whose renewal came due and has not been asked about
 * since, and the connector job rows past the daily limit's window.
 *
 * A nudge is claimed in the row (`nudged_at`) before it is sent, so two
 * servers never both send it; a browser's renewal moves `renew_at` on, which
 * makes the next one due.
 */
export function maintainConnectionsEffect(
  logger: Logger,
): Effect.Effect<void, InfrastructureError, DatabaseService | PushNotificationServiceTag> {
  return Effect.gen(function* () {
    const db = yield* DatabaseService;
    const push = yield* PushNotificationServiceTag;
    const now = yield* Clock.currentTimeMillis;
    const query = <A>(operation: string, run: () => Promise<A>) =>
      Effect.tryPromise({ try: run, catch: infrastructureError('connections', operation) });

    yield* query('sweep-jobs', () =>
      db
        .deleteFrom('connector_jobs')
        .where('created_at', '<=', now - CONNECTOR_JOB_RETENTION_MS)
        .execute(),
    );

    // Two notices per renewal cycle at most: one when renewal comes due, and
    // one when the connection expires unrenewed. `nudged_at` says which have
    // gone: earlier than `renew_at` (or none) means the reminder is owed, and
    // earlier than `expires_at` once that has passed means the expiry notice
    // is. A renewal moves both times on, which starts the next cycle.
    const owed = (eb: ExpressionBuilder<DatabaseSchema, 'connections'>) =>
      eb.or([
        eb.and([
          eb('renew_at', '<', now),
          eb.or([eb('nudged_at', 'is', null), eb('nudged_at', '<', eb.ref('renew_at'))]),
        ]),
        eb.and([
          eb('expires_at', '<', now),
          eb.or([eb('nudged_at', 'is', null), eb('nudged_at', '<', eb.ref('expires_at'))]),
        ]),
      ]);
    const due = yield* query('read-due', () =>
      db
        .selectFrom('connections')
        .select(['id', 'user_id', 'provider', 'expires_at'])
        .where('active', '=', 1)
        .where(owed)
        .execute(),
    );
    for (const connection of due) {
      if (!isProvider(connection.provider)) continue;
      const claimed = yield* query('claim-nudge', () =>
        db
          .updateTable('connections')
          .set({ nudged_at: now })
          .where('id', '=', connection.id)
          .where('active', '=', 1)
          .where(owed)
          .executeTakeFirst(),
      );
      if (Number(claimed.numUpdatedRows) !== 1) continue;
      // Past expiry the reminder is moot: only the expiry notice is sent.
      const state = connection.expires_at < now ? 'expired' : 'due';
      yield* push.notifyConnectionRenewal({
        userId: connection.user_id,
        provider: connection.provider,
        state,
        expiresAt: connection.expires_at,
      });
      yield* logWithLoggerEffect(logger, 'info', 'connection_renewal_nudged', {
        userId: connection.user_id,
        provider: connection.provider,
        state,
      });
    }
  });
}
