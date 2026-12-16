import { describe, expect, test } from 'bun:test';

import { billedIn, soldOutIn } from './offer';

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

describe("the pricing section's box room", () => {
  test('marks Ultra sold out while less than its pool is on sale, and every box once none is', () => {
    expect(soldOutIn({ room: 4 })).toBeNull();
    for (const room of [1, 2, 3]) expect([room, soldOutIn({ room })]).toEqual([room, 'ultra']);
    expect(soldOutIn({ room: 0 })).toBe('boxes');
  });

  test("offers everything as built for an answer without a count of the server's shape", () => {
    for (const answer of [{}, { room: null }, { room: 5 }, { room: -1 }, { room: 1.5 }]) {
      expect([answer, soldOutIn(answer)]).toEqual([answer, null]);
    }
  });
});
