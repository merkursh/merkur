import { afterEach, describe, expect, test } from 'bun:test';

import {
  forgetAnswers,
  keepingUnchanged,
  rememberAnswer,
  skeletonDelayLeft,
  skeletonShown,
  startingFrom,
} from './skeleton-hold';

const ADA = { session: { userId: 'ada' } };
const BOB = { session: { userId: 'bob' } };

afterEach(forgetAnswers);

describe('keepingUnchanged', () => {
  test('an answer that says the same thing is the one already on screen', () => {
    const before = { list: [{ id: 'a', size: 1 }], total: 1 };
    expect(keepingUnchanged(before, structuredClone(before))).toBe(before);
  });

  test('rows around one that left or arrived stay the same objects', () => {
    const [a, b, c] = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    const left = keepingUnchanged([a, b, c], [{ id: 'a' }, { id: 'c' }]);
    expect(left[0]).toBe(a);
    expect(left[1]).toBe(c);
    const arrived = keepingUnchanged([a, c], [{ id: 'new' }, { id: 'a' }, { id: 'c' }]);
    expect(arrived).toEqual([{ id: 'new' }, { id: 'a' }, { id: 'c' }]);
    expect(arrived[1]).toBe(a);
    expect(arrived[2]).toBe(c);
  });

  test('a changed row is a new object and its neighbours are not', () => {
    const before = [
      { id: 'a', name: 'one' },
      { id: 'b', name: 'two' },
    ];
    const next = keepingUnchanged(before, [
      { id: 'a', name: 'renamed' },
      { id: 'b', name: 'two' },
    ]);
    expect(next[0]).toEqual({ id: 'a', name: 'renamed' });
    expect(next[0]).not.toBe(before[0]);
    expect(next[1]).toBe(before[1]);
  });

  test('two equal rows never share one object', () => {
    const next = keepingUnchanged([{ id: 'a' }], [{ id: 'a' }, { id: 'a' }]);
    expect(next).toEqual([{ id: 'a' }, { id: 'a' }]);
    expect(next[0]).not.toBe(next[1]);
  });

  test('a key dropped, added or set to undefined is a change', () => {
    expect(keepingUnchanged<object>({ a: 1, b: 2 }, { a: 1 })).toEqual({ a: 1 });
    expect(keepingUnchanged<object>({ a: 1 }, { a: 1, b: undefined })).toHaveProperty('b');
  });

  test('bytes are taken as they come', () => {
    const next = new Uint8Array([1, 2]);
    expect(keepingUnchanged(new Uint8Array([1, 2]), next)).toBe(next);
  });
});

describe('rememberAnswer', () => {
  test('answers only the account that asked', () => {
    const memory = rememberAnswer<string>();
    memory.keep(ADA, 'hers');
    expect(startingFrom(memory, () => ADA)).toEqual({ loadingValue: 'hers' });
    expect(startingFrom(memory, () => BOB)).toBeUndefined();
    expect(startingFrom(memory, () => null)).toBeUndefined();
  });

  test('a write forgets one kind of answer, signing out every kind', () => {
    const one = rememberAnswer<string>();
    const two = rememberAnswer<string>();
    one.keep(ADA, '1');
    two.keep(ADA, '2');
    one.forget();
    expect(one.recall(ADA)).toBeUndefined();
    expect(two.recall(ADA)).toBe('2');
    forgetAnswers();
    expect(two.recall(ADA)).toBeUndefined();
  });
});

test('bones already on screen have no delay left', () => {
  const longAgo = performance.now() - 1_000;
  expect(skeletonShown(longAgo)).toBe(true);
  expect(skeletonDelayLeft(longAgo)).toBe(0);
  const now = performance.now();
  expect(skeletonShown(now)).toBe(false);
  expect(skeletonDelayLeft(now)).toBeGreaterThan(300);
});
