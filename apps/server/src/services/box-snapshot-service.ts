import {
  type BoxSize,
  BoxSize as BoxSizeSchema,
  type BoxSnapshot,
  SNAPSHOT_BYTES_PER_POOL,
  SNAPSHOTS_PER_POOL,
  type SnapshotAllowance,
  type SnapshotListResponse,
} from '@merkur/shared/api-schema';
import { compileCheck } from '@merkur/shared/schema-check';
import { Clock, Context, Data, Effect, Exit, Layer, Semaphore } from 'effect';
import type { Kysely, Transaction } from 'kysely';

import { DatabaseService } from '../db/client';
import { tryDatabaseTransactionPromise, withDatabaseTransaction } from '../db/transaction';
import type { DatabaseSchema } from '../db/types';
import { type Logger, logWithLoggerEffect } from '../logger';
import {
  type BoxHostError,
  type BoxHostService,
  BoxHostServiceTag,
  type BoxHostUnconfiguredError,
} from './box-host-service';
import { boxHostOf } from './box-placement';
import { HELD_REASONS, heldSql, type RemovalOwner } from './data-hold';
import { type DeviceService, DeviceServiceTag } from './device-service';
import { accountPools } from './entitlement';
import { InfrastructureError, infrastructureError } from './errors';

/**
 * An account's box snapshots: its record of them, the allowance they count
 * against, and the box host calls that keep and delete them.
 *
 * The allowance is per pool (`SNAPSHOTS_PER_POOL`, `SNAPSHOT_BYTES_PER_POOL`),
 * the pools the account's plan holds (`entitlement.ts`); an operator account is
 * unlimited.
 */

export class SnapshotNotFoundError extends Data.TaggedError('SnapshotNotFoundError')<{
  readonly snapshotId: string;
}> {}

/** The device named is not a box this account owns. */
export class SnapshotSourceError extends Data.TaggedError('SnapshotSourceError')<{
  readonly deviceId: string;
}> {}

/** A box asked to start from a snapshot taken at a larger size than its own. */
export class SnapshotTooSmallBoxError extends Data.TaggedError('SnapshotTooSmallBoxError')<{
  readonly snapshotSize: BoxSize;
  readonly size: BoxSize;
}> {}

export class SnapshotNameTakenError extends Data.TaggedError('SnapshotNameTakenError')<{
  readonly name: string;
}> {}

/** The account already keeps as many snapshots as its pools include. */
export class SnapshotCountError extends Data.TaggedError('SnapshotCountError')<{
  readonly count: number;
}> {}

/** The snapshot's stored stream is larger than the room the account has left. */
export class SnapshotTooLargeError extends Data.TaggedError('SnapshotTooLargeError')<{
  readonly bytes: number;
  readonly allowedBytes: number;
}> {}

export interface BoxSnapshotService {
  list(userId: string): Effect.Effect<SnapshotListResponse, InfrastructureError>;
  /** Saves the box behind `deviceId` as a snapshot named `name`. */
  save(
    userId: string,
    deviceId: string,
    name: string,
  ): Effect.Effect<
    BoxSnapshot,
    | InfrastructureError
    | BoxHostError
    | BoxHostUnconfiguredError
    | SnapshotSourceError
    | SnapshotNameTakenError
    | SnapshotCountError
    | SnapshotTooLargeError
  >;
  rename(
    userId: string,
    snapshotId: string,
    name: string,
  ): Effect.Effect<void, InfrastructureError | SnapshotNotFoundError | SnapshotNameTakenError>;
  /**
   * Forgets the snapshot now and queues its deletion on the box host, so the
   * account's allowance frees at once and a host that is down is asked again.
   */
  remove(
    userId: string,
    snapshotId: string,
  ): Effect.Effect<void, InfrastructureError | SnapshotNotFoundError>;
  /**
   * The size of one of the account's snapshots and the host that keeps it, for
   * a box created from it: on that host, at that size or larger.
   */
  placeOf(
    userId: string,
    snapshotId: string,
  ): Effect.Effect<SnapshotPlace, InfrastructureError | SnapshotNotFoundError>;
  /**
   * Brings one of the account's snapshots back onto its host when it lives in
   * the store only, so a box can be made from it; one on the host already is
   * left as it is.
   */
  bringBack(
    userId: string,
    snapshotId: string,
  ): Effect.Effect<
    void,
    InfrastructureError | SnapshotNotFoundError | BoxHostError | BoxHostUnconfiguredError
  >;
}

