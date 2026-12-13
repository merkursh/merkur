import type { Device } from '@merkur/shared';
import { BOX_SIZE_QUARTER_POOLS, type BoxSize } from '@merkur/shared/api-schema';

/**
 * The geometry of a rack of pools, which Settings → Boxes draws the boxes in
 * and the New box dialog previews: one pool per row, each of its four columns
 * a quarter pool, and the boxes laid largest first so a Large or a Standard
 * starts a row, the Smalls pair up after, and the Minis fill what is left.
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

const quartersOf = (item: RackItem): number => BOX_SIZE_QUARTER_POOLS[item.box];

/** Columns in a pool row: one per quarter pool, the room a Mini box takes. */
export const POOL_COLUMNS = 4;

export function inRackOrder<T extends RackItem>(items: readonly T[]): readonly T[] {
  return [...items].sort(
    (a, b) =>
      quartersOf(b) - quartersOf(a) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  );
}

/** The largest size `quarters` of free room takes, if any. */
export function roomFor(quarters: number): BoxSize {
  if (quarters >= BOX_SIZE_QUARTER_POOLS.large) return 'large';
  if (quarters >= BOX_SIZE_QUARTER_POOLS.standard) return 'standard';
  return quarters >= BOX_SIZE_QUARTER_POOLS.small ? 'small' : 'mini';
}

/**
 * The plates for `items` in the order given, the quarters they reach, and the
 * recesses for `capacity` pools: one per pool row, and one across the rows a
 * box over one pool takes, so it lies in a single recess. A box of a pool or
 * more starts a row and a Small starts a half; given in rack order, none waits
 * for one.
 */
export function laidOut<T extends RackItem>(
  items: readonly T[],
  capacity: (filled: number) => number,
) {
  const plates: Placed<T>[] = [];
  const spans = new Map<number, number>();
  let filled = 0;
  for (const item of items) {
    const quarters = quartersOf(item);
    const align = Math.min(quarters, POOL_COLUMNS);
    filled = Math.ceil(filled / align) * align;
    const row = Math.floor(filled / POOL_COLUMNS);
    if (quarters > POOL_COLUMNS) spans.set(row, quarters / POOL_COLUMNS);
    plates.push(
      quarters >= POOL_COLUMNS
        ? { item, row, col: 0, rows: quarters / POOL_COLUMNS, cols: POOL_COLUMNS }
        : { item, row, col: filled % POOL_COLUMNS, rows: 1, cols: quarters },
    );
    filled += quarters;
  }
  const rows = capacity(filled);
  const trays: Cell[] = [];
  for (let row = 0; row < rows; ) {
    const span = Math.min(spans.get(row) ?? 1, rows - row);
    trays.push({ row, col: 0, rows: span, cols: POOL_COLUMNS });
    row += span;
  }
  return { plates, trays, filled };
}

/**
 * The trays with the last one narrowed to the columns that are the plan's own
 * when its room ends inside a pool (Pro's quarter): the rest of that row is not.
 */
export function narrowedToQuarters<T extends Cell>(
  trays: readonly T[],
  quarters: number | null,
): T[] {
  if (quarters === null || quarters % POOL_COLUMNS === 0) return [...trays];
  const row = Math.floor(quarters / POOL_COLUMNS);
  const cols = quarters % POOL_COLUMNS;
  return trays.map((tray) => (tray.row === row && tray.rows === 1 ? { ...tray, cols } : tray));
}

/** Where a cell sits in the rack's grid, as its inline style. */
export function area(cell: Cell) {
  return {
    'grid-row': `${cell.row + 1} / span ${cell.rows}`,
    'grid-column': `${cell.col + 1} / span ${cell.cols}`,
  };
}
