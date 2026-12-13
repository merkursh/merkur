import { describe, expect, test } from 'bun:test';
import type { BoxSize } from '@merkur/shared/api-schema';
import { inRackOrder, laidOut, narrowedToQuarters, roomFor } from './box-rack';

const item = (id: string, box: BoxSize) => ({ id, name: id, box });

describe('the rack', () => {
  test("narrows the tray of a part pool (Pro's quarter) to its own columns", () => {
    const row = (index: number) => ({ row: index, col: 0, rows: 1, cols: 4 });
    expect(narrowedToQuarters([row(0)], 1)).toEqual([{ row: 0, col: 0, rows: 1, cols: 1 }]);
    expect(narrowedToQuarters([row(0), row(1)], 6)).toEqual([
      row(0),
      { row: 1, col: 0, rows: 1, cols: 2 },
    ]);
    expect(narrowedToQuarters([row(0), row(1)], 8)).toEqual([row(0), row(1)]);
    expect(narrowedToQuarters([row(0)], null)).toEqual([row(0)]);
  });

  test('lays boxes largest first, then by name', () => {
    const order = inRackOrder([
      item('e', 'mini'),
      item('b', 'small'),
      item('a', 'small'),
      item('c', 'large'),
      item('d', 'standard'),
    ]);
    expect(order.map((box) => box.id)).toEqual(['c', 'd', 'a', 'b', 'e']);
  });

  test('gives a box over one pool a single recess across its rows', () => {
    const { plates, trays, filled } = laidOut(
      inRackOrder([item('small', 'small'), item('large', 'large')]),
      () => 3,
    );
    expect(filled).toBe(10);
    expect(plates.map(({ item: box, ...cell }) => [box.id, cell])).toEqual([
      ['large', { row: 0, col: 0, rows: 2, cols: 4 }],
      ['small', { row: 2, col: 0, rows: 1, cols: 2 }],
    ]);
    expect(trays).toEqual([
      { row: 0, col: 0, rows: 2, cols: 4 },
      { row: 2, col: 0, rows: 1, cols: 4 },
    ]);
  });

  test('starts a box of a pool or more on a row of its own, and a Small on a half', () => {
    const { plates, filled } = laidOut(
      [item('first', 'mini'), item('half', 'small'), item('next', 'standard')],
      (quarters) => Math.ceil(quarters / 4),
    );
    expect(plates.map(({ row, col, cols }) => [row, col, cols])).toEqual([
      [0, 0, 1],
      [0, 2, 2],
      [1, 0, 4],
    ]);
    expect(filled).toBe(8);
  });

  test('fills a row with a Small and two Minis', () => {
    const { plates } = laidOut(
      inRackOrder([item('a', 'mini'), item('b', 'mini'), item('c', 'small')]),
      () => 1,
    );
    expect(plates.map(({ item: box, row, col }) => [box.id, row, col])).toEqual([
      ['c', 0, 0],
      ['a', 0, 2],
      ['b', 0, 3],
    ]);
  });

  test('names the largest size the free room takes', () => {
    expect([1, 2, 3, 4, 6, 8].map(roomFor)).toEqual([
      'mini',
      'small',
      'small',
      'standard',
      'standard',
      'large',
    ]);
  });
});