export interface SnapshotPlace {
  readonly size: BoxSize;
  readonly hostId: string;
}

export class BoxSnapshotServiceTag extends Context.Service<
  BoxSnapshotServiceTag,
  BoxSnapshotService
>()('BoxSnapshotService') {}

export const BoxSnapshotServiceLive = Layer.effect(
  BoxSnapshotServiceTag,
  Effect.gen(function* () {
    const db = yield* DatabaseService;
    return createBoxSnapshotService(db, {
      boxHost: yield* BoxHostServiceTag,
      devices: yield* DeviceServiceTag,
      pools: (userId) => accountPools(db, userId),
      hostOf: (boxId) => boxHostOf(boxId).pipe(Effect.provideService(DatabaseService, db)),
    });
  }),
);

interface Dependencies {
  readonly boxHost: BoxHostService;
  readonly devices: DeviceService;
  /** The account's pools; `null` is an operator account, which is unlimited. */
  readonly pools: (userId: string) => Effect.Effect<number | null, InfrastructureError>;
  /** The host a box lives on; `null` when no host has it. */
  readonly hostOf: (boxId: string) => Effect.Effect<string | null, InfrastructureError>;
}

/** 20 random bytes in lowercase base32: 32 characters the box host can name an instance after. */
function newSnapshotId(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  let bits = 0;
  let value = 0;
  let id = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      id += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return id;
}

type SnapshotRow = DatabaseSchema['box_snapshots'];

/**
 * Saves this process is running now. A reserved row whose id is not here
 * belongs to a save that died with an earlier process or was abandoned, and
 * maintenance turns it into a queued deletion. One process owns the database.
 */
const savesInFlight = new Set<string>();

/** A stored size is one of the three, written only from the box host's checked answer. */
const isBoxSize = compileCheck(BoxSizeSchema);

function toSnapshot(row: {
  readonly id: string;
  readonly name: string;
  readonly box_size: BoxSize;
  readonly bytes: number;
  readonly source_box_id: string;
  readonly created_at: number;
  readonly stored_at: number | null;
  readonly archived_at: number | null;
  readonly final: number;
  readonly expires_at: number | null;
}): BoxSnapshot {
  return {
    id: row.id,
    name: row.name,
    size: row.box_size,
    bytes: row.bytes,
    sourceBox: row.source_box_id,
    createdAt: row.created_at,
    stored: row.stored_at !== null,
    place: row.archived_at === null ? 'host' : 'store',
    final: row.final === 1,
    expiresAt: row.expires_at,
  };
}

/** The snapshots the allowance counts: every one but those saved when a plan ended. */
function counted<Row extends { readonly final: number }>(rows: readonly Row[]): Row[] {
  return rows.filter((row) => row.final === 0);
}

function isUniqueViolation(cause: unknown): boolean {
  return cause instanceof Error && /UNIQUE constraint failed/.test(cause.message);
}

