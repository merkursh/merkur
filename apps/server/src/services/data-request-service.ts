import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import type { AccountExport, DataExportItem, DataRequestStatus } from '@merkur/shared/api-schema';
import { Clock, Context, Data, DateTime, Effect, Layer, Redacted, Result } from 'effect';
import type { Kysely } from 'kysely';

import { ServerConfigService } from '../config';
import { DatabaseService } from '../db/client';
import type { DatabaseSchema } from '../db/types';
import { type Logger, logWithLoggerEffect } from '../logger';
import { type BillingService, BillingServiceTag } from './billing-service';
import {
  type BoxHostError,
  type BoxHostService,
  BoxHostServiceTag,
  type BoxHostUnconfiguredError,
} from './box-host-service';
import { keepSnapshot } from './box-snapshot-service';
import {
  heldSql,
  INFEASIBLE_TRANSITION_MS,
  queueExportRemovals,
  RETRIEVAL_MS,
  TRANSITION_MS,
} from './data-hold';
import { type InfrastructureError, infrastructureError } from './errors';

/**
 * An account taking its data elsewhere: the EU Data Act's switching
 * (Art. 23-25), for the hosted boxes Merkur runs.
 *
 * A request is taken only while the account's plan runs: the contract is what
 * a switch moves away from. It holds the account's data (`data-hold.ts`) and
 * starts its transitional period, at most 30 days. Maintenance saves each
 * box's disk as a final snapshot and prepares every snapshot as a compressed
 * disk image on its host, without starting any VM; each can be downloaded once
 * it is ready. The owner may extend the transition once, to any later date
 * they choose (Art. 25(5)); an operator who finds 30 days technically
 * infeasible sets an alternative of at most 7 months and the owner is told why
 * (`apps/server/scripts/data-request-infeasible.ts`, Art. 25(4)).
 *
 * The service continues through the transition exactly as the plan pays for
 * it, so the transition ends at its deadline, when the owner says they have
 * everything (which also ends the plan with its paid period: the contract ends
 * with a completed switch), or when the plan ends, whichever comes first. The
 * 30-day retrieval period follows. Once every export is ready, an ended plan's
 * boxes and snapshots are deleted as any ended plan's are
 * (`billing-lapse.ts`), and only the exports remain until retrieval ends. Then
 * they and the snapshots made for them are deleted, the plan ends with its
 * paid period if it has not already, and the request closes. Deleting the
 * account during a transfer is the owner's instruction to erase it all sooner:
 * the purge reads it (`auth-service.ts`).
 *
 * Nothing here charges anything or gives anything.
 */

export type DataRequestErrorCode =
  /** No plan runs: there is no contract to switch away from. */
  | 'no_plan'
  | 'not_requested'
  | 'already_requested'
  | 'extension_used'
  | 'extension_invalid'
  | 'transition_over';

export class DataRequestError extends Data.TaggedError('DataRequestError')<{
  readonly code: DataRequestErrorCode;
}> {}

/** An export that is not the account's, not ready, or a ticket that does not open it. */
export class DataExportNotFoundError extends Data.TaggedError('DataExportNotFoundError')<{
  readonly exportId: string;
}> {}

/** How long a download ticket opens its file. A broken download asks for a fresh one. */
const TICKET_MS = 10 * 60 * 1_000;

/**
 * After this long without every export ready, the operator is alerted: in
 * time to send the Art. 25(4) notice within its 14 working days.
 */
const OVERDUE_MS = 5 * 86_400_000;

