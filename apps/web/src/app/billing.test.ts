import { describe, expect, test } from 'bun:test';
import type { BillingResponse } from '@merkur/shared/api-schema';

// The API client this module imports reads the page origin when it loads.
if (globalThis.location === undefined) {
  Object.defineProperty(globalThis, 'location', {
    value: { origin: 'https://merkur.test' },
    configurable: true,
  });
}
const { poolsToAdd } = await import('./billing');

function ultra(total: number | null, used: number): BillingResponse {
  return {
    available: true,
    plan: 'ultra',
    unlimited: total === null,
    status: 'active',
    extraPools: total === null ? 0 : total - 1,
    pools: { total, used },
    machines: { used: 0, limit: 25 },
    periodEndsAt: null,
    cancelAt: null,
    refund: null,
  };
}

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
  });

  test("Pro's half pool takes one Small and nothing larger", () => {
    const pro = (used: number): BillingResponse => ({
      ...ultra(0.5, used),
      plan: 'pro',
      extraPools: 0,
      machines: { used: 0, limit: 10 },
    });
    expect(poolsToAdd(pro(0), 'small')).toBe(0);
    expect(poolsToAdd(pro(0), 'standard')).toBe(1);
    expect(poolsToAdd(pro(0.5), 'small')).toBe(1);
  });

  test('none for an operator account, or before the plan is known', () => {
    expect(poolsToAdd(ultra(null, 4), 'large')).toBe(0);
    expect(poolsToAdd(null, 'large')).toBe(0);
  });
});
