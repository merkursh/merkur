import { describe, expect, test } from 'bun:test';

import { takeWaitlistRoom } from './waitlist-url';

function history() {
  const replaced: string[] = [];
  return {
    replaced,
    replaceState(_data: null, _unused: string, url?: string | URL | null): void {
      replaced.push(String(url));
    },
  };
}

describe('waitlist address', () => {
  test('takes each room as the quarters it waits for and drops the parameter', () => {
    const ultra = history();
    expect(takeWaitlistRoom({ pathname: '/', search: '?waitlist=ultra', hash: '' }, ultra)).toBe(4);
    expect(ultra.replaced).toEqual(['/']);

    const mini = history();
    expect(takeWaitlistRoom({ pathname: '/', search: '?waitlist=mini', hash: '' }, mini)).toBe(1);
    expect(mini.replaced).toEqual(['/']);
  });

  test('keeps the rest of the address', () => {
    const recorded = history();
    takeWaitlistRoom({ pathname: '/', search: '?a=1&waitlist=mini&b=2', hash: '#x' }, recorded);
    expect(recorded.replaced).toEqual(['/?a=1&b=2#x']);
  });

  test('drops a room it does not know without joining anything', () => {
    const recorded = history();
    expect(takeWaitlistRoom({ pathname: '/', search: '?waitlist=large', hash: '' }, recorded)).toBe(
      null,
    );
    expect(recorded.replaced).toEqual(['/']);
  });

  test('leaves an address without the parameter alone', () => {
    const recorded = history();
    expect(takeWaitlistRoom({ pathname: '/', search: '?a=1', hash: '' }, recorded)).toBe(null);
    expect(recorded.replaced).toEqual([]);
  });
});