export interface DataRequestService {
  status(userId: string): Effect.Effect<DataRequestStatus, InfrastructureError>;
  /** Starts a transfer while the account's plan runs: holds the data. */
  request(userId: string): Effect.Effect<DataRequestStatus, InfrastructureError | DataRequestError>;
  /** Extends the transition, once, to any later date the owner chooses. */
  extend(
    userId: string,
    until: number,
  ): Effect.Effect<DataRequestStatus, InfrastructureError | DataRequestError>;
  /**
   * The owner has what they need: the transition and the contract end, the
   * plan with its paid period, and the retrieval period starts if it has not.
   */
  complete(userId: string): Effect.Effect<void, InfrastructureError | DataRequestError>;
  /** A short-lived ticket a plain link downloads one ready export with. */
  ticket(
    userId: string,
    exportId: string,
  ): Effect.Effect<string, InfrastructureError | DataExportNotFoundError>;
  /** The export's bytes, whole or one range, from its host, for a valid ticket. */
  download(
    exportId: string,
    ticket: string,
    range: string | null,
  ): Effect.Effect<
    { readonly response: Response; readonly name: string },
    InfrastructureError | DataExportNotFoundError | BoxHostError | BoxHostUnconfiguredError
  >;
  /** Everything the account holds besides box disks, as one document. */
  accountExport(userId: string): Effect.Effect<AccountExport, InfrastructureError>;
}

export class DataRequestServiceTag extends Context.Service<
  DataRequestServiceTag,
  DataRequestService
>()('DataRequestService') {}

export const DataRequestServiceLive = Layer.effect(
  DataRequestServiceTag,
  Effect.gen(function* () {
    const config = yield* ServerConfigService;
    const billing = yield* BillingServiceTag;
    return createDataRequestService(yield* DatabaseService, yield* BoxHostServiceTag, {
      ticketKey: Redacted.value(config.tokenHmacSecret),
      endPlan: (userId) => billing.cancelAtPeriodEnd(userId),
    });
  }),
);

interface Options {
  readonly ticketKey: string;
  /** Ends the account's plan with its paid period: a completed switch ends the contract. */
  readonly endPlan: (userId: string) => Effect.Effect<void, unknown>;
}

function ticketMac(key: string, userId: string, exportId: string, expires: number): Buffer {
  return createHmac('sha512', key)
    .update(`merkur-data-export-ticket\0${userId}\0${exportId}\0${expires}`)
    .digest();
}

/** `<expires>.<user>.<mac>`: bound to one account, one export and a deadline. */
export function issueTicket(key: string, userId: string, exportId: string, now: number): string {
  const expires = now + TICKET_MS;
  const mac = ticketMac(key, userId, exportId, expires).toString('base64url');
  return `${expires}.${Buffer.from(userId).toString('base64url')}.${mac}`;
}

/** The account a ticket opens `exportId` for, or null for one forged, for another export or expired. */
export function readTicket(
  key: string,
  exportId: string,
  ticket: string,
  now: number,
): string | null {
  const [expiresText = '', user = '', mac = ''] = ticket.split('.');
  const expires = Number(expiresText);
  if (!/^\d{1,15}$/.test(expiresText) || expires <= now) return null;
  const userId = Buffer.from(user, 'base64url').toString();
  const expected = ticketMac(key, userId, exportId, expires);
  const given = Buffer.from(mac, 'base64url');
  return given.length === expected.length && timingSafeEqual(given, expected) ? userId : null;
}

const newExportId = () => randomBytes(20).toString('hex').slice(0, 32);

