import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DaemonConfig, DaemonIdentitySeal } from '@merkur/config';
import {
  type BoxConnections,
  encodeBoxDelivery,
  type SecretEntry,
} from '@merkur/shared/secret-entries';
import {
  createUserDelegationCertificate,
  deriveUserAuthorizationSigningKey,
  deriveUserRootKeyCommitment,
  encodeUserAuthorizationBytes,
  serializeUserDelegationCertificate,
  signSecretDelivery,
  USER_DELEGATION_LIFETIME_MS,
} from '@merkur/shared/user-authorization';
import { Effect } from 'effect';

import { IdentitySealError } from '../cli/identity-seal';
import { createDaemonSecrets, type SecretDeliveryInput } from './daemon-secrets';

const SEAL: DaemonIdentitySeal = { backend: 'software', material: 'material' };
const ORIGIN = 'https://merkur.example';
const DAEMON = 'daemon-1';
const root = deriveUserAuthorizationSigningKey(new Uint8Array(32).fill(0x11));
const delegate = deriveUserAuthorizationSigningKey(new Uint8Array(32).fill(0x22));

function certificateFor(delegationId: string, userId = 'user-1') {
  const now = Date.now();
  return serializeUserDelegationCertificate(
    createUserDelegationCertificate(
      {
        userId,
        rootKeyCommitment: deriveUserRootKeyCommitment(root.publicKey),
        delegationId,
        delegatePublicKey: encodeUserAuthorizationBytes(delegate.publicKey),
        scopes: ['terminal-session', 'session-revoke'],
        serverOrigin: ORIGIN,
        rootEpoch: 1,
        issuedAt: now - 1_000,
        expiresAt: now - 1_000 + USER_DELEGATION_LIFETIME_MS,
      },
      root,
      new Uint8Array(32).fill(0x33),
    ),
  );
}

const CERTIFICATE = certificateFor('delegation-1');

/** A delivery of these entries and connections, as a browser seals it. */
function env(entries: readonly SecretEntry[], connections: BoxConnections = {}): Uint8Array {
  return encodeBoxDelivery({ entries, connections });
}

// Token-shaped values are built at runtime, so no literal looks like a credential.
const jwt = (fill: string) =>
  ['eyJ', fill.repeat(12), '.', 'eyJ', fill.repeat(16), '.', fill.repeat(20)].join('');
const CLAUDE = { token: ['claude', 'oat', 'x'.repeat(24)].join('-') };
const CODEX = {
  accessToken: jwt('a'),
  idToken: jwt('i'),
  accountId: 'account-1',
  refreshedAt: Date.UTC(2026, 10, 27, 12, 0, 0),
};

/** A delivery the account's browser signed, for this daemon at `deliveryVersion`. */
function delivery(
  sealed: string,
  deliveryVersion: number,
  overrides: { readonly certificate?: string; readonly daemonId?: string } = {},
): SecretDeliveryInput {
  return {
    deliveryVersion,
    sealed,
    certificate: overrides.certificate ?? CERTIFICATE,
    signature: signSecretDelivery(
      delegate,
      overrides.daemonId ?? DAEMON,
      deliveryVersion,
      new Uint8Array(Buffer.from(sealed, 'base64url')),
    ),
  };
}

/** Each sealed string opens to the entries this map names, for exactly its version. */
function fakeCustody(deliveries: Map<string, { version: number; plaintext: Uint8Array }>) {
  const opened: number[] = [];
  return {
    opened,
    custody: {
      announce: () => Effect.succeed({ publicKey: 'key', signature: 'sig', p256Signature: 'p256' }),
      open: (_seal: DaemonIdentitySeal, _daemonId: string, version: number, sealed: string) => {
        opened.push(version);
        const entry = deliveries.get(sealed);
        return entry === undefined || entry.version !== version
          ? Effect.fail(new IdentitySealError({ code: 'backend_failure' }))
          : Effect.succeed(Uint8Array.from(entry.plaintext));
      },
    },
  };
}

