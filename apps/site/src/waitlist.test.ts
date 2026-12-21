import { describe, expect, test } from 'bun:test';

import { codeOf, refusalOf } from './waitlist';

describe("the pricing section's waitlist", () => {
  test('takes a step on the 204 alone', () => {
    expect(refusalOf(204, 'address')).toBeNull();
    expect(refusalOf(204, 'code')).toBeNull();
    expect(refusalOf(200, 'address')).toBe('failed');
  });

  test('names the field a step asks for when the server refuses the request itself', () => {
    expect(refusalOf(400, 'address')).toBe('address_invalid');
    expect(refusalOf(400, 'code')).toBe('code_invalid');
    expect(refusalOf(409, 'code')).toBe('code_invalid');
  });

  test('says when to wait, when the list is closed, and when nothing reached the server', () => {
    expect(refusalOf(429, 'address')).toBe('rate_limited');
    expect(refusalOf(503, 'code')).toBe('unavailable');
    expect(refusalOf(0, 'address')).toBe('failed');
    expect(refusalOf(500, 'code')).toBe('failed');
  });

  test('reads a code as typed, spaces and all, and nothing else as one', () => {
    expect(codeOf('123456')).toBe('123456');
    expect(codeOf(' 123 456 ')).toBe('123456');
    for (const typed of ['', '12345', '1234567', '12345a', '١٢٣٤٥٦']) {
      expect([typed, codeOf(typed)]).toEqual([typed, null]);
    }
  });
});
