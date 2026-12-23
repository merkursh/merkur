import { describe, expect, test } from 'bun:test';
import type { BillingResponse } from '@merkur/shared/api-schema';

// The API client this module imports reads the page origin when it loads.
if (globalThis.location === undefined) {
  Object.defineProperty(globalThis, 'location', {
    value: { origin: 'https://merkur.test' },
    configurable: true,
  });
}
const {
  boxSoldOut,
  buysExtras,
  defaultBoxSize,
  inVisitorCurrency,
  paddleConverts,
  poolsFigure,
  price,
  quartersText,
  quartersToAdd,
  trialDaysLeft,
} = await import('./billing');

const DAY = 24 * 60 * 60 * 1000;

function ultra(total: number | null, used: number): BillingResponse {
  return {
    available: true,
    plan: 'ultra',
    trialEndsAt: 7 * DAY,
    unlimited: total === null,
    status: 'active',
    currency: 'USD',
    extraMachines: 0,
    extraQuarters: total === null ? 0 : Math.round(4 * total) - 4,
    pools: { total, used },
    machines: { used: 0, limit: 15 },
    periodEndsAt: null,
    cancelAt: null,
    ended: null,
    refunded: null,
    refund: null,
    room: 8,
    waitlist: 0,
    heldUntil: null,
  };
}

describe('prices', () => {
  test('a subscription reads in its own currency; none yet reads as Europe and the US pay', () => {
    expect(price(10, 'EUR')).toBe('€10');
    expect(price(10, 'USD')).toBe('$10');
    expect(price(10, null)).toBe('$10 / €10');
  });

  test('before a subscription, prices read in the currency Paddle would bill the visitor in', () => {
    const trial = { ...ultra(1, 0), plan: 'trial' as const, currency: null };
    expect(inVisitorCurrency(trial, 'EUR')?.currency).toBe('EUR');
    expect(inVisitorCurrency(trial, null)?.currency).toBeNull();
    // A subscription keeps the currency Paddle bills it in, wherever its owner is now.
    expect(inVisitorCurrency(ultra(1, 0), 'EUR')?.currency).toBe('USD');
    expect(inVisitorCurrency(null, 'EUR')).toBeNull();
  });

  test('a currency Paddle converts the dollar price into reads in dollars, named apart', () => {
    expect(price(39, 'GBP')).toBe('$39');
    expect(paddleConverts('GBP')).toBe(true);
    expect(paddleConverts('EUR')).toBe(false);
    expect(paddleConverts('USD')).toBe(false);
    expect(paddleConverts(null)).toBe(false);
  });
});

describe('quarter pools a new box needs', () => {
  test('none while the room left takes the box', () => {
    expect(quartersToAdd(ultra(1, 0), 'standard')).toBe(0);
    expect(quartersToAdd(ultra(1, 0.5), 'small')).toBe(0);
    expect(quartersToAdd(ultra(2, 0), 'large')).toBe(0);
  });

  test('just the quarters beyond the room left', () => {
    expect(quartersToAdd(ultra(1, 0.5), 'standard')).toBe(2);
    expect(quartersToAdd(ultra(1, 1), 'small')).toBe(2);
    expect(quartersToAdd(ultra(1, 0), 'large')).toBe(4);
    expect(quartersToAdd(ultra(1, 0.75), 'large')).toBe(7);
    expect(quartersToAdd(ultra(1, 1), 'mini')).toBe(1);
    expect(quartersToAdd(ultra(1, 0.75), 'mini')).toBe(0);
    expect(quartersToAdd(ultra(1, 0.75), 'small')).toBe(1);
  });

  test('Pro, with no room of its own, buys each box its room', () => {
    const pro = (total: number, used: number): BillingResponse => ({
      ...ultra(total, used),
      plan: 'pro',
      extraQuarters: Math.round(4 * total),
      machines: { used: 0, limit: 3 },
    });
    expect(quartersToAdd(pro(0, 0), 'mini')).toBe(1);
    expect(quartersToAdd(pro(0, 0), 'standard')).toBe(4);
    expect(quartersToAdd(pro(0.25, 0), 'mini')).toBe(0);
    expect(quartersToAdd(pro(0.25, 0.25), 'small')).toBe(2);
  });

  test('none for an operator account, or before the plan is known', () => {
    expect(quartersToAdd(ultra(null, 4), 'large')).toBe(0);
    expect(quartersToAdd(null, 'large')).toBe(0);
  });
});

