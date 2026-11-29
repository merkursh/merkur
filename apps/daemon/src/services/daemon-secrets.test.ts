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
import {
  createDaemonSecrets,
  type DaemonSecrets,
  type SecretDeliveryInput,
} from './daemon-secrets';

const SEAL: DaemonIdentitySeal = { backend: 'software', material: 'material' };
const ORIGIN = 'https://merkur.example';
const DAEMON = 'daemon-1';
const root = deriveUserAuthorizationSigningKey(new Uint8Array(32).fill(0x11));
/** The commitment the daemon's record names: the root its config pins. */
const ROOT_COMMITMENT = deriveUserRootKeyCommitment(root.publicKey);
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

const OTHER_CHALLENGE = Buffer.alloc(32, 9).toString('base64url');

/** What the fake custody opens: each sealed name, under exactly one challenge. */
type Sealed = Map<string, { challenge: string; plaintext: Uint8Array }>;

/**
 * A delivery the account's browser signed, for this daemon under `challenge`,
 * composed at `epoch` (the revision unless named).
 */
function signed(
  sealed: string,
  revision: number,
  challenge: string,
  overrides: {
    readonly certificate?: string;
    readonly daemonId?: string;
    readonly epoch?: number;
  } = {},
): SecretDeliveryInput {
  const epoch = overrides.epoch ?? revision;
  return {
    revision,
    epoch,
    sealed,
    certificate: overrides.certificate ?? CERTIFICATE,
    signature: signSecretDelivery(
      delegate,
      overrides.daemonId ?? DAEMON,
      new Uint8Array(Buffer.from(challenge, 'base64url')),
      epoch,
      new Uint8Array(Buffer.from(sealed, 'base64url')),
    ),
  };
}

function fakeCustody(sealed: Sealed) {
  const opened: string[] = [];
  return {
    opened,
    custody: {
      announce: () => Effect.succeed({ publicKey: 'key', signature: 'sig', p256Signature: 'p256' }),
      open: (_seal: DaemonIdentitySeal, _daemonId: string, challenge: string, name: string) => {
        opened.push(name);
        const entry = sealed.get(name);
        return entry === undefined || entry.challenge !== challenge
          ? Effect.fail(new IdentitySealError({ code: 'backend_failure' }))
          : Effect.succeed(Uint8Array.from(entry.plaintext));
      },
    },
  };
}

async function setup(revoked: readonly string[] = []) {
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
  const sealed: Sealed = new Map();
  const fake = fakeCustody(sealed);
  const secrets = await Effect.runPromise(
    createDaemonSecrets({
      daemonId: DAEMON,
      seal: SEAL,
      paths,
      config: Effect.succeed(config),
      custody: fake.custody,
    }),
  );
  let revision = 0;
  return {
    paths,
    secrets,
    opened: fake.opened,
    /**
     * What a browser does: reads the challenge the daemon announces and seals
     * `plaintext` under it, as the next revision, composed at `epoch` (the
     * revision unless named).
     */
    async seal(name: string, plaintext: Uint8Array, epoch?: number): Promise<SecretDeliveryInput> {
      const challenge = await challengeOf(secrets);
      sealed.set(name, { challenge, plaintext });
      revision += 1;
      return signed(name, revision, challenge, epoch === undefined ? {} : { epoch });
    },
  };
}

async function challengeOf(secrets: DaemonSecrets): Promise<string> {
  const announced = await Effect.runPromise(secrets.announcement);
  if (announced === null) throw new Error('no announcement');
  return announced.challenge;
}

const apply = (secrets: DaemonSecrets, delivery: SecretDeliveryInput) =>
  Effect.runPromise(secrets.apply(delivery));

// Base64url stand-ins for sealed deliveries; the fake custody opens them by name.
const FIRST = 'djEtc2VhbGVk';
const SECOND = 'djItc2VhbGVk';
const THIRD = 'djMtc2VhbGVk';
const BROKEN = 'YmFkLWVudHJpZXM';