export function createBoxSnapshotService(
  db: Kysely<DatabaseSchema>,
  dependencies: Dependencies,
): BoxSnapshotService {
  /**
   * One save at a time per account: the allowance is read, then spent by the
   * box host, so two saves at once could each fit the room left and together
   * exceed it. In process, because one server process owns the database.
   */
  const savers = new Map<string, Semaphore.Semaphore>();
  const serialized = <A, E>(userId: string, effect: Effect.Effect<A, E>) => {
    let semaphore = savers.get(userId);
    if (semaphore === undefined) {
      semaphore = Semaphore.makeUnsafe(1);
      savers.set(userId, semaphore);
    }
    return Semaphore.withPermit(semaphore)(effect);
  };

  const rows = (userId: string) =>
    Effect.tryPromise({
      try: () =>
        db
          .selectFrom('box_snapshots')
          .selectAll()
          .where('user_id', '=', userId)
          .orderBy('created_at', 'asc')
          .execute(),
      catch: infrastructureError('box-snapshots', 'list'),
    });

  const allowanceOf = (userId: string, held: readonly Pick<SnapshotRow, 'bytes'>[]) =>
    Effect.gen(function* () {
      const pools = yield* dependencies.pools(userId);
      return {
        count: pools === null ? null : pools * SNAPSHOTS_PER_POOL,
        bytes: pools === null ? null : pools * SNAPSHOT_BYTES_PER_POOL,
        usedCount: held.length,
        usedBytes: held.reduce((sum, row) => sum + row.bytes, 0),
      } satisfies SnapshotAllowance;
    });

  const owned = (userId: string, snapshotId: string) =>
    Effect.gen(function* () {
      const row = yield* Effect.tryPromise({
        try: () =>
          db
            .selectFrom('box_snapshots')
            .selectAll()
            .where('id', '=', snapshotId)
            .where('user_id', '=', userId)
            .executeTakeFirst(),
        catch: infrastructureError('box-snapshots', 'read'),
      });
      if (row === undefined || !isBoxSize(row.box_size)) {
        return yield* new SnapshotNotFoundError({ snapshotId });
      }
      return { ...row, box_size: row.box_size };
    });

  return {
    list: Effect.fn('BoxSnapshotService.list')(function* (userId: string) {
      const held = yield* rows(userId);
      const boxes = yield* Effect.tryPromise({
        try: () =>
          db
            .selectFrom('daemons')
            .select(['id', 'name'])
            .where('user_id', '=', userId)
            .where('box_id', 'is not', null)
            .orderBy('name', 'asc')
            .execute(),
        catch: infrastructureError('box-snapshots', 'list-boxes'),
      });
      return {
        snapshots: held.flatMap((row) =>
          isBoxSize(row.box_size) ? [toSnapshot({ ...row, box_size: row.box_size })] : [],
        ),
        allowance: yield* allowanceOf(userId, counted(held)),
        // `daemons.id` is the primary key; the generated type leaves it nullable.
        boxes: boxes.flatMap((box) =>
          box.id === null ? [] : [{ deviceId: box.id, name: box.name }],
        ),
      };
    }),

    save: Effect.fn('BoxSnapshotService.save')(function* (
      userId: string,
      deviceId: string,
      name: string,
    ) {
      const { boxId } = yield* dependencies.devices.resolveBox(userId, deviceId);
      if (boxId === null) return yield* new SnapshotSourceError({ deviceId });
      // The snapshot is kept on the box's own host.
      const hostId = yield* dependencies.hostOf(boxId);
      if (hostId === null) return yield* new SnapshotSourceError({ deviceId });
      return yield* serialized(
        userId,
        Effect.gen(function* () {
          const all = yield* rows(userId);
          if (all.some((row) => row.name === name)) {
            return yield* new SnapshotNameTakenError({ name });
          }
          const held = counted(all);
          const allowance = yield* allowanceOf(userId, held);
          if (allowance.count !== null && held.length >= allowance.count) {
            return yield* new SnapshotCountError({ count: allowance.count });
          }
          const allowedBytes =
            allowance.bytes === null
              ? Number.MAX_SAFE_INTEGER
              : Math.max(0, allowance.bytes - allowance.usedBytes);
          return yield* keepSnapshot(db, dependencies.boxHost, {
            userId,
            hostId,
            boxId,
            name,
            allowedBytes,
            // The reservation holds the whole room offered; an operator
            // account has no allowance to hold, so it reserves nothing.
            reservedBytes: allowance.bytes === null ? 0 : allowedBytes,
            expiresAt: null,
          });
        }),
      );
    }),

    rename: Effect.fn('BoxSnapshotService.rename')(function* (
      userId: string,
      snapshotId: string,
      name: string,
    ) {
      yield* owned(userId, snapshotId);
      yield* Effect.tryPromise({
        try: () =>
          db
            .updateTable('box_snapshots')
            .set({ name })
            .where('id', '=', snapshotId)
            .where('user_id', '=', userId)
            .execute(),
        catch: (cause) =>
          isUniqueViolation(cause)
            ? new SnapshotNameTakenError({ name })
            : infrastructureError('box-snapshots', 'rename')(cause),
      });
    }),

    remove: Effect.fn('BoxSnapshotService.remove')(function* (userId: string, snapshotId: string) {
      const { host_id: hostId } = yield* owned(userId, snapshotId);
      const now = yield* Clock.currentTimeMillis;
      yield* withDatabaseTransaction(db, (trx) =>
        tryDatabaseTransactionPromise({
          try: async () => {
            await queueSnapshotRemovals(trx, [{ id: snapshotId, hostId }], now, {
              userId,
              reason: 'owner',
            });
            await trx
              .deleteFrom('box_snapshots')
              .where('id', '=', snapshotId)
              .where('user_id', '=', userId)
              .execute();
          },
          catch: infrastructureError('box-snapshots', 'remove'),
        }),
      ).pipe(
        Effect.mapError((error) =>
          error instanceof InfrastructureError
            ? error
            : infrastructureError('box-snapshots', 'remove')(error),
        ),
      );
    }),

    placeOf: Effect.fn('BoxSnapshotService.placeOf')(function* (
      userId: string,
      snapshotId: string,
    ) {
      const row = yield* owned(userId, snapshotId);
      return { size: row.box_size, hostId: row.host_id };
    }),

    bringBack: Effect.fn('BoxSnapshotService.bringBack')(function* (
      userId: string,
      snapshotId: string,
    ) {
      const row = yield* owned(userId, snapshotId);
      if (row.archived_at === null) return;
      if (row.base_guid === null) {
        return yield* infrastructureError(
          'box-snapshots',
          'bring-back',
        )(new Error(`archived snapshot ${snapshotId} names no base`));
      }
      yield* dependencies.boxHost.restoreSnapshot(row.host_id, snapshotId, row.base_guid);
      yield* Effect.tryPromise({
        try: () =>
          db
            .updateTable('box_snapshots')
            .set({ archived_at: null })
            .where('id', '=', snapshotId)
            .execute(),
        catch: infrastructureError('box-snapshots', 'bring-back'),
      });
    }),
  };
}

