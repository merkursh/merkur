import { describe, expect, test } from 'bun:test';

import type { SecretProfile } from './secret-profiles';

// The API client this module imports reads the page origin when it loads.
if (globalThis.location === undefined) {
  Object.defineProperty(globalThis, 'location', {
    value: { origin: 'https://merkur.test' },
    configurable: true,
  });
}
const { importEntries, secretBoxStatus } = await import('./secret-profiles');

function profile(name: string, entries: SecretProfile['entries']): SecretProfile {
  return { id: name, version: 1, name, entries, recipients: [], updatedAt: 0 };
}

describe('importing profiles', () => {
  test('a later profile wins a shared name, and the replaced names are listed', () => {
    const merged = importEntries([
      profile('base', [
        ['GITHUB_TOKEN', 'old'],
        ['REGION', 'eu'],
      ]),
      profile('work', [
        ['GITHUB_TOKEN', 'new'],
        ['REGION', 'eu'],
        ['OPENAI_API_KEY', 'sk'],
      ]),
    ]);
    expect(merged.entries).toEqual([
      ['GITHUB_TOKEN', 'new'],
      ['REGION', 'eu'],
      ['OPENAI_API_KEY', 'sk'],
    ]);
    // An identical value replaces nothing worth naming.
    expect(merged.overridden).toEqual(['GITHUB_TOKEN']);
  });
});

describe('box status', () => {
  const status = (
    profileId: string | null,
    deliveryRevision: number,
    appliedRevision: number,
    keyed: boolean,
    challenge: string | null = 'challenge',
  ) => secretBoxStatus({ deliveryRevision, appliedRevision, challenge }, profileId, keyed);

  test('says what the box holds, never more than it confirmed', () => {
    expect(status(null, 0, 0, false)).toBe('none');
    // Cleared, and the box confirmed the empty environment.
    expect(status(null, 3, 3, true)).toBe('none');
    // Cleared, not yet confirmed.
    expect(status(null, 3, 2, true)).toBe('sending');
    // Chosen at creation, no key yet, or a key that did not verify here.
    expect(status('p', 0, 0, false)).toBe('waiting-for-box');
    expect(status('p', 2, 2, false)).toBe('waiting-for-box');
    // Keyed, but nothing sealed yet: the next pass seals it.
    expect(status('p', 0, 0, true)).toBe('waiting-for-box');
    expect(status('p', 2, 1, true)).toBe('sending');
    expect(status('p', 2, 2, true)).toBe('synced');
    // Keyed, but its daemon has announced no challenge to seal under yet.
    expect(status('p', 0, 0, true, null)).toBe('waiting-for-box');
  });
});
