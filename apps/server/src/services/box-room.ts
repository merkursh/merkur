import {
  BOX_SIZE_ORDER,
  BOX_SIZE_QUARTER_POOLS,
  BOX_SIZE_SPECS,
  type BoxSize,
} from '@merkur/shared/api-schema';
import { Clock, Effect, Result } from 'effect';
import { type Kysely, sql } from 'kysely';

import type { DatabaseSchema } from '../db/types';
import { type Logger, logWithLoggerEffect } from '../logger';
import type { BoxHostService, HostCapacity } from './box-host-service';
import { promisedQuartersSql, usedQuartersSql } from './entitlement';
import { infrastructureError } from './errors';

/**
 * The box room that can still be sold, in quarter pools.
 *
 * Room is sold before any box takes it, so the sale is checked against what
 * the open hosts could still hold once every room already sold were placed.
 * What each host holds is counted from the server's own rows, never from the
 * host's live figures: a box's row is written before its host builds it, so a
 * host asked mid-build would not yet count a box the rows already do. The host
 * is asked only for its totals, which its hardware fixes. Each box counts as
 * the host reserves it (`boxd`'s `BOX_SIZES`): its vCPUs, memory and disk, and
 * for its snapshots the larger of its share and the streams kept of it; a
 * snapshot whose box is gone holds its own stream. That is never less than the
 * host's own count, which merges the shares of boxes restored from one
 * another, so a sale it admits the host can hold.
 */

const GIB = 1024 ** 3;

/** The disk a host reserves with a box for its snapshots, for each quarter pool of its size. */
const SNAPSHOT_SHARE_BYTES = 5 * GIB;

/** What one quarter pool takes of a host: a Mini box and its snapshot share. */
const QUARTER = {
  vcpus: BOX_SIZE_SPECS.mini.vcpus,
  memoryBytes: BOX_SIZE_SPECS.mini.memoryGiB * GIB,
  diskBytes: BOX_SIZE_SPECS.mini.diskGiB * GIB + SNAPSHOT_SHARE_BYTES,
} as const;

/** A box the server has placed on a host. */
export interface HostedBox {
  readonly id: string;
  readonly size: string;
}

/** A snapshot a host keeps, by the box it was taken of. */
export interface HostedSnapshot {
  readonly sourceBoxId: string;
  readonly bytes: number;
}

/** A stored size; one the server does not sell counts as the largest. */
function boxSize(size: string): BoxSize {
  return BOX_SIZE_ORDER.find((known) => known === size) ?? 'large';
}

/** Quarter pools a host still has room for, by its totals and what is placed on it. */
export function hostFreeQuarters(
  capacity: HostCapacity,
  boxes: readonly HostedBox[],
  snapshots: readonly HostedSnapshot[],
): number {
  const kept = new Map<string, number>();
  for (const snapshot of snapshots) {
    kept.set(snapshot.sourceBoxId, (kept.get(snapshot.sourceBoxId) ?? 0) + snapshot.bytes);
  }
  let vcpus = 0;
  let memoryBytes = 0;
  let diskBytes = 0;
  for (const box of boxes) {
    const size = boxSize(box.size);
    const spec = BOX_SIZE_SPECS[size];
    vcpus += spec.vcpus;
    memoryBytes += spec.memoryGiB * GIB;
    const share = BOX_SIZE_QUARTER_POOLS[size] * SNAPSHOT_SHARE_BYTES;
    diskBytes += spec.diskGiB * GIB + Math.max(share, kept.get(box.id) ?? 0);
    kept.delete(box.id);
  }
  for (const bytes of kept.values()) diskBytes += bytes;
  return Math.max(
    0,
    Math.min(
      Math.floor((capacity.vcpus.total - vcpus) / QUARTER.vcpus),
      Math.floor((capacity.memoryBytes.total - memoryBytes) / QUARTER.memoryBytes),
      Math.floor((capacity.diskBytes.total - diskBytes) / QUARTER.diskBytes),
    ),
  );
}

/** The room on sale, and what `except`'s own boxes take, read at one moment. */
export interface RoomForSale {
  /**
   * Quarter pools the open hosts could still hold beyond every room accounts
   * other than `except` hold, have a checkout open for, or have held for them
   * by the waitlist. Negative when more is owed than the hosts hold (a host
   * closed or gone quiet).
   */
  readonly forSale: number;
  /** Quarter pools `except`'s boxes take; 0 for `except` null. */
  readonly used: number;
}

/**
 * The room on sale to `except`, or to anyone for null. A host that cannot say
 * what it holds sells none: its room counts as nothing until it answers.
 */
export const roomForSale = Effect.fnUntraced(function* (
  db: Kysely<DatabaseSchema>,
  boxHosts: Pick<BoxHostService, 'openHostIds' | 'capacity'>,
  logger: Logger,
  except: string | null,
) {
  const open = yield* boxHosts.openHostIds();
  const answers = yield* Effect.forEach(
    open,
    (hostId) =>
      boxHosts.capacity(hostId).pipe(
        Effect.map((capacity) => ({ hostId, capacity })),
        Effect.result,
      ),
    { concurrency: 'unbounded' },
  );
  const answered = answers.filter(Result.isSuccess).map((answer) => answer.success);
  if (answered.length < open.length) {
    yield* logWithLoggerEffect(logger, 'warn', 'box_room_hosts_unanswered', {
      hosts: open.length - answered.length,
    });
  }
  const hostIds = answered.map((answer) => answer.hostId);
  const now = yield* Clock.currentTimeMillis;
  // One read, so a box placed meanwhile is either in both what its host holds
  // and what its account still has to place, or in neither.
  const held = yield* Effect.tryPromise({
    try: () =>
      db.transaction().execute(async (trx) => {
        const owed = await trx
          .selectNoFrom([
            promisedQuartersSql(except, now).as('promised'),
            (except === null ? sql<number>`0` : usedQuartersSql(except)).as('used'),
          ])
          .executeTakeFirstOrThrow();
        if (hostIds.length === 0) return { owed, boxes: [], snapshots: [] };
        const boxes = await trx
          .selectFrom('boxes')
          .select(['id', 'size', 'host_id'])
          .where('host_id', 'in', hostIds)
          .execute();
        const snapshots = await trx
          .selectFrom('box_snapshots')
          .select(['source_box_id', 'bytes', 'host_id'])
          .where('host_id', 'in', hostIds)
          .execute();
        return { owed, boxes, snapshots };
      }),
    catch: infrastructureError('box-room', 'read-held'),
  });
  let free = 0;
  for (const { hostId, capacity } of answered) {
    free += hostFreeQuarters(
      capacity,
      held.boxes.filter((box) => box.host_id === hostId),
      held.snapshots
        .filter((snapshot) => snapshot.host_id === hostId)
        .map((snapshot) => ({ sourceBoxId: snapshot.source_box_id, bytes: snapshot.bytes })),
    );
  }
  return {
    forSale: free - Number(held.owed.promised),
    used: Number(held.owed.used),
  } satisfies RoomForSale;
});
