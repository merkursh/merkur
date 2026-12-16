import type { BoxSize } from '@merkur/shared/api-schema';
import { Clock, Data, Effect, Result } from 'effect';
import { type Kysely, sql } from 'kysely';

import { DatabaseService } from '../db/client';
import type { DatabaseSchema } from '../db/types';
import {
  BoxHostError,
  BoxHostServiceTag,
  BoxHostUnconfiguredError,
  type CreatedBox,
} from './box-host-service';
import { BoxNameHeldError, queueBoxRemovals } from './box-removal';
import { BoxPoolsError, boxFitsSql, deleteBoxRow, settlePoolUse } from './entitlement';
import { type InfrastructureError, infrastructureError } from './errors';

/**
 * Which box host each box lives on.
 *
 * A box's host is recorded in `boxes` before the host is asked to create it,
 * and forgotten only once that host confirms the box is gone, so every later
 * call reaches the one host that has it. A box with no row is on no host.
 */

/** Every host that could take the box refused it for capacity. */
export class BoxCapacityError extends Data.TaggedError('BoxCapacityError')<{
  readonly size: BoxSize;
}> {}

/** The host a box lives on, or `null` when no host has it. */
export function boxHostOf(
  boxId: string,
): Effect.Effect<string | null, InfrastructureError, DatabaseService> {
  return Effect.gen(function* () {
    const db = yield* DatabaseService;
    const row = yield* Effect.tryPromise({
      try: () =>
        db.selectFrom('boxes').select('host_id').where('id', '=', boxId).executeTakeFirst(),
      catch: infrastructureError('box-placement', 'read-host'),
    });
    return row?.host_id ?? null;
  });
}

/**
 * The box hosts a new box may go to, with each one's certified link key: every
 * open host, or for a box from a snapshot only the host that keeps it, closed
 * or not. The browser checks each certificate and seals a link request to the
 * keys that pass; placement asks only those.
 */
export function boxHostLinks(
  snapshotHostId: string | null,
): Effect.Effect<
  { id: string; linkKey: string; linkKeySignature: string }[],
  InfrastructureError,
  DatabaseService | BoxHostServiceTag
> {
  return Effect.gen(function* () {
    const db = yield* DatabaseService;
    const hostIds =
      snapshotHostId === null ? yield* (yield* BoxHostServiceTag).openHostIds() : [snapshotHostId];
    if (hostIds.length === 0) return [];
    return yield* Effect.tryPromise({
      try: () =>
        db
          .selectFrom('box_hosts')
          .select(['id', 'link_key as linkKey', 'link_key_signature as linkKeySignature'])
          .where('id', 'in', hostIds)
          .orderBy('added_at')
          .orderBy('id')
          .execute(),
      catch: infrastructureError('box-placement', 'read-links'),
    });
  });
}

/** Forgets a box its host confirmed is gone. */
export function forgetBox(db: Kysely<DatabaseSchema>, boxId: string, now: number) {
  return Effect.tryPromise({
    try: () => db.transaction().execute((trx) => deleteBoxRow(trx, boxId, now)),
    catch: infrastructureError('box-placement', 'forget'),
  });
}

/**
 * Destroys a box wherever it lives and forgets it. A box on no host is
 * already destroyed.
 */
export function destroyBox(
  boxId: string,
): Effect.Effect<
  void,
  InfrastructureError | BoxHostError | BoxHostUnconfiguredError,
  DatabaseService | BoxHostServiceTag
> {
  return Effect.gen(function* () {
    const hostId = yield* boxHostOf(boxId);
    if (hostId === null) return;
    const boxHosts = yield* BoxHostServiceTag;
    yield* boxHosts.remove(hostId, boxId);
    yield* forgetBox(yield* DatabaseService, boxId, yield* Clock.currentTimeMillis);
  });
}

export interface PlacedBox {
  readonly boxId: string;
  /** The account whose pools the box takes room in. */
  readonly userId: string;
  readonly size: BoxSize;
  readonly linkToken: string;
  /**
   * The browser's link request to each host it verified, by host id. A host
   * the browser sent none for is not asked: it would have no request to seal
   * the box's code to.
   */
  readonly links: ReadonlyMap<string, string>;
  /** The snapshot it starts from and that snapshot's host, or null for the base image. */
  readonly snapshot: { readonly id: string; readonly hostId: string } | null;
}

/**
 * The open hosts, the one with the most unreserved vCPUs first, as each
 * reports them now: new boxes spread across hosts, so each keeps room to burst,
 * and a full host is asked last. A host that cannot report is not asked at
 * all, since it could not create a box either; if none can, the first failure
 * is the answer.
 */
