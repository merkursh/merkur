import { expect, test } from 'bun:test';

import { inTooltipZone } from './tooltip';

const rect = (left: number, top: number, width: number, height: number): DOMRectReadOnly =>
  // SAFETY: `inTooltipZone` reads only these four edges, and the test runtime
  // has no DOM to construct a real `DOMRectReadOnly` from.
  ({ left, top, width, height, right: left + width, bottom: top + height }) as DOMRectReadOnly;

// A 30px trigger with its tooltip 6px below, wider than the trigger.
const trigger = rect(100, 100, 30, 30);
const tip = rect(80, 136, 70, 24);

test('the trigger, the tooltip and the gap between them keep it open', () => {
  expect(inTooltipZone(110, 110, trigger, tip)).toBe(true);
  expect(inTooltipZone(90, 150, trigger, tip)).toBe(true);
  expect(inTooltipZone(115, 133, trigger, tip)).toBe(true);
});

test('the gap is only as wide as the two overlap', () => {
  expect(inTooltipZone(90, 133, trigger, tip)).toBe(false);
  expect(inTooltipZone(200, 110, trigger, tip)).toBe(false);
});
