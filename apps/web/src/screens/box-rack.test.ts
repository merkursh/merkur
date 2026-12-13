import { describe, expect, test } from 'bun:test';
import type { BoxSize } from '@merkur/shared/api-schema';
import { inRackOrder, laidOut, narrowedToHalves, roomFor } from './box-rack';

const item = (id: string, box: BoxSize) => ({ id, name: id, box });

describe('the rack', () => {
  test("narrows the tray of an odd half pool (Pro's) to its one column", () => {
    const row = (index: number) => ({ row: index, col: 0, rows: 1, cols: 2 });
    expect(narrowedToHalves([row(0)], 1)).toEqual([{ row: 0, col: 0, rows: 1, cols: 1 }]);
    expect(narrowedToHalves([row(0), row(1)], 4)).toEqual([row(0), row(1)]);
    expect(narrowedToHalves([row(0)], null)).toEqual([row(0)]);
  });

  test('lays boxes largest first, then by name', () => {
    const order = inRackOrder([
      item('b', 'small'),
      item('a', 'small'),
      item('c', 'large'),
      item('d', 'standard'),
    ]);
    expect(order.map((box) => box.id)).toEqual(['c', 'd', 'a', 'b']);
  });

  test('gives a box over one pool a single recess across its rows', () => {
    const { plates, trays, filled } = laidOut(
      inRackOrder([item('small', 'small'), item('large', 'large')]),
      () => 3,
    );
    expect(filled).toBe(5);
    expect(plates.map(({ item: box, ...cell }) => [box.id, cell])).toEqual([
      ['large', { row: 0, col: 0, rows: 2, cols: 2 }],
      ['small', { row: 2, col: 0, rows: 1, cols: 1 }],
    ]);
    expect(trays).toEqual([
      { row: 0, col: 0, rows: 2, cols: 2 },
      { row: 2, col: 0, rows: 1, cols: 2 },
    ]);
  });

  test('starts a box of a pool or more on a row of its own after an odd Small', () => {
    const { plates, filled } = laidOut(
      [item('first', 'small'), item('next', 'standard')],
      (halves) => Math.ceil(halves / 2),
    );
    expect(plates[1]).toMatchObject({ row: 1, col: 0, rows: 1, cols: 2 });
    expect(filled).toBe(4);
  });

  test('pairs Smalls across a row', () => {
    const { plates } = laidOut([item('a', 'small'), item('b', 'small')], () => 1);
    expect(plates.map(({ row, col }) => [row, col])).toEqual([
      [0, 0],
      [0, 1],
    ]);
  });

  test('names the largest size the free room takes', () => {
    expect([1, 2, 3, 4, 6].map(roomFor)).toEqual([
      'small',
      'standard',
      'standard',
      'large',
      'large',
    ]);
  });
});