const hostsByRoom = Effect.fnUntraced(function* (open: readonly string[]) {
  const boxHosts = yield* BoxHostServiceTag;
  const reports = yield* Effect.forEach(
    open,
    (hostId) =>
      boxHosts.capacity(hostId).pipe(
        Effect.map(({ vcpus }) => ({ hostId, free: Math.max(0, vcpus.total - vcpus.reserved) })),
        Effect.result,
      ),
    { concurrency: 'unbounded' },
  );
  const answered = reports.filter(Result.isSuccess).map((report) => report.success);
  const [failed] = reports.filter(Result.isFailure);
  if (answered.length === 0 && failed !== undefined) return yield* Effect.fail(failed.failure);
  // Array sort is stable, so equal room keeps the order hosts were added in.
  return answered.sort((left, right) => right.free - left.free).map((report) => report.hostId);
});

/**
 * Creates a linked box on the open host with the most room that admits it: a
 * host's own admission is the signal, and its `box_capacity` refusal is given
 * before it creates anything, so the next host is asked. A box from a snapshot
 * can only be created on that snapshot's host, which takes it even once
 * closed, so closing a host strands no snapshot. With no host to ask, box
 * hosting is unavailable.
 *
 * Any other failure may have left a box on the host it was asked of, so that
 * box is queued for removal and keeps its name until the host confirms it is
 * gone.
 */
export function createPlacedBox(
  box: PlacedBox,
): Effect.Effect<
  CreatedBox,
  | InfrastructureError
  | BoxHostError
  | BoxHostUnconfiguredError
  | BoxCapacityError
  | BoxNameHeldError
  | BoxPoolsError,
  DatabaseService | BoxHostServiceTag
> {
  return Effect.gen(function* () {
    const db = yield* DatabaseService;
    const boxHosts = yield* BoxHostServiceTag;
    const ordered =
      box.snapshot === null
        ? yield* hostsByRoom((yield* boxHosts.openHostIds()).filter((id) => box.links.has(id)))
        : [box.snapshot.hostId];
    // Each candidate with the request the browser sealed to its key.
    const candidates = ordered.flatMap((hostId) => {
      const ciphertext = box.links.get(hostId);
      return ciphertext === undefined ? [] : [{ hostId, ciphertext }];
    });
    const [first] = candidates;
    if (first === undefined) {
      return yield* new BoxHostUnconfiguredError({ operation: 'createLinked', hostId: null });
    }
    const now = yield* Clock.currentTimeMillis;
    // The row takes the box's room in the account's pools from here on, so the
    // check that it fits is this insert's own: two creates racing for the last
    // room cannot both pass a count taken before either wrote.
    const placed = yield* Effect.tryPromise({
      try: () =>
        db.transaction().execute(async (trx) => {
          await settlePoolUse(trx, box.userId, now);
          return sql`INSERT INTO boxes (id, host_id, user_id, size, created_at)
            SELECT ${box.boxId}, ${first.hostId}, ${box.userId}, ${box.size}, ${now}
            WHERE ${boxFitsSql(box.userId, box.size)}`.execute(trx);
        }),
      catch: (cause) =>
        cause instanceof Error && /UNIQUE constraint failed/.test(cause.message)
          ? new BoxNameHeldError({ boxId: box.boxId })
          : infrastructureError('box-placement', 'place')(cause),
    });
    if (Number(placed.numAffectedRows ?? 0n) !== 1) {
      return yield* new BoxPoolsError({ size: box.size });
    }

    for (const { hostId, ciphertext } of candidates) {
      yield* Effect.tryPromise({
        try: () =>
          db.updateTable('boxes').set({ host_id: hostId }).where('id', '=', box.boxId).execute(),
        catch: infrastructureError('box-placement', 'move'),
      });
      const created = yield* Effect.result(
        boxHosts.createLinked(
          hostId,
          box.boxId,
          box.size,
          box.linkToken,
          ciphertext,
          box.snapshot?.id ?? null,
        ),
      );
      if (Result.isSuccess(created)) return created.success;
      const error = created.failure;
      if (error instanceof BoxHostError && error.message === 'box_capacity') continue;
      yield* Effect.tryPromise({
        // A box its owner asked for that failed to come up holds nothing of theirs.
        try: () =>
          db
            .transaction()
            .execute((trx) =>
              queueBoxRemovals(trx, [box.boxId], now, { userId: box.userId, reason: 'owner' }),
            ),
        catch: infrastructureError('box-placement', 'queue-removal'),
      });
      return yield* Effect.fail(error);
    }
    yield* forgetBox(db, box.boxId, now);
    return yield* new BoxCapacityError({ size: box.size });
  });
}