/** What a snapshot is saved as: an owner's, within its allowance, or a final one outside it. */
export interface SnapshotKeep {
  readonly userId: string;
  readonly hostId: string;
  readonly boxId: string;
  readonly name: string;
  readonly allowedBytes: number;
  readonly reservedBytes: number;
  /** Set for a final snapshot, which sits outside the allowance and is deleted then. */
  readonly expiresAt: number | null;
}

/**
 * Saves a box on its host as a new snapshot and records it.
 *
 * The row is reserved before the box host is asked, so a save that is
 * abandoned, times out or dies with this process still holds its place and is
 * deleted on the host rather than left there unowned. Reserve and release are
 * one unit: the acquire cannot be interrupted half done, and the release runs
 * however the save ends.
 */
export function keepSnapshot(
  db: Kysely<DatabaseSchema>,
  boxHost: BoxHostService,
  keep: SnapshotKeep,
): Effect.Effect<
  BoxSnapshot,
  InfrastructureError | BoxHostError | BoxHostUnconfiguredError | SnapshotTooLargeError
> {
  return Effect.gen(function* () {
    const snapshotId = newSnapshotId();
    const createdAt = yield* Clock.currentTimeMillis;
    const final = keep.expiresAt === null ? 0 : 1;
    const kept = yield* Effect.acquireUseRelease(
      Effect.tryPromise({
        try: async () => {
          savesInFlight.add(snapshotId);
          try {
            await db
              .insertInto('box_snapshots')
              .values({
                id: snapshotId,
                user_id: keep.userId,
                host_id: keep.hostId,
                name: keep.name,
                box_size: null,
                bytes: keep.reservedBytes,
                source_box_id: keep.boxId,
                created_at: createdAt,
                stored_at: null,
                final,
                expires_at: keep.expiresAt,
              })
              .execute();
          } catch (cause) {
            savesInFlight.delete(snapshotId);
            throw cause;
          }
        },
        catch: infrastructureError('box-snapshots', 'reserve'),
      }),
      () =>
        Effect.gen(function* () {
          const saved = yield* boxHost
            .saveSnapshot(keep.hostId, keep.boxId, snapshotId, keep.allowedBytes)
            .pipe(
              Effect.catchTag(
                'BoxHostError',
                (error): Effect.Effect<never, BoxHostError | SnapshotTooLargeError> =>
                  error.tooLarge === undefined
                    ? Effect.fail(error)
                    : Effect.fail(new SnapshotTooLargeError(error.tooLarge)),
              ),
            );
          // Copied off the host by the host's own sweep, which maintenance records.
          yield* Effect.tryPromise({
            try: () =>
              db
                .updateTable('box_snapshots')
                .set({ box_size: saved.size, bytes: saved.bytes })
                .where('id', '=', snapshotId)
                .execute(),
            catch: infrastructureError('box-snapshots', 'record'),
          });
          return saved;
        }),
      (_, exit) =>
        Effect.gen(function* () {
          savesInFlight.delete(snapshotId);
          if (Exit.isSuccess(exit)) return;
          // Failed, refused or interrupted: whatever the box host kept under
          // this id is owed its deletion, and the row goes with it. A release
          // that fails leaves the reservation, which the next maintenance pass
          // releases instead; it is logged, not lost.
          yield* Effect.ignore(
            withDatabaseTransaction(db, (trx) =>
              tryDatabaseTransactionPromise({
                try: async () => {
                  await queueSnapshotRemovals(
                    trx,
                    [{ id: snapshotId, hostId: keep.hostId }],
                    createdAt,
                    { userId: keep.userId, reason: 'owner' },
                  );
                  await trx.deleteFrom('box_snapshots').where('id', '=', snapshotId).execute();
                },
                catch: infrastructureError('box-snapshots', 'release'),
              }),
            ),
            { log: 'Warn', message: 'snapshot_reservation_release_failed' },
          );
        }),
    );
    return toSnapshot({
      id: snapshotId,
      name: keep.name,
      box_size: kept.size,
      bytes: kept.bytes,
      source_box_id: keep.boxId,
      created_at: createdAt,
      stored_at: null,
      archived_at: null,
      final,
      expires_at: keep.expiresAt,
    });
  });
}

