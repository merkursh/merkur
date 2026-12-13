import { describe, expect, test } from 'bun:test';
import type { BillingResponse } from '@merkur/shared/api-schema';

// The API client this module imports reads the page origin when it loads.
if (globalThis.location === undefined) {
  Object.defineProperty(globalThis, 'location', {
    value: { origin: 'https://merkur.test' },
    configurable: true,
  });
}
const { paddleConverts, poolsToAdd, price } = await import('./billing');

function ultra(total: number | null, used: number): BillingResponse {
  return {
    available: true,
    plan: 'ultra',
    unlimited: total === null,
    status: 'active',
    currency: 'USD',
    extraPools: total === null ? 0 : total - 1,
    pools: { total, used },
    machines: { used: 0, limit: 25 },
    periodEndsAt: null,
    cancelAt: null,
    refund: null,
  };
}

describe('prices', () => {
  test('a subscription reads in its own currency; none yet reads as Europe and the US pay', () => {
    expect(price(12, 'EUR')).toBe('€12');
    expect(price(12, 'USD')).toBe('$12');
    expect(price(12, null)).toBe('$12 / €12');
  });

  test('a currency Paddle converts the dollar price into reads in dollars, named apart', () => {
    expect(price(40, 'GBP')).toBe('$40');
    expect(paddleConverts('GBP')).toBe(true);
    expect(paddleConverts('EUR')).toBe(false);
    expect(paddleConverts('USD')).toBe(false);
    expect(paddleConverts(null)).toBe(false);
  });
});

describe('pools a new box needs', () => {
  test('none while the room left takes the box', () => {
    expect(poolsToAdd(ultra(1, 0), 'standard')).toBe(0);
    expect(poolsToAdd(ultra(1, 0.5), 'small')).toBe(0);
    expect(poolsToAdd(ultra(2, 0), 'large')).toBe(0);
  });

  test('whole pools beyond it, half a free pool counted', () => {
    expect(poolsToAdd(ultra(1, 0.5), 'standard')).toBe(1);
    expect(poolsToAdd(ultra(1, 1), 'small')).toBe(1);
    expect(poolsToAdd(ultra(1, 0), 'large')).toBe(1);
    expect(poolsToAdd(ultra(1, 0.5), 'large')).toBe(2);
    expect(poolsToAdd(ultra(3, 2.5), 'large')).toBe(2);
    expect(poolsToAdd(ultra(1, 1), 'mini')).toBe(1);
  });

  test('a quarter pool left takes a Mini and no Small', () => {
    expect(poolsToAdd(ultra(1, 0.75), 'mini')).toBe(0);
    expect(poolsToAdd(ultra(1, 0.75), 'small')).toBe(1);
  });

  test("Pro's quarter pool takes one Mini and nothing larger", () => {
    const pro = (used: number): BillingResponse => ({
      ...ultra(0.25, used),
      plan: 'pro',
      extraPools: 0,
      machines: { used: 0, limit: 10 },
    });
    expect(poolsToAdd(pro(0), 'mini')).toBe(0);
    expect(poolsToAdd(pro(0), 'small')).toBe(1);
    expect(poolsToAdd(pro(0.25), 'mini')).toBe(1);
  });

  test('none for an operator account, or before the plan is known', () => {
    expect(poolsToAdd(ultra(null, 4), 'large')).toBe(0);
    expect(poolsToAdd(null, 'large')).toBe(0);
  });
});
