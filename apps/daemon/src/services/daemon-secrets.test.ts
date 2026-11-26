import { describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DaemonConfig, DaemonIdentitySeal } from '@merkur/config';
import { encodeSecretEntries } from '@merkur/shared/secret-entries';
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
      new Map([[FIRST, { version: 1, plaintext: encodeSecretEntries([['TOKEN', "it's"]]) }]]),
    );
    expect(await Effect.runPromise(secrets.apply(delivery(FIRST, 1)))).toBe(1);
    expect(await readFile(paths.posix, 'utf8')).toBe("export TOKEN='it'\\''s'\n");
    expect(await readFile(paths.fish, 'utf8')).toBe("set -gx TOKEN 'it\\'s'\n");
    expect(JSON.parse(await readFile(paths.applied, 'utf8'))).toEqual({
      daemonId: DAEMON,
      deliveryVersion: 1,
    });
    for (const path of Object.values(paths)) {
      expect((await stat(path)).mode & 0o777).toBe(0o600);
    }
  });

  test('a delivery no browser of the account signed is never opened', async () => {
    const { paths, secrets, opened } = await setup(
      new Map([[FIRST, { version: 1, plaintext: encodeSecretEntries([['A', 'x']]) }]]),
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
        [SECOND, { version: 2, plaintext: encodeSecretEntries([['A', 'two']]) }],
        [FIRST, { version: 1, plaintext: encodeSecretEntries([['A', 'one']]) }],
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
      new Map([[FIRST, { version: 1, plaintext: encodeSecretEntries([['A', 'x']]) }]]),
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
        [FIRST, { version: 1, plaintext: encodeSecretEntries([['A', 'kept']]) }],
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
        [FIRST, { version: 1, plaintext: encodeSecretEntries([['A', 'x']]) }],
        [SECOND, { version: 2, plaintext: encodeSecretEntries([]) }],
      ]),
    );
    await Effect.runPromise(secrets.apply(delivery(FIRST, 1)));
    expect(await Effect.runPromise(secrets.apply(delivery(SECOND, 2)))).toBe(2);
    expect(await readFile(paths.posix, 'utf8')).toBe('');
    expect(await readFile(paths.fish, 'utf8')).toBe('');
  });

  test('the key is kept once announced, and asked again after a failure', async () => {
    let calls = 0;
    const dir = await mkdtemp(join(tmpdir(), 'merkur-secrets-'));
    const secrets = await Effect.runPromise(
      createDaemonSecrets({
        daemonId: DAEMON,
        seal: SEAL,
        paths: { posix: join(dir, 'a'), fish: join(dir, 'b'), applied: join(dir, 'c') },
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
