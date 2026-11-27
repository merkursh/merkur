import { describe, expect, test } from 'bun:test';

import { stateAfter, transactionFrom } from './pay';

describe('the checkout page', () => {
  test('opens only the transaction its address names in Paddle’s shape', () => {
    expect(transactionFrom('?_ptxn=txn_01hv8xabc')).toBe('txn_01hv8xabc');
    for (const search of [
      '',
      '?_ptxn=',
      '?_ptxn=sub_01abc',
      '?_ptxn=txn_01abc%22%3E',
      '?ptxn=txn_1',
    ]) {
      expect([search, transactionFrom(search)]).toEqual([search, null]);
    }
  });

  test('says paid once Paddle completes, and closed only before that', () => {
    expect(stateAfter({ name: 'checkout.completed' }, 'opening')).toBe('done');
    expect(stateAfter({ name: 'checkout.closed' }, 'opening')).toBe('closed');
    expect(stateAfter({ name: 'checkout.closed' }, 'done')).toBeNull();
    expect(stateAfter({ name: 'checkout.loaded' }, 'opening')).toBeNull();
    expect(stateAfter({}, 'opening')).toBeNull();
  });
});