async function setup(
  deliveries: Map<string, { version: number; plaintext: Uint8Array }>,
  revoked: readonly string[] = [],
) {
  const dir = await mkdtemp(join(tmpdir(), 'merkur-secrets-'));
  const paths = {
    posix: join(dir, 'secrets.env'),
    fish: join(dir, 'secrets.fish'),
    applied: join(dir, 'secrets-applied.json'),
    codexHome: join(dir, 'home', '.codex'),
  };
  const config: DaemonConfig = {
    daemon_id: DAEMON,
    server_origin: ORIGIN,
    daemon_identity_seal: SEAL,
    shell: '/bin/bash',
    webtransport_port: 4433,
    session_token_verify_key: 'verify-key',
    user_root_public_key: encodeUserAuthorizationBytes(root.publicKey),
    root_epoch: 1,
    daemon_binding: {
      userId: 'user-1',
      rootKeyCommitment: deriveUserRootKeyCommitment(root.publicKey),
      daemonId: DAEMON,
      daemonIdentityKeyCommitment: 'commitment',
      serverOrigin: ORIGIN,
      linkClaimId: 'claim-1',
      issuedAt: 1,
      signature: 'signature',
    },
    revoked_delegations: revoked.map((delegationId) => ({ delegationId, expiresAt: 0 })),
  };
  const fake = fakeCustody(deliveries);
  const secrets = await Effect.runPromise(
    createDaemonSecrets({
      daemonId: DAEMON,
      seal: SEAL,
      paths,
      config: Effect.succeed(config),
      custody: fake.custody,
    }),
  );
  return { paths, secrets, opened: fake.opened };
}

// Base64url stand-ins for sealed deliveries; the fake custody opens them by name.
const FIRST = 'djEtc2VhbGVk';
const SECOND = 'djItc2VhbGVk';
const BROKEN = 'YmFkLWVudHJpZXM';

