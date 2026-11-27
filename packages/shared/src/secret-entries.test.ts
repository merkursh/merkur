import { describe, expect, test } from 'bun:test';

import {
  BOX_DELIVERY_MAX_BYTES,
  type BoxConnections,
  type BoxDelivery,
  CLAUDE_CODE_TOKEN_KEY,
  encodeBoxDelivery,
  isOpenedSecretDelivery,
  MAX_SECRET_ENTRIES,
  parseBoxDelivery,
  renderFishSecrets,
  renderPosixSecrets,
  SECRET_ENVIRONMENT_MAX_BYTES,
  type SecretEntry,
  secretEntriesProblem,
} from './secret-entries';

const AWKWARD = `it's a "quote" \\ back\\slash $HOME \`tick\`\nsecond line`;

// Token-shaped values are built at runtime, so no literal looks like a credential.
const jwt = (fill: string, length = 12) =>
  ['eyJ', fill.repeat(length), '.', 'eyJ', fill.repeat(length), '.', fill.repeat(length)].join('');
const CLAUDE = { token: ['claude', 'oat', 'x'.repeat(24)].join('-') };
const CODEX = {
  accessToken: jwt('a'),
  idToken: jwt('i'),
  accountId: 'account-1',
  refreshedAt: 1_795_000_000_000,
};

/** A delivery as a browser that skipped the encoder's checks could seal it. */
interface UncheckedDelivery {
  readonly entries?: readonly (readonly (string | number)[])[] | Record<string, never>;
  readonly connections?:
    | BoxConnections
    | Readonly<Record<string, Readonly<Record<string, string | number>>>>;
  readonly extra?: number;
}

const encodeJson = (delivery: UncheckedDelivery) =>
  new TextEncoder().encode(JSON.stringify(delivery));

describe('box deliveries', () => {
  test('round-trip entries and connections in their order', () => {
    const delivery: BoxDelivery = {
      entries: [
        ['GITHUB_TOKEN', 'ghp_x'],
        ['_AWKWARD', AWKWARD],
        ['EMPTY', ''],
      ],
      connections: { claude: CLAUDE, codex: CODEX },
    };
    expect(parseBoxDelivery(encodeBoxDelivery(delivery))).toEqual(delivery);
    const bare: BoxDelivery = { entries: [], connections: {} };
    expect(parseBoxDelivery(encodeBoxDelivery(bare))).toEqual(bare);
  });

  test('carry only the box credential, whatever else the caller holds', () => {
    const codex = { ...CODEX, refreshToken: 'renewable', expiresAt: 1 };
    const bytes = encodeBoxDelivery({ entries: [], connections: { codex } });
    expect(parseBoxDelivery(bytes)).toEqual({ entries: [], connections: { codex: CODEX } });
    expect(new TextDecoder().decode(bytes)).not.toContain('renewable');
  });

  test('hold the whole delivery to 16 KiB and the entries to 8 KiB', () => {
    const entries: SecretEntry[] = [['A', 'x'.repeat(SECRET_ENVIRONMENT_MAX_BYTES - 16)]];
    const big = { ...CODEX, accessToken: jwt('a', 2_600), idToken: jwt('i', 2_600) };
    expect(() => encodeBoxDelivery({ entries, connections: { codex: CODEX } })).not.toThrow();
    expect(() => encodeBoxDelivery({ entries, connections: { codex: big } })).toThrow('too_large');
    const over = encodeJson({ entries, connections: { codex: big } });
    expect(over.byteLength).toBeGreaterThan(BOX_DELIVERY_MAX_BYTES);
    expect(parseBoxDelivery(over)).toBeNull();
    expect(() =>
      encodeBoxDelivery({
        entries: [['A', 'x'.repeat(SECRET_ENVIRONMENT_MAX_BYTES)]],
        connections: {},
      }),
    ).toThrow('too_large');
    // An opened delivery the largest size passes the custody's answer check.
    const largest = Buffer.alloc(BOX_DELIVERY_MAX_BYTES).toString('base64url');
    expect(isOpenedSecretDelivery({ plaintext: largest })).toBe(true);
    expect(isOpenedSecretDelivery({ plaintext: `${largest}AAAA` })).toBe(false);
  });

  test("refuse an entry that names the Claude Code connection's variable", () => {
    const entries: SecretEntry[] = [[CLAUDE_CODE_TOKEN_KEY, 'mine']];
    expect(secretEntriesProblem(entries)).toBe('reserved_key');
    expect(() => encodeBoxDelivery({ entries, connections: {} })).toThrow('reserved_key');
    expect(() => encodeBoxDelivery({ entries, connections: { claude: CLAUDE } })).toThrow(
      'reserved_key',
    );
    expect(parseBoxDelivery(encodeJson({ entries, connections: {} }))).toBeNull();
  });

  test('refuse connections of any other shape', () => {
    const refused: BoxConnections[] = [
      { claude: { token: '' } },
      { claude: { token: 'two words' } },
      { claude: { token: 'x'.repeat(4_097) } },
      { codex: { ...CODEX, accessToken: 'not-a-jwt' } },
      { codex: { ...CODEX, idToken: jwt('i').replace(/\.[^.]*$/, '.') } },
      { codex: { ...CODEX, accessToken: jwt('a', 2_800) } },
      { codex: { ...CODEX, accountId: '' } },
      { codex: { ...CODEX, accountId: 'x'.repeat(129) } },
      { codex: { ...CODEX, refreshedAt: 1.5 } },
      { codex: { ...CODEX, refreshedAt: -1 } },
      { codex: { ...CODEX, refreshedAt: Number.MAX_SAFE_INTEGER } },
    ];
    for (const connections of refused) {
      expect(() => encodeBoxDelivery({ entries: [], connections })).toThrow();
      expect(parseBoxDelivery(encodeJson({ entries: [], connections }))).toBeNull();
    }
    const malformed: UncheckedDelivery[] = [
      { connections: {} },
      { entries: [] },
      { entries: [], connections: { other: {} } },
      { entries: [], connections: { claude: { ...CLAUDE, extra: 'x' } } },
      { entries: [], connections: {}, extra: 1 },
      { entries: [['bad key', 'x']], connections: {} },
    ];
    for (const value of malformed) {
      expect(parseBoxDelivery(encodeJson(value))).toBeNull();
    }
    expect(parseBoxDelivery(new TextEncoder().encode('[]'))).toBeNull();
    expect(parseBoxDelivery(new Uint8Array([0xff]))).toBeNull();
  });
});

describe('secret entries', () => {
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
      encodeBoxDelivery({
        entries: [
          ['A', 'x'],
          ['A', 'y'],
        ],
        connections: {},
      }),
    ).toThrow();
  });

  test('parse refuses entries that are anything but an array of string pairs', () => {
    for (const entries of [{}, [['A']], [['A', 1]], [['A', 'x', 'y']], [['bad key', 'x']]]) {
      expect(parseBoxDelivery(encodeJson({ entries, connections: {} }))).toBeNull();
    }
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