describe('daemon secrets', () => {
  test('a delivery sealed under the held challenge is written for both shells, owner-only', async () => {
    const { paths, secrets, seal } = await setup();
    const before = await challengeOf(secrets);
    const held = await apply(secrets, await seal(FIRST, env([['TOKEN', "it's"]])));
    expect(held?.revision).toBe(1);
    // A new challenge, which the record holds, replaces the one it opened under.
    expect(held?.challenge).not.toBe(before);
    expect(held?.challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await challengeOf(secrets)).toBe(held?.challenge ?? '');
    expect(await readFile(paths.posix, 'utf8')).toBe("export TOKEN='it'\\''s'\n");
    expect(await readFile(paths.fish, 'utf8')).toBe("set -gx TOKEN 'it\\'s'\n");
    expect(JSON.parse(await readFile(paths.applied, 'utf8'))).toEqual({
      daemonId: DAEMON,
      root: ROOT_COMMITMENT,
      challenge: held?.challenge,
      epoch: 1,
    });
    for (const path of [paths.posix, paths.fish, paths.applied]) {
      expect((await stat(path)).mode & 0o777).toBe(0o600);
    }
    expect(await Bun.file(join(paths.codexHome, 'auth.json')).exists()).toBe(false);
  });

  test('a delivery no browser of the account signed is never opened', async () => {
    const { paths, secrets, opened } = await setup(['revoked-delegation']);
    const challenge = await challengeOf(secrets);
    const unsigned = {
      ...signed(FIRST, 1, challenge),
      signature: signed(SECOND, 1, challenge).signature,
    };
    for (const forged of [
      // Signed over other bytes, another challenge, or another daemon.
      unsigned,
      signed(FIRST, 1, OTHER_CHALLENGE),
      signed(FIRST, 1, challenge, { daemonId: 'daemon-2' }),
      // A delegation of another account, or one this daemon holds revoked.
      signed(FIRST, 1, challenge, { certificate: certificateFor('delegation-2', 'user-2') }),
      signed(FIRST, 1, challenge, { certificate: certificateFor('revoked-delegation') }),
      { ...signed(FIRST, 1, challenge), certificate: 'not json' },
    ]) {
      expect(await apply(secrets, forged)).toEqual({ revision: 0, challenge, refused: 1 });
    }
    expect(opened).toEqual([]);
    expect(await Bun.file(paths.posix).exists()).toBe(false);
  });

  test('a delivery sealed before the last one applied never applies, held back or replayed', async () => {
    const { paths, secrets, seal, opened } = await setup();
    // Both sealed while the daemon holds the same challenge; the server holds
    // the first back and delivers the second.
    const older = await seal(FIRST, env([['A', 'older']]));
    const newer = await seal(SECOND, env([['A', 'newer']]));
    const held = await apply(secrets, newer);
    expect(held?.revision).toBe(2);
    for (const late of [older, newer]) {
      expect(await apply(secrets, late)).toEqual({
        revision: 0,
        challenge: held?.challenge ?? '',
        refused: late.revision,
      });
    }
    // The signature covers the challenge, so neither is even opened.
    expect(opened).toEqual([SECOND]);
    expect(await readFile(paths.posix, 'utf8')).toBe("export A='newer'\n");
  });

  test('an older epoch is refused even under the challenge held: a copy of the secrets the server kept', async () => {
    const { paths, secrets, seal, opened } = await setup();
    const held = await apply(secrets, await seal(FIRST, env([['A', 'at five']]), 5));
    expect(held?.revision).toBe(1);
    // Sealed by a browser the server served the account's secrets as of epoch 4.
    const replayed = await seal(SECOND, env([['A', 'at four']]), 4);
    expect(await apply(secrets, replayed)).toEqual({
      revision: 0,
      challenge: held?.challenge ?? '',
      refused: 2,
    });
    expect(opened).toEqual([FIRST]);
    expect(await readFile(paths.posix, 'utf8')).toBe("export A='at five'\n");
    // The same epoch, as a browser reseals the same state, still applies.
    expect((await apply(secrets, await seal(THIRD, env([['A', 'again']]), 5)))?.revision).toBe(3);
  });

  test('a torn record keeps the Codex logins it still names, so they are removed later', async () => {
    const { paths, secrets, seal } = await setup();
    await apply(secrets, await seal(FIRST, env([], { codex: CODEX })));
    const [written] = JSON.parse(await readFile(paths.applied, 'utf8')).codexAuth;
    // A record of another shape, which names the login this machine wrote.
    await writeFile(paths.applied, JSON.stringify({ daemonId: DAEMON, codexAuth: [written] }));
    expect((await apply(secrets, await seal(SECOND, env([]))))?.revision).toBe(2);
    expect(await Bun.file(join(paths.codexHome, 'auth.json')).exists()).toBe(false);
  });

  test('a lost, torn or relinked record draws a new challenge, and what was sealed before stays shut', async () => {
    for (const record of [
      null,
      '{"daemonId":',
      JSON.stringify({
        daemonId: 'daemon-before-relink',
        root: ROOT_COMMITMENT,
        challenge: OTHER_CHALLENGE,
        epoch: 0,
      }),
      // The same id linked again under another account root: its epoch counts
      // another account's secrets, so it is not held here.
      JSON.stringify({
        daemonId: DAEMON,
        root: 'another-root',
        challenge: OTHER_CHALLENGE,
        epoch: 9,
      }),
      // 43 characters, but not canonical base64url of 32 bytes.
      JSON.stringify({ daemonId: DAEMON, challenge: `${'A'.repeat(42)}B` }),
    ]) {
      const { paths, secrets, seal } = await setup();
      const pending = await seal(FIRST, env([['A', 'x']]));
      const before = await challengeOf(secrets);
      if (record === null) await rm(paths.applied);
      else await writeFile(paths.applied, record);
      const after = await challengeOf(secrets);
      expect(after).not.toBe(before);
      expect(await apply(secrets, pending)).toEqual({
        revision: 0,
        challenge: after,
        refused: 1,
      });
      expect(await Bun.file(paths.posix).exists()).toBe(false);
      // Sealed again under the new challenge, it applies.
      expect((await apply(secrets, await seal(SECOND, env([['A', 'x']]))))?.revision).toBe(2);
    }
  });

  test('a delivery that does not open, or holds no valid environment, changes nothing', async () => {
    const { paths, secrets, seal } = await setup();
    const held = await apply(secrets, await seal(FIRST, env([['A', 'kept']])));
    const broken = await seal(BROKEN, new TextEncoder().encode('[["bad key","x"]]'));
    expect(await apply(secrets, broken)).toEqual({
      revision: 0,
      challenge: held?.challenge ?? '',
      refused: 2,
    });
    expect(await readFile(paths.posix, 'utf8')).toBe("export A='kept'\n");
    // Refused before anything was written: the challenge is unchanged.
    expect(await challengeOf(secrets)).toBe(held?.challenge ?? '');
  });

  test('an empty environment clears what the shells load', async () => {
    const { paths, secrets, seal } = await setup();
    await apply(secrets, await seal(FIRST, env([['A', 'x']])));
    expect((await apply(secrets, await seal(SECOND, env([]))))?.revision).toBe(2);
    expect(await readFile(paths.posix, 'utf8')).toBe('');
    expect(await readFile(paths.fish, 'utf8')).toBe('');
  });

  test('a Claude Code connection is one more variable for both shells', async () => {
    const { paths, secrets, seal } = await setup();
    expect(
      (await apply(secrets, await seal(FIRST, env([['A', 'x']], { claude: CLAUDE }))))?.revision,
    ).toBe(1);
    expect(await readFile(paths.posix, 'utf8')).toBe(
      `export A='x'\nexport CLAUDE_CODE_OAUTH_TOKEN='${CLAUDE.token}'\n`,
    );
    expect(await readFile(paths.fish, 'utf8')).toBe(
      `set -gx A 'x'\nset -gx CLAUDE_CODE_OAUTH_TOKEN '${CLAUDE.token}'\n`,
    );
    expect(await Bun.file(join(paths.codexHome, 'auth.json')).exists()).toBe(false);
  });

  test('a Codex connection is written as its file login, owner-only', async () => {
    const { paths, secrets, seal } = await setup();
    expect((await apply(secrets, await seal(FIRST, env([], { codex: CODEX }))))?.revision).toBe(1);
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
    const { paths, secrets, seal } = await setup();
    await apply(secrets, await seal(FIRST, env([['A', 'x']], { claude: CLAUDE, codex: CODEX })));
    expect(await readFile(paths.posix, 'utf8')).toContain('CLAUDE_CODE_OAUTH_TOKEN');
    expect(await Bun.file(join(paths.codexHome, 'auth.json')).exists()).toBe(true);

    const held = await apply(secrets, await seal(SECOND, env([['A', 'x']])));
    expect(held?.revision).toBe(2);
    expect(await readFile(paths.posix, 'utf8')).toBe("export A='x'\n");
    expect(await readFile(paths.fish, 'utf8')).toBe("set -gx A 'x'\n");
    expect(await Bun.file(join(paths.codexHome, 'auth.json')).exists()).toBe(false);
    // The store setting is harmless without a login and stays.
    expect(await readFile(join(paths.codexHome, 'config.toml'), 'utf8')).toBe(
      'cli_auth_credentials_store = "file"\n',
    );
    expect(JSON.parse(await readFile(paths.applied, 'utf8'))).toEqual({
      daemonId: DAEMON,
      root: ROOT_COMMITMENT,
      challenge: held?.challenge,
      epoch: 2,
    });
  });

  test("the user's own Codex login is never removed", async () => {
    const { paths, secrets, seal } = await setup();
    const auth = join(paths.codexHome, 'auth.json');
    const own = JSON.stringify({ auth_mode: 'chatgpt', tokens: { account_id: 'mine' } });
    await mkdir(paths.codexHome, { recursive: true });
    await writeFile(auth, own);
    await apply(secrets, await seal(FIRST, env([])));
    expect(await readFile(auth, 'utf8')).toBe(own);

    // A connection replaces it; the user logging in again afterwards makes it theirs.
    await apply(secrets, await seal(SECOND, env([], { codex: CODEX })));
    expect(await readFile(auth, 'utf8')).not.toBe(own);
    await writeFile(auth, own);
    expect((await apply(secrets, await seal(THIRD, env([]))))?.revision).toBe(3);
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
      const { paths, secrets, seal } = await setup();
      const config = join(paths.codexHome, 'config.toml');
      await mkdir(paths.codexHome, { recursive: true });
      await writeFile(config, before);
      expect((await apply(secrets, await seal(FIRST, env([], { codex: CODEX }))))?.revision).toBe(
        1,
      );
      expect(await readFile(config, 'utf8')).toBe(after);
    }
  });

  test('the challenge is replaced before anything is written, so a failed write never applies again', async () => {
    const { paths, secrets, seal } = await setup();
    const delivery = await seal(FIRST, env([['A', 'x']], { codex: CODEX }));
    const before = await challengeOf(secrets);
    // Codex's home cannot be made, so the write fails partway.
    await mkdir(join(paths.codexHome, '..'), { recursive: true });
    await writeFile(paths.codexHome, 'not a directory');
    const held = await apply(secrets, delivery);
    expect(held?.revision).toBe(0);
    // Reported refused, so no browser reseals it again and again onto this disk.
    expect(held?.refused).toBe(1);
    expect(held?.challenge).not.toBe(before);
    expect(await readFile(paths.posix, 'utf8')).toBe("export A='x'\n");
    // The same delivery is refused: a browser seals it again under the new challenge.
    expect(await apply(secrets, delivery)).toEqual({
      revision: 0,
      challenge: held?.challenge ?? '',
      refused: 1,
    });
  });

  test('a Codex login written before a crash is still known as written here', async () => {
    const renewed = { ...CODEX, accessToken: jwt('b'), refreshedAt: CODEX.refreshedAt + 1 };
    const { paths, secrets, seal } = await setup();
    await apply(secrets, await seal(FIRST, env([], { codex: CODEX })));
    const [written] = JSON.parse(await readFile(paths.applied, 'utf8')).codexAuth;
    // The renewed login fails partway: before anything changed on disk the
    // record named both the login there and the one about to replace it.
    const config = join(paths.codexHome, 'config.toml');
    await rm(config);
    await mkdir(config);
    expect((await apply(secrets, await seal(SECOND, env([], { codex: renewed }))))?.revision).toBe(
      0,
    );
    const pending = JSON.parse(await readFile(paths.applied, 'utf8'));
    expect(pending.codexAuth).toHaveLength(2);
    expect(pending.codexAuth[1]).toBe(written);
    expect((await apply(secrets, await seal(THIRD, env([]))))?.revision).toBe(3);
    expect(await Bun.file(join(paths.codexHome, 'auth.json')).exists()).toBe(false);
  });

  test('an unreadable record applies nothing and announces no challenge', async () => {
    const { paths, secrets, seal } = await setup();
    const delivery = await seal(FIRST, env([['A', 'x']]));
    await rm(paths.applied);
    await mkdir(paths.applied);
    expect(await apply(secrets, delivery)).toBeNull();
    expect(await Effect.runPromise(secrets.announcement)).toBeNull();
    expect(await Bun.file(paths.posix).exists()).toBe(false);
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