/** A snapshot and the box host that keeps it. */
export interface HeldSnapshot {
  readonly id: string;
  readonly hostId: string;
}

/**
 * Owes each snapshot's host its deletion, on and off the host, inside the
 * caller's transaction, naming whose it is and why (`data-hold.ts`).
 */
export async function queueSnapshotRemovals(
  db: Transaction<DatabaseSchema> | Kysely<DatabaseSchema>,
  snapshots: readonly HeldSnapshot[],
  now: number,
  owner: RemovalOwner,
): Promise<void> {
  if (snapshots.length === 0) return;
  await db
    .insertInto('snapshot_removals')
    .values(
      snapshots.map((snapshot) => ({
        snapshot_id: snapshot.id,
        host_id: snapshot.hostId,
        requested_at: now,
        user_id: owner.userId,
        reason: owner.reason,
      })),
    )
    .onConflict((conflict) => conflict.column('snapshot_id').doNothing())
    .execute();
}

/** Every snapshot an account holds, for erasure to queue before its rows cascade away. */
export async function readAccountSnapshots(
  db: Transaction<DatabaseSchema> | Kysely<DatabaseSchema>,
  userId: string,
): Promise<HeldSnapshot[]> {
  const held = await db
    .selectFrom('box_snapshots')
    .select(['id', 'host_id'])
    .where('user_id', '=', userId)
    .execute();
  return held.map((row) => ({ id: row.id, hostId: row.host_id }));
}