export function createDataRequestService(
  db: Kysely<DatabaseSchema>,
  boxHost: BoxHostService,
  options: Options,
): DataRequestService {
  const query = <A>(operation: string, run: () => Promise<A>) =>
    Effect.tryPromise({ try: run, catch: infrastructureError('data-request', operation) });

  const readRequest = (userId: string) =>
    query('read', () =>
      db
        .selectFrom('users')
        .select([
          'data_requested_at',
          'transition_ends_at',
          'transition_extended',
          'transition_infeasible_reason',
          'retrieval_ends_at',
          'switch_completed_at',
        ])
        .where('id', '=', userId)
        .executeTakeFirstOrThrow(),
    );

  const status = Effect.fn('DataRequestService.status')(function* (userId: string) {
    const row = yield* readRequest(userId);
    // Read from the exports alone: an ended plan's snapshots are deleted once
    // their exports are ready, and the exports stay until retrieval ends.
    const exports = yield* query('read-exports', () =>
      db
        .selectFrom('data_exports')
        .select([
          'id',
          'snapshot_id as snapshotId',
          'name',
          'bytes',
          'ready_at as readyAt',
          'failed',
        ])
        .where('user_id', '=', userId)
        .orderBy('requested_at')
        .orderBy('name')
        .execute(),
    );
    const items: DataExportItem[] = exports.map((item) => ({
      exportId: item.id,
      snapshotId: item.snapshotId,
      name: item.name,
      state: item.readyAt !== null ? 'ready' : item.failed !== null ? 'retrying' : 'preparing',
      bytes: item.bytes,
    }));
    return {
      requestedAt: row.data_requested_at,
      transitionEndsAt: row.transition_ends_at,
      transitionExtended: row.transition_extended === 1,
      infeasibleReason: row.transition_infeasible_reason,
      retrievalEndsAt: row.retrieval_ends_at,
      completedAt: row.switch_completed_at,
      items,
    } satisfies DataRequestStatus;
  });

  return {
    status,

    request: Effect.fn('DataRequestService.request')(function* (userId: string) {
      const now = yield* Clock.currentTimeMillis;
      const started = yield* query('request', () =>
        db
          .updateTable('users')
          .set({
            data_requested_at: now,
            transition_ends_at: now + TRANSITION_MS,
            transition_extended: 0,
            transition_infeasible_reason: null,
            retrieval_ends_at: null,
            switch_completed_at: null,
            erasure_confirmed_at: null,
          })
          .where('id', '=', userId)
          .where('data_requested_at', 'is', null)
          // A pending deletion leaves no session to ask with; a request that
          // raced the deletion's revocation must not call off what the root
          // key signed. Only a sign-in does that.
          .where('deletion_scheduled_at', 'is', null)
          // Checked in the statement that opens it: a plan Paddle ends
          // meanwhile has `ended_at` set by then, and the request is refused.
          .where(({ exists, selectFrom }) =>
            exists(
              selectFrom('subscriptions')
                .select('subscriptions.user_id')
                .where('subscriptions.user_id', '=', userId)
                .where('subscriptions.ended_at', 'is', null),
            ),
          )
          .executeTakeFirst(),
      );
      if (Number(started.numUpdatedRows) !== 1) {
        const row = yield* readRequest(userId);
        const plan = yield* query('read-plan', () =>
          db
            .selectFrom('subscriptions')
            .select('ended_at')
            .where('user_id', '=', userId)
            .executeTakeFirst(),
        );
        return yield* new DataRequestError({
          code:
            row.data_requested_at === null && (plan === undefined || plan.ended_at !== null)
              ? 'no_plan'
              : 'already_requested',
        });
      }
      return yield* status(userId);
    }),

    extend: Effect.fn('DataRequestService.extend')(function* (userId: string, until: number) {
      const now = yield* Clock.currentTimeMillis;
      const row = yield* readRequest(userId);
      if (row.data_requested_at === null || row.transition_ends_at === null) {
        return yield* new DataRequestError({ code: 'not_requested' });
      }
      if (row.retrieval_ends_at !== null || row.transition_ends_at <= now) {
        return yield* new DataRequestError({ code: 'transition_over' });
      }
      if (row.transition_extended === 1)
        return yield* new DataRequestError({ code: 'extension_used' });
      // Any later date: the Act leaves the period to the owner (Art. 25(5)),
      // and the service goes on only as the plan pays for it.
      if (until <= Math.max(now, row.transition_ends_at)) {
        return yield* new DataRequestError({ code: 'extension_invalid' });
      }
      yield* query('extend', () =>
        db
          .updateTable('users')
          .set({ transition_ends_at: until, transition_extended: 1 })
          .where('id', '=', userId)
          .where('transition_extended', '=', 0)
          .execute(),
      );
      return yield* status(userId);
    }),

    complete: Effect.fn('DataRequestService.complete')(function* (userId: string) {
      const row = yield* readRequest(userId);
      if (row.data_requested_at === null) {
        return yield* new DataRequestError({ code: 'not_requested' });
      }
      if (row.switch_completed_at !== null) return;
      // The contract ends with the completed switch: the plan first, so a
      // refusal leaves nothing recorded and the owner asks again.
      yield* options
        .endPlan(userId)
        .pipe(Effect.mapError(infrastructureError('data-request', 'end-plan')));
      const now = yield* Clock.currentTimeMillis;
      // The transition ends now unless it already has; the retrieval period
      // starts once every file is ready (`advanceTransition`).
      yield* query('complete', () =>
        db
          .updateTable('users')
          .set((eb) => ({
            switch_completed_at: now,
            transition_ends_at: eb
              .case()
              .when('transition_ends_at', '>', now)
              .then(now)
              .else(eb.ref('transition_ends_at'))
              .end(),
          }))
          .where('id', '=', userId)
          .where('data_requested_at', 'is not', null)
          .where('switch_completed_at', 'is', null)
          .execute(),
      );
    }),

    ticket: Effect.fn('DataRequestService.ticket')(function* (userId: string, exportId: string) {
      const row = yield* query('read-export', () =>
        db
          .selectFrom('data_exports')
          .select('ready_at')
          .where('id', '=', exportId)
          .where('user_id', '=', userId)
          .executeTakeFirst(),
      );
      if (row?.ready_at == null) return yield* new DataExportNotFoundError({ exportId });
      return issueTicket(options.ticketKey, userId, exportId, yield* Clock.currentTimeMillis);
    }),

    download: Effect.fn('DataRequestService.download')(function* (
      exportId: string,
      ticket: string,
      range: string | null,
    ) {
      const userId = readTicket(
        options.ticketKey,
        exportId,
        ticket,
        yield* Clock.currentTimeMillis,
      );
      if (userId === null) return yield* new DataExportNotFoundError({ exportId });
      const row = yield* query('read-download', () =>
        db
          .selectFrom('data_exports')
          .select(['host_id as hostId', 'name', 'ready_at'])
          .where('id', '=', exportId)
          .where('user_id', '=', userId)
          .executeTakeFirst(),
      );
      if (row?.ready_at == null) return yield* new DataExportNotFoundError({ exportId });
      const response = yield* boxHost.downloadExport(row.hostId, exportId, range);
      return { response, name: row.name };
    }),

    accountExport: Effect.fn('DataRequestService.accountExport')(function* (userId: string) {
      const [user, machines, boxes, snapshots, keyboard, subscription, profiles] = yield* query(
        'account-export',
        () =>
          Promise.all([
            db
              .selectFrom('users')
              .select(['username', 'created_at', 'last_sign_in_at', 'telemetry_consent'])
              .where('id', '=', userId)
              .executeTakeFirstOrThrow(),
            db
              .selectFrom('daemons')
              .select(['name', 'platform', 'version', 'last_seen', 'box_id'])
              .where('user_id', '=', userId)
              .orderBy('name')
              .execute(),
            db
              .selectFrom('boxes')
              .select(['id', 'size', 'created_at'])
              .where('user_id', '=', userId)
              .orderBy('created_at')
              .execute(),
            db
              .selectFrom('box_snapshots')
              .select(['id', 'name', 'box_size', 'bytes', 'created_at', 'final'])
              .where('user_id', '=', userId)
              .where('box_size', 'is not', null)
              .orderBy('created_at')
              .execute(),
            db
              .selectFrom('keyboard_settings')
              .select('settings_json')
              .where('user_id', '=', userId)
              .executeTakeFirst(),
            db
              .selectFrom('subscriptions')
              .select([
                'plan',
                'status',
                'currency',
                'extra_machines',
                'extra_quarters',
                'first_billed_at',
                'period_ends_at',
                'ended_at',
              ])
              .where('user_id', '=', userId)
              .executeTakeFirst(),
            db
              .selectFrom('secret_profiles')
              .select(['id', 'created_at', 'updated_at'])
              .where('user_id', '=', userId)
              .execute(),
          ]),
      );
      return {
        account: {
          username: user.username,
          createdAt: user.created_at,
          lastSignInAt: user.last_sign_in_at,
          performanceReports: user.telemetry_consent === 1,
        },
        machines: machines.map((machine) => ({
          name: machine.name,
          platform: machine.platform,
          version: machine.version,
          lastSeen: machine.last_seen,
          hostedBox: machine.box_id,
        })),
        boxes: boxes.map((box) => ({ id: box.id, size: box.size, createdAt: box.created_at })),
        snapshots: snapshots.map((snapshot) => ({
          id: snapshot.id,
          name: snapshot.name,
          size: snapshot.box_size ?? '',
          bytes: snapshot.bytes,
          createdAt: snapshot.created_at,
          final: snapshot.final === 1,
        })),
        keyboardSettings: keyboard?.settings_json ?? null,
        plan:
          subscription === undefined
            ? null
            : {
                plan: subscription.plan,
                status: subscription.status,
                currency: subscription.currency,
                extraMachines: subscription.extra_machines,
                extraQuarters: subscription.extra_quarters,
                firstBilledAt: subscription.first_billed_at,
                periodEndsAt: subscription.period_ends_at,
                endedAt: subscription.ended_at,
              },
        // Sealed to the account's keys in the browser: their contents are in
        // the browser's own export, never here.
        secretProfiles: profiles.map((profile) => ({
          id: profile.id,
          createdAt: profile.created_at,
          updatedAt: profile.updated_at,
        })),
        invoices: 'Invoices and payment records are kept by Paddle: paddle.net',
      } satisfies AccountExport;
    }),
  };
}

