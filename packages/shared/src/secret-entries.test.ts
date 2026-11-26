import { describe, expect, test } from 'bun:test';

import {
  encodeSecretEntries,
  MAX_SECRET_ENTRIES,
  parseSecretEntries,
  renderFishSecrets,
  renderPosixSecrets,
  SECRET_ENVIRONMENT_MAX_BYTES,
  type SecretEntry,
  secretEntriesProblem,
} from './secret-entries';

const AWKWARD = `it's a "quote" \\ back\\slash $HOME \`tick\`\nsecond line`;

describe('secret entries', () => {
  test('round-trip through the delivered encoding in their order', () => {
    const entries: SecretEntry[] = [
      ['GITHUB_TOKEN', 'ghp_x'],
      ['_AWKWARD', AWKWARD],
      ['EMPTY', ''],
    ];
    expect(parseSecretEntries(encodeSecretEntries(entries))).toEqual(entries);
  });

  test('refuse names a shell cannot export, repeats, NUL and oversize', () => {
    expect(secretEntriesProblem([['1ABC', 'x']])).toBe('invalid_key');
    expect(secretEntriesProblem([['A-B', 'x']])).toBe('invalid_key');
    expect(secretEntriesProblem([['A'.repeat(129), 'x']])).toBe('invalid_key');
    expect(
      secretEntriesProblem([
        ['A', 'x'],
        ['A', 'y'],
      ]),
    ).toBe('duplicate_key');
    expect(secretEntriesProblem([['A', 'x\0y']])).toBe('invalid_value');
    expect(
      secretEntriesProblem(
        Array.from(
          { length: MAX_SECRET_ENTRIES + 1 },
          (_, index): SecretEntry => [`K${index}`, ''],
        ),
      ),
    ).toBe('too_many');
    expect(secretEntriesProblem([['A', 'x'.repeat(SECRET_ENVIRONMENT_MAX_BYTES)]])).toBe(
      'too_large',
    );
    expect(() =>
      encodeSecretEntries([
        ['A', 'x'],
        ['A', 'y'],
      ]),
    ).toThrow();
  });

  test('parse refuses anything but an array of string pairs', () => {
    const encode = (value: readonly (readonly (string | number)[])[] | Record<string, never>) =>
      new TextEncoder().encode(JSON.stringify(value));
    for (const value of [{}, [['A']], [['A', 1]], [['A', 'x', 'y']], [['bad key', 'x']]]) {
      expect(parseSecretEntries(encode(value))).toBeNull();
    }
    expect(parseSecretEntries(new Uint8Array([0xff]))).toBeNull();
  });

  test('bash, zsh and fish read back exactly the value', async () => {
    const entries: SecretEntry[] = [['MERKUR_SECRET_TEST', AWKWARD]];
    const shells: Array<[string, string, string]> = [
      ['bash', renderPosixSecrets(entries), 'printf %s "$MERKUR_SECRET_TEST"'],
      ['zsh', renderPosixSecrets(entries), 'printf %s "$MERKUR_SECRET_TEST"'],
      ['fish', renderFishSecrets(entries), 'printf %s "$MERKUR_SECRET_TEST"'],
    ];
    for (const [shell, script, read] of shells) {
      if (Bun.which(shell) === null) continue;
      const child = Bun.spawn([shell, '-c', `${script}\n${read}`], {
        stdout: 'pipe',
        env: { PATH: process.env.PATH ?? '' },
      });
      expect(await new Response(child.stdout).text()).toBe(AWKWARD);
      expect(await child.exited).toBe(0);
    }
  });
});