describe('daemon secrets', () => {
  test('an authorized newer delivery is written for both shells, owner-only', async () => {
    const { paths, secrets } = await setup(
      new Map([[FIRST, { version: 1, plaintext: env([['TOKEN', "it's"]]) }]]),
    );
    expect(await Effect.runPromise(secrets.apply(delivery(FIRST, 1)))).toBe(1);
    expect(await readFile(paths.posix, 'utf8')).toBe("export TOKEN='it'\\''s'\n");
    expect(await readFile(paths.fish, 'utf8')).toBe("set -gx TOKEN 'it\\'s'\n");
    expect(JSON.parse(await readFile(paths.applied, 'utf8'))).toEqual({
      daemonId: DAEMON,
      deliveryVersion: 1,
    });
    for (const path of [paths.posix, paths.fish, paths.applied]) {
      expect((await stat(path)).mode & 0o777).toBe(0o600);
    }
    expect(await Bun.file(join(paths.codexHome, 'auth.json')).exists()).toBe(false);
  });

  test('a delivery no browser of the account signed is never opened', async () => {
    const { paths, secrets, opened } = await setup(
      new Map([[FIRST, { version: 1, plaintext: env([['A', 'x']]) }]]),
      ['revoked-delegation'],
    );
    const unsigned = { ...delivery(FIRST, 1), signature: delivery(SECOND, 1).signature };
    for (const forged of [
      // Signed over other bytes, another version, or another daemon.
      unsigned,
      { ...delivery(FIRST, 2), deliveryVersion: 1 },
      delivery(FIRST, 1, { daemonId: 'daemon-2' }),
      // A delegation of another account, or one this daemon holds revoked.
      delivery(FIRST, 1, { certificate: certificateFor('delegation-2', 'user-2') }),
      delivery(FIRST, 1, { certificate: certificateFor('revoked-delegation') }),
      { ...delivery(FIRST, 1), certificate: 'not json' },
    ]) {
      expect(await Effect.runPromise(secrets.apply(forged))).toBe(0);
    }
    expect(opened).toEqual([]);
    expect(await Bun.file(paths.posix).exists()).toBe(false);
  });

  test('a delivery no newer than the one held is refused without opening it', async () => {
    const { paths, secrets, opened } = await setup(
      new Map([
        [SECOND, { version: 2, plaintext: env([['A', 'two']]) }],
        [FIRST, { version: 1, plaintext: env([['A', 'one']]) }],
      ]),
    );
    expect(await Effect.runPromise(secrets.apply(delivery(SECOND, 2)))).toBe(2);
    expect(await Effect.runPromise(secrets.apply(delivery(FIRST, 1)))).toBe(2);
    expect(await Effect.runPromise(secrets.apply(delivery(SECOND, 2)))).toBe(2);
    expect(opened).toEqual([2]);
    expect(await readFile(paths.posix, 'utf8')).toBe("export A='two'\n");
  });

  test('a version recorded for another daemon id holds nothing for this one', async () => {
    const { paths, secrets } = await setup(
      new Map([[FIRST, { version: 1, plaintext: env([['A', 'x']]) }]]),
    );
    await writeFile(
      paths.applied,
      JSON.stringify({ daemonId: 'daemon-before-relink', deliveryVersion: 9 }),
    );
    expect(await Effect.runPromise(secrets.apply(delivery(FIRST, 1)))).toBe(1);
  });

  test('a delivery that does not open, or holds no valid environment, changes nothing', async () => {
    const { paths, secrets } = await setup(
      new Map([
        [FIRST, { version: 1, plaintext: env([['A', 'kept']]) }],
        [BROKEN, { version: 3, plaintext: new TextEncoder().encode('[["bad key","x"]]') }],
      ]),
    );
    expect(await Effect.runPromise(secrets.apply(delivery(FIRST, 1)))).toBe(1);
    // Sealed for another version: the version is authenticated, so it does not open.
    expect(await Effect.runPromise(secrets.apply(delivery(FIRST, 2)))).toBe(1);
    expect(await Effect.runPromise(secrets.apply(delivery(BROKEN, 3)))).toBe(1);
    expect(await readFile(paths.posix, 'utf8')).toBe("export A='kept'\n");
  });

  test('an empty environment clears what the shells load', async () => {
    const { paths, secrets } = await setup(
      new Map([
        [FIRST, { version: 1, plaintext: env([['A', 'x']]) }],
        [SECOND, { version: 2, plaintext: env([]) }],
      ]),
    );
    await Effect.runPromise(secrets.apply(delivery(FIRST, 1)));
    expect(await Effect.runPromise(secrets.apply(delivery(SECOND, 2)))).toBe(2);
    expect(await readFile(paths.posix, 'utf8')).toBe('');
    expect(await readFile(paths.fish, 'utf8')).toBe('');
  });

  test('a Claude Code connection is one more variable for both shells', async () => {
    const { paths, secrets } = await setup(
      new Map([[FIRST, { version: 1, plaintext: env([['A', 'x']], { claude: CLAUDE }) }]]),
    );
    expect(await Effect.runPromise(secrets.apply(delivery(FIRST, 1)))).toBe(1);
    expect(await readFile(paths.posix, 'utf8')).toBe(
      `export A='x'\nexport CLAUDE_CODE_OAUTH_TOKEN='${CLAUDE.token}'\n`,
    );
    expect(await readFile(paths.fish, 'utf8')).toBe(
      `set -gx A 'x'\nset -gx CLAUDE_CODE_OAUTH_TOKEN '${CLAUDE.token}'\n`,
    );
    expect(await Bun.file(join(paths.codexHome, 'auth.json')).exists()).toBe(false);
  });

  test('a Codex connection is written as its file login, owner-only', async () => {
    const { paths, secrets } = await setup(
      new Map([[FIRST, { version: 1, plaintext: env([], { codex: CODEX }) }]]),
    );
    expect(await Effect.runPromise(secrets.apply(delivery(FIRST, 1)))).toBe(1);
    const auth = join(paths.codexHome, 'auth.json');
    expect(JSON.parse(await readFile(auth, 'utf8'))).toEqual({
      auth_mode: 'chatgpt',
      OPENAI_API_KEY: null,
      tokens: {
        id_token: CODEX.idToken,
        access_token: CODEX.accessToken,
        refresh_token: '',
        account_id: CODEX.accountId,
      },
      last_refresh: '2026-11-27T12:00:00.000Z',
    });
    expect((await stat(auth)).mode & 0o777).toBe(0o600);
    expect((await stat(paths.codexHome)).mode & 0o777).toBe(0o700);
    expect(await readFile(join(paths.codexHome, 'config.toml'), 'utf8')).toBe(
      'cli_auth_credentials_store = "file"\n',
    );
    expect(await readFile(paths.posix, 'utf8')).toBe('');
    expect(JSON.parse(await readFile(paths.applied, 'utf8')).codexAuth).toHaveLength(1);
  });

  test('a delivery without connections removes what the last one wrote', async () => {
    const { paths, secrets } = await setup(
      new Map([
        [FIRST, { version: 1, plaintext: env([['A', 'x']], { claude: CLAUDE, codex: CODEX }) }],
        [SECOND, { version: 2, plaintext: env([['A', 'x']]) }],
      ]),
    );
    await Effect.runPromise(secrets.apply(delivery(FIRST, 1)));
    expect(await readFile(paths.posix, 'utf8')).toContain('CLAUDE_CODE_OAUTH_TOKEN');
    expect(await Bun.file(join(paths.codexHome, 'auth.json')).exists()).toBe(true);

    expect(await Effect.runPromise(secrets.apply(delivery(SECOND, 2)))).toBe(2);
    expect(await readFile(paths.posix, 'utf8')).toBe("export A='x'\n");
    expect(await readFile(paths.fish, 'utf8')).toBe("set -gx A 'x'\n");
    expect(await Bun.file(join(paths.codexHome, 'auth.json')).exists()).toBe(false);
    // The store setting is harmless without a login and stays.
    expect(await readFile(join(paths.codexHome, 'config.toml'), 'utf8')).toBe(
      'cli_auth_credentials_store = "file"\n',
    );
    expect(JSON.parse(await readFile(paths.applied, 'utf8'))).toEqual({
      daemonId: DAEMON,
      deliveryVersion: 2,
    });
  });

  test("the user's own Codex login is never removed", async () => {
    const { paths, secrets } = await setup(
      new Map([
        [FIRST, { version: 1, plaintext: env([]) }],
        [SECOND, { version: 2, plaintext: env([], { codex: CODEX }) }],
        ['djMtc2VhbGVk', { version: 3, plaintext: env([]) }],
      ]),
    );
    const auth = join(paths.codexHome, 'auth.json');
    const own = JSON.stringify({ auth_mode: 'chatgpt', tokens: { account_id: 'mine' } });
    await mkdir(paths.codexHome, { recursive: true });
    await writeFile(auth, own);
    await Effect.runPromise(secrets.apply(delivery(FIRST, 1)));
    expect(await readFile(auth, 'utf8')).toBe(own);

    // A connection replaces it; the user logging in again afterwards makes it theirs.
    await Effect.runPromise(secrets.apply(delivery(SECOND, 2)));
    expect(await readFile(auth, 'utf8')).not.toBe(own);
    await writeFile(auth, own);
    expect(await Effect.runPromise(secrets.apply(delivery('djMtc2VhbGVk', 3)))).toBe(3);
    expect(await readFile(auth, 'utf8')).toBe(own);
  });

  test("Codex's config gains the file store and keeps everything else", async () => {
    const cases: Array<[before: string, after: string]> = [
      [
        'model = "o3"\n\n[mcp_servers.docs]\ncommand = "docs"\n',
        'cli_auth_credentials_store = "file"\nmodel = "o3"\n\n[mcp_servers.docs]\ncommand = "docs"\n',
      ],
      [
        'model = "o3"\ncli_auth_credentials_store = "keyring" # chosen\n[profiles.x]\nmodel = "y"',
        'model = "o3"\ncli_auth_credentials_store = "file"\n[profiles.x]\nmodel = "y"',
      ],
      [
        '[profiles.x]\ncli_auth_credentials_store = "keyring"\n',
        'cli_auth_credentials_store = "file"\n[profiles.x]\ncli_auth_credentials_store = "keyring"\n',
      ],
      [
        '# mine\ncli_auth_credentials_store = "file"\n',
        '# mine\ncli_auth_credentials_store = "file"\n',
      ],
    ];
    for (const [before, after] of cases) {
      const { paths, secrets } = await setup(
        new Map([[FIRST, { version: 1, plaintext: env([], { codex: CODEX }) }]]),
      );
      const config = join(paths.codexHome, 'config.toml');
      await mkdir(paths.codexHome, { recursive: true });
      await writeFile(config, before);
      expect(await Effect.runPromise(secrets.apply(delivery(FIRST, 1)))).toBe(1);
      expect(await readFile(config, 'utf8')).toBe(after);
    }
  });

  test('the version is recorded only after everything else is written', async () => {
    const { paths, secrets } = await setup(
      new Map([[FIRST, { version: 1, plaintext: env([['A', 'x']], { codex: CODEX }) }]]),
    );
    // Codex's home cannot be made, so the delivery stays unapplied and comes again.
    await mkdir(join(paths.codexHome, '..'), { recursive: true });
    await writeFile(paths.codexHome, 'not a directory');
    expect(await Effect.runPromise(secrets.apply(delivery(FIRST, 1)))).toBe(0);
    expect(await readFile(paths.posix, 'utf8')).toBe("export A='x'\n");
    expect(await Bun.file(paths.applied).exists()).toBe(false);
  });

  test('a Codex login written before a crash is still known as written here', async () => {
    const renewed = { ...CODEX, accessToken: jwt('b'), refreshedAt: CODEX.refreshedAt + 1 };
    const { paths, secrets } = await setup(
      new Map([
        [FIRST, { version: 1, plaintext: env([], { codex: CODEX }) }],
        [SECOND, { version: 2, plaintext: env([], { codex: renewed }) }],
        ['djMtc2VhbGVk', { version: 3, plaintext: env([]) }],
      ]),
    );
    await Effect.runPromise(secrets.apply(delivery(FIRST, 1)));
    const [written] = JSON.parse(await readFile(paths.applied, 'utf8')).codexAuth;
    // The renewed login fails partway: before anything changed on disk the
    // record named both the login there and the one about to replace it.
    const config = join(paths.codexHome, 'config.toml');
    await rm(config);
    await mkdir(config);
    expect(await Effect.runPromise(secrets.apply(delivery(SECOND, 2)))).toBe(1);
    const pending = JSON.parse(await readFile(paths.applied, 'utf8'));
    expect(pending.deliveryVersion).toBe(1);
    expect(pending.codexAuth).toHaveLength(2);
    expect(pending.codexAuth[1]).toBe(written);
    expect(await Effect.runPromise(secrets.apply(delivery('djMtc2VhbGVk', 3)))).toBe(3);
    expect(await Bun.file(join(paths.codexHome, 'auth.json')).exists()).toBe(false);
  });

  test('the key is kept once announced, and asked again after a failure', async () => {
    let calls = 0;
    const dir = await mkdtemp(join(tmpdir(), 'merkur-secrets-'));
    const secrets = await Effect.runPromise(
      createDaemonSecrets({
        daemonId: DAEMON,
        seal: SEAL,
        paths: {
          posix: join(dir, 'a'),
          fish: join(dir, 'b'),
          applied: join(dir, 'c'),
          codexHome: join(dir, 'd'),
        },
        config: Effect.fail(new Error('unused')),
        custody: {
          announce: () =>
            Effect.suspend(() => {
              calls += 1;
              return calls === 1
                ? Effect.fail(new IdentitySealError({ code: 'binary_not_found' }))
                : Effect.succeed(null);
            }),
          open: () => Effect.die(new Error('unexpected open')),
        },
      }),
    );
    expect(await Effect.runPromise(secrets.announcement)).toBeNull();
    expect(await Effect.runPromise(secrets.announcement)).toBeNull();
    expect(await Effect.runPromise(secrets.announcement)).toBeNull();
    expect(calls).toBe(2);
  });
});