/**
 * One pass over every open transfer. For each account still held: each box's
 * disk saved as a final snapshot once, each stored snapshot started as an
 * export and followed to ready, the operator alerted for any that is overdue,
 * and the transition closed at its deadline. For each whose hold has ended: its
 * exports and the snapshots made for them owed their deletion, its plan ended
 * with its paid period, and the request closed. Then every export owed its
 * deletion is deleted on its host.
 */
export function maintainDataRequestsEffect(
  logger: Logger,
): Effect.Effect<
  void,
  InfrastructureError,
  DatabaseService | BoxHostServiceTag | BillingServiceTag
> {
  return Effect.gen(function* () {
    const pass: RequestPass = {
      db: yield* DatabaseService,
      boxHost: yield* BoxHostServiceTag,
      billing: yield* BillingServiceTag,
      logger,
      now: yield* Clock.currentTimeMillis,
    };
    const open = yield* passQuery('list-open', () =>
      pass.db
        .selectFrom('users')
        .leftJoin('subscriptions', 'subscriptions.user_id', 'users.id')
        .select([
          'users.id',
          'users.data_requested_at as requestedAt',
          'users.transition_ends_at as transitionEndsAt',
          'users.retrieval_ends_at as retrievalEndsAt',
          'subscriptions.ended_at as planEndedAt',
        ])
        .where('users.data_requested_at', 'is not', null)
        .select((eb) => heldSql(eb.ref('users.id'), pass.now).as('held'))
        .execute(),
    );
    for (const request of open) {
      const userId = request.id;
      const requestedAt = request.requestedAt;
      if (userId === null || requestedAt === null) continue;
      if (!request.held) {
        yield* closeRequest(pass, userId);
        continue;
      }
      const unsaved = yield* saveBoxes(pass, userId, requestedAt);
      const ready = (yield* prepareExports(pass, userId)) && unsaved === 0;
      yield* advanceTransition(pass, { ...request, id: userId, requestedAt }, ready);
    }
    yield* drainExportRemovals(pass);
  });
}