/** How often the snapshot loop deletes owed snapshots and records copies off the host. */
export const SNAPSHOT_MAINTENANCE_INTERVAL = '1 minute';

/**
 * Deletes every owed snapshot on its box host, oldest first, except those a
 * hold keeps (`data-hold.ts`, read on every pass just before the host is
 * asked); records each snapshot a host has copied off itself, with the base it
 * was stored against; and deletes from a host's store each base no snapshot
 * names any more. A snapshot leaves the removal queue only when its host
 * confirms it is gone, and a host that is down is asked again next pass. Reads
 * a host's list only when one of its snapshots is still uncopied.
 */
export function maintainSnapshotsEffect(
  logger: Logger,
): Effect.Effect<void, InfrastructureError, DatabaseService | BoxHostServiceTag> {
  return Effect.gen(function* () {
    const db = yield* DatabaseService;
    const boxHost = yield* BoxHostServiceTag;
    const now = yield* Clock.currentTimeMillis;

    const owed = yield* Effect.tryPromise({
      try: () =>
        db
          .selectFrom('snapshot_removals')
          .select(['snapshot_id', 'host_id'])
          .where((eb) =>
            eb.or([
              eb('reason', 'not in', HELD_REASONS),
              eb.not(heldSql(eb.ref('snapshot_removals.user_id'), now)),
            ]),
          )
          .orderBy('requested_at', 'asc')
          .execute(),
      catch: infrastructureError('box-snapshots', 'list-removals'),
    });
    for (const { snapshot_id: snapshotId, host_id: hostId } of owed) {
      const removed = yield* boxHost.removeSnapshot(hostId, snapshotId).pipe(
        Effect.as(true),
        Effect.catch((error) =>
          logWithLoggerEffect(logger, 'warn', 'snapshot_removal_failed', {
            snapshotId,
            hostId,
            errorTag: error._tag,
          }).pipe(Effect.as(false)),
        ),
      );
      if (!removed) continue;
      yield* Effect.tryPromise({
        try: () =>
          db.deleteFrom('snapshot_removals').where('snapshot_id', '=', snapshotId).execute(),
        catch: infrastructureError('box-snapshots', 'complete-removal'),
      });
    }

    // Reservations whose save is not running in this process died with an
    // earlier one or was abandoned: the host may hold what they asked for.
    const reserved = yield* Effect.tryPromise({
      try: () =>
        db
          .selectFrom('box_snapshots')
          .select(['id', 'host_id'])
          .where('box_size', 'is', null)
          .execute(),
      catch: infrastructureError('box-snapshots', 'list-reserved'),
    });
    const abandoned = reserved.map((row) => row.id).filter((id) => !savesInFlight.has(id));
    if (abandoned.length > 0) {
      yield* withDatabaseTransaction(db, (trx) =>
        tryDatabaseTransactionPromise({
          try: async () => {
            // Only the rows still reserved now: a save that finished since the
            // read above filled its row, and its snapshot is not owed a deletion.
            const released = await trx
              .deleteFrom('box_snapshots')
              .where('id', 'in', abandoned)
              .where('box_size', 'is', null)
              .returning(['id', 'host_id', 'user_id'])
              .execute();
            // A save that never finished holds nothing its owner can take.
            for (const row of released) {
              await queueSnapshotRemovals(trx, [{ id: row.id, hostId: row.host_id }], now, {
                userId: row.user_id,
                reason: 'owner',
              });
            }
          },
          catch: infrastructureError('box-snapshots', 'release-abandoned'),
        }),
      ).pipe(
        Effect.mapError((error) =>
          error instanceof InfrastructureError
            ? error
            : infrastructureError('box-snapshots', 'release-abandoned')(error),
        ),
      );
    }

    const uncopied = yield* Effect.tryPromise({
      try: () =>
        db
          .selectFrom('box_snapshots')
          .select(['id', 'host_id'])
          .where('stored_at', 'is', null)
          .where('box_size', 'is not', null)
          .execute(),
      catch: infrastructureError('box-snapshots', 'list-uncopied'),
    });
    // The stored length replaces the measured one: a dry run's size is an
    // estimate, and the bytes kept off the host are what the allowance holds.
    const stored = new Map<string, { readonly bytes: number; readonly base: string }>();
    for (const hostId of new Set(uncopied.map((row) => row.host_id))) {
      const kept = yield* boxHost.snapshots(hostId).pipe(
        Effect.catch((error) =>
          logWithLoggerEffect(logger, 'warn', 'snapshot_list_failed', {
            hostId,
            errorTag: error._tag,
          }).pipe(Effect.as([])),
        ),
      );
      for (const snapshot of kept) {
        if (snapshot.base !== null) {
          stored.set(snapshot.id, { bytes: snapshot.bytes, base: snapshot.base });
        }
      }
    }
    for (const { id, host_id: hostId } of uncopied) {
      const copy = stored.get(id);
      if (copy === undefined) continue;
      yield* Effect.tryPromise({
        try: () =>
          db.transaction().execute(async (trx) => {
            await trx
              .updateTable('box_snapshots')
              .set({ stored_at: now, bytes: copy.bytes, base_guid: copy.base })
              .where('id', '=', id)
              .where('stored_at', 'is', null)
              .execute();
            await trx
              .insertInto('snapshot_bases')
              .values({ host_id: hostId, guid: copy.base })
              .onConflict((conflict) => conflict.columns(['host_id', 'guid']).doNothing())
              .execute();
          }),
        catch: infrastructureError('box-snapshots', 'mark-stored'),
      });
    }

    // A base no snapshot names, and no queued removal still needs to reach.
    // The host refuses one a snapshot it is storing now depends on, which this
    // server has not seen stored yet; that base is asked about again next pass.
    const unnamed = yield* Effect.tryPromise({
      try: () =>
        db
          .selectFrom('snapshot_bases')
          .select(['snapshot_bases.host_id as hostId', 'snapshot_bases.guid'])
          .where(({ exists, not, selectFrom }) =>
            not(
              exists(
                selectFrom('box_snapshots')
                  .select('box_snapshots.id')
                  .whereRef('box_snapshots.host_id', '=', 'snapshot_bases.host_id')
                  .whereRef('box_snapshots.base_guid', '=', 'snapshot_bases.guid'),
              ),
            ),
          )
          .execute(),
      catch: infrastructureError('box-snapshots', 'list-unnamed-bases'),
    });
    for (const { hostId, guid } of unnamed) {
      const removed = yield* boxHost.removeBase(hostId, guid).pipe(
        Effect.as(true),
        Effect.catch((error) =>
          logWithLoggerEffect(logger, 'info', 'snapshot_base_kept', {
            hostId,
            guid,
            errorTag: error._tag,
          }).pipe(Effect.as(false)),
        ),
      );
      if (!removed) continue;
      yield* Effect.tryPromise({
        try: () =>
          db
            .deleteFrom('snapshot_bases')
            .where('host_id', '=', hostId)
            .where('guid', '=', guid)
            .execute(),
        catch: infrastructureError('box-snapshots', 'forget-base'),
      });
    }
  });
}
