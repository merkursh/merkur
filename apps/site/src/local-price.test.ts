import { describe, expect, test } from 'bun:test';

import { billedIn } from './local-price';

describe("the pricing section's currency", () => {
  test('reads in euros where Paddle bills euros, and in dollars anywhere else', () => {
    expect(billedIn({ country: 'DE', currency: 'EUR' })).toBe('eur');
    expect(billedIn({ country: 'US', currency: 'USD' })).toBe('usd');
    // A currency Paddle converts the dollar price into is still the dollar price.
    expect(billedIn({ country: 'JP', currency: 'JPY' })).toBe('usd');
  });

  test('keeps the page as built for a visitor Paddle cannot place, or an answer of another shape', () => {
    for (const answer of [
      { country: null, currency: null },
      { country: 'DE' },
      {},
      { country: 'de', currency: 'EUR' },
      { country: 'DE', currency: 'EURO' },
      { country: 'DE', currency: '<b>' },
    ]) {
      expect([answer, billedIn(answer)]).toEqual([answer, null]);
    }
  });
});