/** What one maintenance pass works with. */
interface RequestPass {
  readonly db: Kysely<DatabaseSchema>;
  readonly boxHost: BoxHostService;
  readonly billing: Pick<BillingService, 'cancelAtPeriodEnd'>;
  readonly logger: Logger;
  readonly now: number;
}

const passQuery = <A>(operation: string, run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: infrastructureError('data-request', operation) });

/**
 * The retrieval period ended: the files go at once, whatever Paddle answers,
 * and the snapshots made for them expire (`billing-lapse.ts`). Then the plan
 * ends with its paid period, and the request closes. A plan Paddle would not
 * end keeps the request open, so the next pass asks again; the files are not
 * kept for it.
 */
const closeRequest = Effect.fnUntraced(function* (pass: RequestPass, userId: string) {
  yield* passQuery('queue-exports', () =>
    pass.db.transaction().execute((trx) => queueExportRemovals(trx, userId, pass.now)),
  );
  const ended = yield* pass.billing.cancelAtPeriodEnd(userId).pipe(
    Effect.as(true),
    Effect.catch((error) =>
      logWithLoggerEffect(pass.logger, 'warn', 'data_request_plan_end_failed', {
        userId,
        errorTag: error._tag,
      }).pipe(Effect.as(false)),
    ),
  );
  if (!ended) return;
  yield* passQuery('close', () =>
    pass.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('users')
        .set({
          data_requested_at: null,
          transition_ends_at: null,
          transition_extended: 0,
          transition_infeasible_reason: null,
          retrieval_ends_at: null,
          switch_completed_at: null,
          erasure_confirmed_at: null,
        })
        .where('id', '=', userId)
        .execute();
    }),
  );
  yield* logWithLoggerEffect(pass.logger, 'info', 'data_request_closed', { userId });
});

