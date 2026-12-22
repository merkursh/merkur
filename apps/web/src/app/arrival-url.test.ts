import { describe, expect, test } from 'bun:test';

import { type Arrival, takeArrival } from './arrival-url';

function history() {
  const replaced: string[] = [];
  return {
    replaced,
    replaceState(_data: null, _unused: string, url?: string | URL | null): void {
      replaced.push(String(url));
    },
  };
}

function keeper(start: Arrival | null = null) {
  let value = start;
  return {
    read: () => value,
    write(arrival: Arrival): boolean {
      value = arrival;
      return true;
    },
  };
}

const at = (search: string, hash = '') => ({ pathname: '/', search, hash });

describe('arrival address', () => {
  test('takes each room, drops the parameter and keeps it', () => {
    const ultra = history();
    const kept = keeper();
    expect(takeArrival(at('?waitlist=ultra'), ultra, kept)).toEqual('ultra');
    expect(ultra.replaced).toEqual(['/']);
    expect(kept.read()).toEqual('ultra');

    const mini = history();
    expect(takeArrival(at('?waitlist=mini'), mini, keeper())).toBe('mini');
    expect(mini.replaced).toEqual(['/']);
  });

  test('the waitlist email asks for Billing', () => {
    const recorded = history();
    expect(takeArrival(at('?billing'), recorded, keeper())).toEqual('billing');
    expect(recorded.replaced).toEqual(['/']);
  });

  test('keeps the rest of the address', () => {
    const recorded = history();
    takeArrival(at('?a=1&waitlist=mini&b=2', '#x'), recorded, keeper());
    expect(recorded.replaced).toEqual(['/?a=1&b=2#x']);
  });

  test('a reload finds what the address asked for before it', () => {
    const recorded = history();
    expect(takeArrival(at(''), recorded, keeper('billing'))).toEqual('billing');
    expect(recorded.replaced).toEqual([]);
  });

  test('drops a room it does not know without asking anything', () => {
    const recorded = history();
    expect(takeArrival(at('?waitlist=large'), recorded, keeper())).toBeNull();
    expect(recorded.replaced).toEqual(['/']);
  });

  test('leaves an address that asks nothing alone', () => {
    const recorded = history();
    expect(takeArrival(at('?a=1'), recorded, keeper())).toBeNull();
    expect(recorded.replaced).toEqual([]);
  });
});
