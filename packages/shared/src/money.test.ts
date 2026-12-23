import { expect, test } from 'bun:test';

import { moneyText } from './money';

test("an amount reads in its currency's own units", () => {
  expect(moneyText(1000, 'EUR', 'en')).toBe('€10.00');
  expect(moneyText(2313, 'USD', 'en')).toBe('$23.13');
  expect(moneyText(1000, 'JPY', 'en')).toBe('¥1,000');
});