/**
 * Each box's disk, saved once for this request. The snapshot exists only for
 * the export: it expires as soon as nothing holds it. A box its ended plan
 * gave up was saved before it was (`sourcesHeldSql`) and is not saved again.
 * Answers how many boxes this pass found unsaved.
 */
const saveBoxes = Effect.fnUntraced(function* (
  pass: RequestPass,
  userId: string,
  requestedAt: number,
) {
  const boxes = yield* passQuery('list-boxes', () =>
    pass.db
      .selectFrom('boxes')
      .select(['boxes.id', 'boxes.host_id as hostId'])
      .where('boxes.user_id', '=', userId)
      .where(({ exists, not, selectFrom }) =>
        not(
          exists(
            selectFrom('box_snapshots')
              .select('box_snapshots.id')
              .whereRef('box_snapshots.source_box_id', '=', 'boxes.id')
              .where('box_snapshots.final', '=', 1)
              .where('box_snapshots.created_at', '>=', requestedAt),
          ),
        ),
      )
      .where(({ exists, not, selectFrom }) =>
        not(
          exists(
            selectFrom('box_removals')
              .select('box_removals.box_id')
              .whereRef('box_removals.box_id', '=', 'boxes.id')
              .where('box_removals.reason', '=', 'lapse'),
          ),
        ),
      )
      .execute(),
  );
  const today = DateTime.formatIsoDateUtc(DateTime.makeUnsafe(pass.now));
  for (const box of boxes) {
    const saved = yield* Effect.result(
      keepSnapshot(pass.db, pass.boxHost, {
        userId,
        hostId: box.hostId,
        boxId: box.id,
        name: `${box.id.slice(0, 32)}, for export ${today}`,
        allowedBytes: Number.MAX_SAFE_INTEGER,
        reservedBytes: 0,
        expiresAt: requestedAt,
      }),
    );
    if (Result.isFailure(saved)) {
      yield* logWithLoggerEffect(pass.logger, 'warn', 'data_request_box_save_failed', {
        userId,
        box: box.id,
        errorTag: saved.failure._tag,
      });
    }
  }
  return boxes.length;
});

/** One snapshot of the account and its export, if it has one yet. */
interface ExportRow {
  readonly snapshotId: string;
  readonly name: string;
  readonly hostId: string;
  readonly base: string | null;
  readonly storedAt: number | null;
  readonly exportId: string | null;
  readonly readyAt: number | null;
}

/**
 * Every stored snapshot of the account gets one export, followed to ready.
 * Answers whether every one is ready by the end of this pass.
 */
