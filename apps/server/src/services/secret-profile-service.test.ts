import { beforeEach, describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { MAX_SECRET_PROFILES, type SecretDelivery } from '@merkur/shared/api-schema';
import {
  createUserDelegationCertificate,
  deriveUserAuthorizationSigningKey,
  deriveUserRootKeyCommitment,
  encodeUserAuthorizationBytes,
  serializeUserDelegationCertificate,
  signSecretDelivery,
  USER_DELEGATION_LIFETIME_MS,
} from '@merkur/shared/user-authorization';
import { Effect, Result } from 'effect';
import type { Kysely } from 'kysely';

import { createMigratedKyselyDatabase } from '../db/migrate';
import type { DatabaseSchema } from '../db/types';
import { createDaemonSecretsStore } from './daemon-secrets-store';
import {
  SecretBoxNotFoundError,
  SecretDeliveryConflictError,
  SecretDeliveryUnauthorizedError,
} from './secret-deliveries';
import {
  createSecretProfileService,
  SecretProfileConflictError,
  SecretProfileLimitError,
  SecretProfileNotFoundError,
} from './secret-profile-service';

interface Vector {
  readonly daemonId: string;
  readonly identityPublicKey: string;
  readonly identityP256PublicKey: string;
  readonly publicKey: string;
  readonly signature: string;
  readonly p256Signature: string;
  readonly sealed: string;
}

// SAFETY: the committed vector, written by merkur-e2e's own test, has these fields.
const vector = JSON.parse(
  await readFile(
    new URL('../../../../packages/shared/test-vectors/secret-delivery.json', import.meta.url),
    'utf8',
  ),
) as Vector;
const KEY = {
  publicKey: vector.publicKey,
  signature: vector.signature,
  p256Signature: vector.p256Signature,
};
const SEALED = vector.sealed;
const PROFILE = 'a'.repeat(32);
const OTHER = 'b'.repeat(32);
const SEALED_PROFILE = { nonce: 'A'.repeat(16), ciphertext: 'B'.repeat(40) };

let db: Kysely<DatabaseSchema>;
let woken: string[];
let told: string[];

beforeEach(async () => {
  db = await createMigratedKyselyDatabase<DatabaseSchema>(':memory:');
  for (const id of ['alice', 'bob'] as const) {
    await db
      .insertInto('users')
      .values({
        id,
        username: id,
        opaque_registration_record: 'record',
        root_public_key: encodeUserAuthorizationBytes(ROOTS[id].publicKey),
        root_key_commitment: deriveUserRootKeyCommitment(ROOTS[id].publicKey),
        root_epoch: 1,
        root_envelope_nonce: 'nonce',
        root_envelope_ciphertext: 'ciphertext',
        created_at: 0,
      })
      .execute();
  }
  woken = [];
  told = [];
});

async function addBox(id: string, userId = 'alice', keyed = true): Promise<void> {
  await db
    .insertInto('daemons')
    .values({
      id,
      user_id: userId,
      name: id,
      platform: 'linux',
      box_id: `box-${id}`,
      daemon_binding_json: '{}',
      daemon_identity_key_commitment: 'commitment',
      daemon_identity_public_key: vector.identityPublicKey,
      daemon_identity_p256_public_key: vector.identityP256PublicKey,
      identity_seal_backend: 'software',
      secret_key: keyed ? KEY.publicKey : null,
      secret_key_signature: keyed ? KEY.signature : null,
      secret_key_p256_signature: keyed ? KEY.p256Signature : null,
    })
    .execute();
}

function service() {
  return createSecretProfileService(db, {
    deliveriesChanged: (userId) =>
      Effect.sync(() => {
        woken.push(userId);
      }),
    profilesChanged: (userId) =>
      Effect.sync(() => {
        told.push(userId);
      }),
  });
}

const ORIGIN = 'https://merkur.example';
const ROOTS = {
  alice: deriveUserAuthorizationSigningKey(new Uint8Array(32).fill(0x11)),
  bob: deriveUserAuthorizationSigningKey(new Uint8Array(32).fill(0x12)),
};
const DELEGATE = deriveUserAuthorizationSigningKey(new Uint8Array(32).fill(0x22));
const ALICE = { userId: 'alice', delegationId: 'delegation-a' };
const BOB = { userId: 'bob', delegationId: 'delegation-b' };

/** A delegation the account root signed, as a browser holds it. */
function certificate(userId: 'alice' | 'bob', delegationId: string): string {
  const now = Date.now();
  return serializeUserDelegationCertificate(
    createUserDelegationCertificate(
      {
        userId,
        rootKeyCommitment: deriveUserRootKeyCommitment(ROOTS[userId].publicKey),
        delegationId,
        delegatePublicKey: encodeUserAuthorizationBytes(DELEGATE.publicKey),
        scopes: ['terminal-session', 'session-revoke'],
        serverOrigin: ORIGIN,
        rootEpoch: 1,
        issuedAt: now - 1_000,
        expiresAt: now - 1_000 + USER_DELEGATION_LIFETIME_MS,
      },
      ROOTS[userId],
      new Uint8Array(32).fill(0x33),
    ),
  );
}

const ALICE_CERTIFICATE = certificate('alice', 'delegation-a');

/** A delivery alice's browser sealed and signed. */
const delivery = (
  deviceId: string,
  version: number,
  certificateText = ALICE_CERTIFICATE,
): SecretDelivery => ({
  deviceId,
  version,
  sealed: SEALED,
  certificate: certificateText,
  signature: signSecretDelivery(
    DELEGATE,
    deviceId,
    version,
    new Uint8Array(Buffer.from(SEALED, 'base64url')),
  ),
});

async function failure<A, E>(effect: Effect.Effect<A, E>): Promise<E> {
  const result = await Effect.runPromise(Effect.result(effect));
  if (!Result.isFailure(result)) throw new Error('expected a failure');
  return result.failure;
}

async function boxRow(id: string) {
  return db
    .selectFrom('daemons')
    .select(['secret_delivery_version', 'secret_delivery', 'secret_applied_version'])
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
}

const version = (id: string, next: number, ciphertext = 'B'.repeat(40)) => ({
  id,
  version: next,
  nonce: 'A'.repeat(16),
  ciphertext,
});

describe('secret profiles', () => {
  test('a profile is created at version 1 and listed as the ciphertext it was given', async () => {
    const profiles = service();
    await Effect.runPromise(profiles.create('alice', PROFILE, SEALED_PROFILE));
    const listed = await Effect.runPromise(profiles.list('alice'));
    expect(listed.profiles).toEqual([
      { id: PROFILE, version: 1, ...SEALED_PROFILE, updatedAt: expect.any(Number) },
    ]);
    expect((await Effect.runPromise(profiles.list('bob'))).profiles).toEqual([]);
    expect(await failure(profiles.create('bob', PROFILE, SEALED_PROFILE))).toBeInstanceOf(
      SecretProfileConflictError,
    );
    expect(told).toEqual(['alice']);
  });

  test('an account keeps at most its limit of profiles', async () => {
    const profiles = service();
    for (let index = 0; index < MAX_SECRET_PROFILES; index += 1) {
      await Effect.runPromise(
        profiles.create('alice', index.toString(16).padStart(32, '0'), SEALED_PROFILE),
      );
    }
    expect(await failure(profiles.create('alice', OTHER, SEALED_PROFILE))).toBeInstanceOf(
      SecretProfileLimitError,
    );
  });

  test('a write moves profiles and deliveries by one, and wakes the daemons and browsers', async () => {
    await addBox('box-1');
    await addBox('box-2');
    const profiles = service();
    await Effect.runPromise(profiles.create('alice', PROFILE, SEALED_PROFILE));
    await Effect.runPromise(profiles.create('alice', OTHER, SEALED_PROFILE));
    told = [];
    // A box moves from one profile to the other: both change, in one step.
    await Effect.runPromise(
      profiles.write(
        ALICE,
        [version(PROFILE, 2, 'C'.repeat(40)), version(OTHER, 2)],
        [delivery('box-1', 1)],
      ),
    );
    const listed = await Effect.runPromise(profiles.list('alice'));
    expect(listed.profiles.map((profile) => [profile.id, profile.version])).toEqual([
      [PROFILE, 2],
      [OTHER, 2],
    ]);
    expect(await boxRow('box-1')).toEqual({
      secret_delivery_version: 1,
      secret_delivery: SEALED,
      secret_applied_version: 0,
    });
    expect(listed.boxes.find((box) => box.deviceId === 'box-1')).toMatchObject({
      deliveryKey: KEY,
      deliveryVersion: 1,
      appliedVersion: 0,
    });
    expect(woken).toEqual(['alice']);
    expect(told).toEqual(['alice']);
  });

  test('a stale version anywhere refuses the whole write', async () => {
    await addBox('box-1');
    const profiles = service();
    await Effect.runPromise(profiles.create('alice', PROFILE, SEALED_PROFILE));
    await Effect.runPromise(profiles.create('alice', OTHER, SEALED_PROFILE));
    for (const [written, deliveries, refusal] of [
      // Another browser saved the profile first.
      [[version(PROFILE, 3)], [], SecretProfileConflictError],
      // One of two profiles is stale: the other does not move either.
      [[version(PROFILE, 2), version(OTHER, 5)], [], SecretProfileConflictError],
      // A delivery skips a version, repeats one, or names a box twice.
      [[version(PROFILE, 2)], [delivery('box-1', 2)], SecretDeliveryConflictError],
      [
        [version(PROFILE, 2)],
        [delivery('box-1', 1), delivery('box-1', 1)],
        SecretDeliveryConflictError,
      ],
      // A sealed delivery of no possible length.
      [
        [version(PROFILE, 2)],
        [{ ...delivery('box-1', 1), sealed: 'AAAA' }],
        SecretDeliveryConflictError,
      ],
    ] as const) {
      expect(await failure(profiles.write(ALICE, written, deliveries))).toBeInstanceOf(refusal);
    }
    const listed = await Effect.runPromise(profiles.list('alice'));
    expect(listed.profiles.map((profile) => profile.version)).toEqual([1, 1]);
    expect((await boxRow('box-1')).secret_delivery_version).toBe(0);
    expect(woken).toEqual([]);
  });

  test('a delivery the sending browser did not sign is refused before it is stored', async () => {
    await addBox('box-1');
    const profiles = service();
    for (const forged of [
      // Another browser's delegation, another account's, or not one at all.
      delivery('box-1', 1, certificate('alice', 'delegation-other')),
      delivery('box-1', 1, certificate('bob', 'delegation-a')),
      { ...delivery('box-1', 1), certificate: '\u0001' },
      // Signed for another version or box.
      { ...delivery('box-1', 2), version: 1 },
      { ...delivery('box-2', 1), deviceId: 'box-1' },
    ]) {
      expect(await failure(profiles.write(ALICE, [], [forged]))).toBeInstanceOf(
        SecretDeliveryUnauthorizedError,
      );
    }
    expect((await boxRow('box-1')).secret_delivery_version).toBe(0);
  });

  test('only the account’s own boxes with an announced key receive a delivery', async () => {
    await addBox('bobs', 'bob');
    await addBox('silent', 'alice', false);
    const profiles = service();
    for (const deviceId of ['bobs', 'silent', 'nowhere']) {
      expect(await failure(profiles.write(ALICE, [], [delivery(deviceId, 1)]))).toBeInstanceOf(
        SecretBoxNotFoundError,
      );
    }
  });

  test('deleting a profile carries the deliveries that clear its boxes, in one step', async () => {
    await addBox('box-1');
    const profiles = service();
    await Effect.runPromise(profiles.create('alice', PROFILE, SEALED_PROFILE));
    await Effect.runPromise(profiles.write(ALICE, [version(PROFILE, 2)], [delivery('box-1', 1)]));
    expect(await failure(profiles.remove(ALICE, PROFILE, [delivery('box-1', 5)]))).toBeInstanceOf(
      SecretDeliveryConflictError,
    );
    expect((await Effect.runPromise(profiles.list('alice'))).profiles).toHaveLength(1);
    await Effect.runPromise(profiles.remove(ALICE, PROFILE, [delivery('box-1', 2)]));
    expect((await boxRow('box-1')).secret_delivery_version).toBe(2);
    expect((await Effect.runPromise(profiles.list('alice'))).profiles).toEqual([]);
    expect(await failure(profiles.remove(ALICE, PROFILE, []))).toBeInstanceOf(
      SecretProfileNotFoundError,
    );
  });

  test('another account cannot change or delete a profile', async () => {
    const profiles = service();
    await Effect.runPromise(profiles.create('alice', PROFILE, SEALED_PROFILE));
    expect(await failure(profiles.write(BOB, [version(PROFILE, 2)], []))).toBeInstanceOf(
      SecretProfileNotFoundError,
    );
    expect(await failure(profiles.remove(BOB, PROFILE, []))).toBeInstanceOf(
      SecretProfileNotFoundError,
    );
  });
});

describe('daemon secrets store', () => {
  test('a key is kept only when the identity on the row signed it', async () => {
    await addBox(vector.daemonId, 'alice', false);
    const store = createDaemonSecretsStore(db, (userId) =>
      Effect.sync(() => {
        told.push(userId);
      }),
    );
    const forged = { ...KEY, signature: `B${KEY.signature.slice(1)}` };
    expect(await Effect.runPromise(store.recordKey('alice', vector.daemonId, forged))).toBe(false);
    expect(await Effect.runPromise(store.recordKey('alice', 'nobody', KEY))).toBe(false);
    expect(told).toEqual([]);
    expect(await Effect.runPromise(store.recordKey('alice', vector.daemonId, KEY))).toBe(true);
    // Announced again on every registration: kept once, and browsers told once.
    expect(await Effect.runPromise(store.recordKey('alice', vector.daemonId, KEY))).toBe(true);
    expect(told).toEqual(['alice']);
    expect(await Effect.runPromise(store.recordKey('bob', vector.daemonId, KEY))).toBe(false);
    const row = await db
      .selectFrom('daemons')
      .select(['secret_key', 'secret_key_signature'])
      .where('id', '=', vector.daemonId)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ secret_key: KEY.publicKey, secret_key_signature: KEY.signature });
  });

  test('the latest delivery is read, and applied versions only move forward within it', async () => {
    await addBox('box-1');
    const store = createDaemonSecretsStore(db, (userId) =>
      Effect.sync(() => {
        told.push(userId);
      }),
    );
    expect(await Effect.runPromise(store.delivery('box-1'))).toBeNull();
    const profiles = service();
    await Effect.runPromise(profiles.write(ALICE, [], [delivery('box-1', 1)]));
    const second = delivery('box-1', 2);
    await Effect.runPromise(profiles.write(ALICE, [], [second]));
    expect(await Effect.runPromise(store.delivery('box-1'))).toEqual({
      version: 2,
      sealed: SEALED,
      certificate: ALICE_CERTIFICATE,
      signature: second.signature,
    });
    await Effect.runPromise(store.recordApplied('alice', 'box-1', 9));
    expect((await boxRow('box-1')).secret_applied_version).toBe(0);
    await Effect.runPromise(store.recordApplied('alice', 'box-1', 2));
    await Effect.runPromise(store.recordApplied('alice', 'box-1', 1));
    expect((await boxRow('box-1')).secret_applied_version).toBe(2);
  });
});
