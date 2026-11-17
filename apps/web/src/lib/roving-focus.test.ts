import { describe, expect, test } from 'bun:test';

import { type ItemBox, nextRovingIndex } from './roving-focus';

const row = (count: number, y = 0, width = 40): ItemBox[] =>
  Array.from({ length: count }, (_, index) => ({ x: index * width, y, width, height: 30 }));

describe('linear widgets', () => {
  test('arrows step along the axis and wrap', () => {
    const boxes = row(3);
    expect(nextRovingIndex(boxes, 0, 'ArrowRight', 'horizontal', true)).toBe(1);
    expect(nextRovingIndex(boxes, 2, 'ArrowRight', 'horizontal', true)).toBe(0);
    expect(nextRovingIndex(boxes, 0, 'ArrowLeft', 'horizontal', true)).toBe(2);
    expect(nextRovingIndex(boxes, 0, 'ArrowDown', 'horizontal', true)).toBeNull();
  });

  test('a vertical widget answers Up and Down, and need not wrap', () => {
    const boxes = row(3);
    expect(nextRovingIndex(boxes, 1, 'ArrowDown', 'vertical', false)).toBe(2);
    expect(nextRovingIndex(boxes, 2, 'ArrowDown', 'vertical', false)).toBeNull();
  });

  test('Home and End go to the ends', () => {
    expect(nextRovingIndex(row(5), 2, 'Home', 'horizontal', true)).toBe(0);
    expect(nextRovingIndex(row(5), 2, 'End', 'vertical', true)).toBe(4);
  });
});

describe('grids', () => {
  // A keyboard layout: rows of different lengths, the second offset by half a key.
  const boxes: ItemBox[] = [...row(4, 0), ...row(3, 40).map((box) => ({ ...box, x: box.x + 20 }))];

  test('Down goes to the nearest key in the next row by centre', () => {
    expect(nextRovingIndex(boxes, 1, 'ArrowDown', 'grid', false)).toBe(4);
    expect(nextRovingIndex(boxes, 3, 'ArrowDown', 'grid', false)).toBe(6);
  });

  test('Up goes back, and stops at the top row', () => {
    expect(nextRovingIndex(boxes, 5, 'ArrowUp', 'grid', false)).toBe(1);
    expect(nextRovingIndex(boxes, 1, 'ArrowUp', 'grid', false)).toBeNull();
  });

  test('Left and Right walk the keys in order', () => {
    expect(nextRovingIndex(boxes, 3, 'ArrowRight', 'grid', false)).toBe(4);
  });
});