const prepareExports = Effect.fnUntraced(function* (pass: RequestPass, userId: string) {
  const snapshots: readonly ExportRow[] = yield* passQuery('list-snapshots', () =>
    pass.db
      .selectFrom('box_snapshots')
      .leftJoin('data_exports', 'data_exports.snapshot_id', 'box_snapshots.id')
      .select([
        'box_snapshots.id as snapshotId',
        'box_snapshots.name',
        'box_snapshots.host_id as hostId',
        'box_snapshots.base_guid as base',
        'box_snapshots.stored_at as storedAt',
        'data_exports.id as exportId',
        'data_exports.ready_at as readyAt',
      ])
      .where('box_snapshots.user_id', '=', userId)
      .where('box_snapshots.box_size', 'is not', null)
      .execute(),
  );
  let ready = true;
  for (const snapshot of snapshots) {
    if (snapshot.readyAt !== null) continue;
    ready = (yield* followExport(pass, userId, snapshot)) && ready;
  }
  return ready;
});

/**
 * Starts one snapshot's export, or asks after it, and records what the host
 * says. A start is idempotent on the host: one preparing or ready is left as it
 * is, and one that failed or was lost to a restart starts again. Answers
 * whether it is ready.
 */
const followExport = Effect.fnUntraced(function* (
  pass: RequestPass,
  userId: string,
  snapshot: ExportRow,
) {
  const base = snapshot.base;
  if (snapshot.storedAt === null || base === null) return false;
  const id = snapshot.exportId ?? newExportId();
  if (snapshot.exportId === null) {
    yield* passQuery('record-export', () =>
      pass.db
        .insertInto('data_exports')
        .values({
          id,
          user_id: userId,
          snapshot_id: snapshot.snapshotId,
          name: snapshot.name,
          host_id: snapshot.hostId,
          requested_at: pass.now,
        })
        .execute(),
    );
  }
  const state = yield* Effect.result(
    pass.boxHost.startExport(snapshot.hostId, id, snapshot.snapshotId, base),
  );
  if (Result.isFailure(state)) {
    yield* logWithLoggerEffect(pass.logger, 'warn', 'data_export_start_failed', {
      userId,
      exportId: id,
      errorTag: state.failure._tag,
    });
    return false;
  }
  const answer = state.success;
  if (answer.state === 'ready') {
    yield* passQuery('mark-ready', () =>
      pass.db
        .updateTable('data_exports')
        .set({ ready_at: pass.now, bytes: answer.bytes, failed: null })
        .where('id', '=', id)
        .execute(),
    );
    return true;
  }
  if (answer.state === 'failed') {
    yield* passQuery('mark-failed', () =>
      pass.db
        .updateTable('data_exports')
        .set({ failed: answer.detail })
        .where('id', '=', id)
        .execute(),
    );
    yield* logWithLoggerEffect(pass.logger, 'warn', 'data_export_failed', {
      userId,
      exportId: id,
      detail: answer.detail,
    });
  }
  return false;
});

/**
 * The transition runs to its deadline, ready or not, so the owner keeps their
 * extension until then, unless the plan ends first: the service continues
 * through the transition only as the plan pays for it, so its end ends the
 * transition. The retrieval period starts once the transition has ended and
 * every file is ready, from the later of the two, so the owner always has its
 * full length to download (Art. 25(2)(g)); until then the transfer holds the
 * boxes and snapshots, however long preparing takes. A request older than five
 * days with anything not ready is logged on every pass for Axiom's
 * `data_request_overdue` monitor, which pages the operator.
 */