describe('box room the hosts have sold out', () => {
  const soldOut = (view: BillingResponse) =>
    (['mini', 'small', 'standard', 'large'] as const).filter((size) => boxSoldOut(view, size));

  test('a size is sold out once the pools it needs are more than are on sale', () => {
    expect(soldOut({ ...ultra(1, 1), room: 0 })).toEqual(['mini', 'small', 'standard', 'large']);
    expect(soldOut({ ...ultra(1, 1), room: 2 })).toEqual(['standard', 'large']);
    // The room the account already holds is its own, whatever is on sale.
    expect(soldOut({ ...ultra(1, 0.5), room: 0 })).toEqual(['standard', 'large']);
    expect(soldOut({ ...ultra(1, 0), room: 4 })).toEqual([]);
  });

  test('an operator account, without pools, needs the whole size from the hosts', () => {
    expect(soldOut({ ...ultra(null, 0), room: 0 })).toEqual(['mini', 'small', 'standard', 'large']);
    expect(soldOut({ ...ultra(null, 3), room: 4 })).toEqual(['large']);
  });

  test('nothing is sold out before the plan is known', () => {
    expect(boxSoldOut(null, 'large')).toBe(false);
  });
});

describe('the size a new box starts on', () => {
  test('a Standard, or the largest that fits the room left without buying', () => {
    expect(defaultBoxSize(null, 'mini')).toBe('standard');
    expect(defaultBoxSize(ultra(1, 0), 'mini')).toBe('standard');
    expect(defaultBoxSize(ultra(1, 0.5), 'mini')).toBe('small');
    expect(defaultBoxSize(ultra(1, 1), 'mini')).toBe('standard');
    expect(defaultBoxSize(ultra(null, 0), 'mini')).toBe('standard');
  });

  test('never a sold-out size while another can be had', () => {
    expect(defaultBoxSize({ ...ultra(1, 1), room: 3 }, 'mini')).toBe('small');
    expect(defaultBoxSize({ ...ultra(1, 1), room: 1 }, 'mini')).toBe('mini');
    expect(defaultBoxSize({ ...ultra(null, 0), room: 2 }, 'mini')).toBe('small');
    expect(defaultBoxSize({ ...ultra(1, 1), room: 0 }, 'mini')).toBe('standard');
  });

  test("no smaller than the snapshot's", () => {
    expect(defaultBoxSize(ultra(1, 0.75), 'small')).toBe('standard');
    expect(defaultBoxSize(ultra(1, 0), 'large')).toBe('large');
    expect(defaultBoxSize({ ...ultra(1, 1), room: 0 }, 'large')).toBe('large');
  });
});

describe('room in words', () => {
  test('quarters read as pools and their fractions', () => {
    expect(quartersText(0)).toBe('No room');
    expect(quartersText(1)).toBe('¼ pool');
    expect(quartersText(2)).toBe('½ pool');
    expect(quartersText(4)).toBe('1 pool');
    expect(quartersText(5)).toBe('1¼ pools');
    expect(quartersText(8)).toBe('2 pools');
    expect([0, 3, 4, 5, 10].map(poolsFigure)).toEqual(['0', '¾', '1', '1¼', '2½']);
  });
});

describe('trial and plans', () => {
  test('only a paid plan buys machines and room', () => {
    expect(buysExtras(ultra(1, 0))).toBe(true);
    expect(buysExtras({ ...ultra(0, 0), plan: 'pro' })).toBe(true);
    expect(buysExtras({ ...ultra(0, 0), plan: 'trial' })).toBe(false);
    expect(buysExtras({ ...ultra(0, 0), plan: 'none' })).toBe(false);
    expect(buysExtras(ultra(null, 0))).toBe(false);
    expect(buysExtras(null)).toBe(false);
  });

  test('the trial counts its days up, and none once it ends', () => {
    const trial = { ...ultra(0, 0), plan: 'trial' as const, trialEndsAt: 7 * DAY };
    expect(trialDaysLeft(trial, 0)).toBe(7);
    expect(trialDaysLeft(trial, 6 * DAY + 1)).toBe(1);
    expect(trialDaysLeft(trial, 7 * DAY)).toBe(0);
    expect(trialDaysLeft(trial, 9 * DAY)).toBe(0);
  });
});
