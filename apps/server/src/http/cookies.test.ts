import { describe, expect, test } from 'bun:test';

import {
  buildClearRefreshCookieHeader,
  buildRefreshCookieHeader,
  createRefreshCookieValue,
  readRefreshCookie,
} from './cookies';

function attributes(header: string): readonly string[] {
  return header.split(';').map((part) => part.trim());
}

describe('refresh cookie', () => {
  test('is set in the only shape a browser stores a __Host- cookie in', () => {
    const header = buildRefreshCookieHeader({
      value: createRefreshCookieValue('family', 'token'),
      maxAgeSeconds: 60,
    });
    const parts = attributes(header);

    expect(parts[0]).toBe('__Host-merkur_refresh=family.token');
    expect(parts).toContain('Path=/');
    expect(parts).toContain('Secure');
    expect(parts).toContain('HttpOnly');
    expect(parts).toContain('SameSite=Strict');
    expect(parts).toContain('Max-Age=60');
    // A `Domain` attribute, even one naming this host, makes a browser refuse the prefix.
    expect(parts.some((part) => part.toLowerCase().startsWith('domain'))).toBe(false);
  });

  test('is cleared on the same name and path it was set on', () => {
    const parts = attributes(buildClearRefreshCookieHeader());

    expect(parts[0]).toBe('__Host-merkur_refresh=');
    expect(parts).toContain('Path=/');
    expect(parts).toContain('Max-Age=0');
  });

  test('is read back from a request by its prefixed name alone', () => {
    expect(readRefreshCookie('other=1; __Host-merkur_refresh=family.token')).toEqual({
      refreshTokenId: 'family',
      refreshToken: 'token',
    });
    expect(readRefreshCookie('merkur_refresh=family.token')).toBeNull();
    expect(readRefreshCookie('__Host-merkur_refresh=')).toBeNull();
    expect(readRefreshCookie(null)).toBeNull();
  });
});
