import type { Device } from '@merkur/shared';
import { BOX_SIZE_HALF_POOLS, type BoxSize } from '@merkur/shared/api-schema';

/**
 * The geometry of a rack of pools, which Settings → Boxes draws the boxes in
 * and the New box dialog previews: one pool per row, each of its two columns
 * half a pool, and the boxes laid largest first so a Large or a Standard
 * starts a row and the Smalls pair up after.
 */

/** A device that is one of the account's boxes. */
export type Box = Device & { readonly box: BoxSize };

export function isBox(device: Device): device is Box {
  return device.box !== null;
}

/** Anything the rack holds: a box, or the one the New box dialog is about to make. */
export interface RackItem {
  readonly id: string;
  readonly name: string;
  readonly box: BoxSize;
}

/** A place in the rack's grid. */
export interface Cell {
  readonly row: number;
  readonly col: number;
  readonly rows: number;
  readonly cols: number;
}

export type Placed<T extends RackItem> = Cell & { readonly item: T };

const halvesOf = (item: RackItem): number => BOX_SIZE_HALF_POOLS[item.box];

export function inRackOrder<T extends RackItem>(items: readonly T[]): readonly T[] {
  return [...items].sort(
    (a, b) => halvesOf(b) - halvesOf(a) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  );
}

/** The largest size `halves` of free room takes. */
export function roomFor(halves: number): BoxSize {
  if (halves >= BOX_SIZE_HALF_POOLS.large) return 'large';
  return halves >= BOX_SIZE_HALF_POOLS.standard ? 'standard' : 'small';
}

/**
 * The plates for `items` in the order given, the halves they reach, and the
 * recesses for `capacity` pools: one per pool row, and one across the rows a
 * box over one pool takes, so it lies in a single recess. A box of a pool or
 * more starts a row; given in rack order, none waits for one.
 */
export function laidOut<T extends RackItem>(
  items: readonly T[],
  capacity: (filled: number) => number,
) {
  const plates: Placed<T>[] = [];
  const spans = new Map<number, number>();
  let filled = 0;
  for (const item of items) {
    const halves = halvesOf(item);
    if (halves >= 2) filled += filled % 2;
    const row = Math.floor(filled / 2);
    if (halves > 2) spans.set(row, halves / 2);
    plates.push(
      halves >= 2
        ? { item, row, col: 0, rows: halves / 2, cols: 2 }
        : { item, row, col: filled % 2, rows: 1, cols: 1 },
    );
    filled += halves;
  }
  const rows = capacity(filled);
  const trays: Cell[] = [];
  for (let row = 0; row < rows; ) {
    const span = Math.min(spans.get(row) ?? 1, rows - row);
    trays.push({ row, col: 0, rows: span, cols: 2 });
    row += span;
  }
  return { plates, trays, filled };
}

/**
 * The trays with the last one narrowed to the column it is when the plan's
 * room ends on a half pool (Pro's): the other half of that row is not its own.
 */
export function narrowedToHalves<T extends Cell>(trays: readonly T[], halves: number | null): T[] {
  if (halves === null || halves % 2 === 0) return [...trays];
  const row = (halves - 1) / 2;
  return trays.map((tray) => (tray.row === row && tray.rows === 1 ? { ...tray, cols: 1 } : tray));
}

/** Where a cell sits in the rack's grid, as its inline style. */
export function area(cell: Cell) {
  return {
    'grid-row': `${cell.row + 1} / span ${cell.rows}`,
    'grid-column': `${cell.col + 1} / span ${cell.cols}`,
  };
}