const advanceTransition = Effect.fnUntraced(function* (
  pass: RequestPass,
  request: {
    readonly id: string;
    readonly requestedAt: number;
    readonly transitionEndsAt: number | null;
    readonly retrievalEndsAt: number | null;
    readonly planEndedAt: number | null;
  },
  ready: boolean,
) {
  if (!ready && pass.now - request.requestedAt >= OVERDUE_MS) {
    yield* logWithLoggerEffect(pass.logger, 'error', 'data_request_overdue', {
      userId: request.id,
      requestedAt: request.requestedAt,
      transitionEndsAt: request.transitionEndsAt,
    });
  }
  if (request.retrievalEndsAt !== null || request.transitionEndsAt === null) return;
  const ends =
    request.planEndedAt === null
      ? request.transitionEndsAt
      : Math.min(request.transitionEndsAt, request.planEndedAt);
  if (ends > pass.now) return;
  if (ends !== request.transitionEndsAt) {
    yield* passQuery('end-transition', () =>
      pass.db
        .updateTable('users')
        .set({ transition_ends_at: ends })
        .where('id', '=', request.id)
        .where('retrieval_ends_at', 'is', null)
        .execute(),
    );
  }
  if (!ready) return;
  const lastReady = yield* passQuery('read-last-ready', () =>
    pass.db
      .selectFrom('data_exports')
      .select((eb) => eb.fn.max('ready_at').as('at'))
      .where('user_id', '=', request.id)
      .executeTakeFirst(),
  );
  const starts = Math.max(ends, lastReady?.at ?? ends);
  yield* passQuery('start-retrieval', () =>
    pass.db
      .updateTable('users')
      .set({ retrieval_ends_at: starts + RETRIEVAL_MS })
      .where('id', '=', request.id)
      .where('retrieval_ends_at', 'is', null)
      .execute(),
  );
});

/** Every export owed its deletion, deleted on its host; one a host refuses is asked again. */
const drainExportRemovals = Effect.fnUntraced(function* (pass: RequestPass) {
  const owed = yield* passQuery('list-export-removals', () =>
    pass.db.selectFrom('export_removals').select(['export_id', 'host_id']).execute(),
  );
  for (const { export_id: exportId, host_id: hostId } of owed) {
    const removed = yield* pass.boxHost.removeExport(hostId, exportId).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        logWithLoggerEffect(pass.logger, 'warn', 'data_export_removal_failed', {
          exportId,
          hostId,
          errorTag: error._tag,
        }).pipe(Effect.as(false)),
      ),
    );
    if (!removed) continue;
    yield* passQuery('complete-export-removal', () =>
      pass.db.deleteFrom('export_removals').where('export_id', '=', exportId).execute(),
    );
  }
});

/**
 * Sets an alternative transition when 30 days are technically infeasible
 * (Art. 25(4)): at most 7 months from the request, with the reason the owner
 * is told. It never shortens a later date the owner chose with their own
 * extension, which stays theirs to use (Art. 25(5)). For the operator's
 * script, which sends the notice.
 */
export const setInfeasibleTransition = Effect.fn('DataRequest.setInfeasible')(function* (
  db: Kysely<DatabaseSchema>,
  userId: string,
  until: number,
  reason: string,
) {
  const row = yield* Effect.tryPromise({
    try: () =>
      db
        .selectFrom('users')
        .select(['data_requested_at', 'transition_ends_at', 'retrieval_ends_at', 'username'])
        .where('id', '=', userId)
        .executeTakeFirst(),
    catch: infrastructureError('data-request', 'read-infeasible'),
  });
  if (row?.data_requested_at == null) return yield* new DataRequestError({ code: 'not_requested' });
  const now = yield* Clock.currentTimeMillis;
  if (row.retrieval_ends_at !== null || (row.transition_ends_at ?? 0) <= now)
    return yield* new DataRequestError({ code: 'transition_over' });
  if (until > row.data_requested_at + INFEASIBLE_TRANSITION_MS) {
    return yield* new DataRequestError({ code: 'extension_invalid' });
  }
  const ends = Math.max(row.transition_ends_at ?? 0, until);
  yield* Effect.tryPromise({
    try: () =>
      db
        .updateTable('users')
        .set({ transition_ends_at: ends, transition_infeasible_reason: reason })
        .where('id', '=', userId)
        .where('retrieval_ends_at', 'is', null)
        .execute(),
    catch: infrastructureError('data-request', 'set-infeasible'),
  });
  // When the transition now ends, which is what the owner is told.
  return { to: row.username, until: ends };
});
