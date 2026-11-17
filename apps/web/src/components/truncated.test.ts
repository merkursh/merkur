import { expect, test } from 'bun:test';

import { isClipped } from './truncated';

test('text wider than its box is clipped', () => {
  expect(isClipped(201, 200, 20, 20, 20)).toBe(true);
  expect(isClipped(200.4, 200, 20, 20, 20)).toBe(false);
});

test('a hidden line is clipped; a tall glyph is not', () => {
  expect(isClipped(200, 200, 60, 40, 20)).toBe(true);
  expect(isClipped(200, 200, 48, 40, 20)).toBe(false);
});
