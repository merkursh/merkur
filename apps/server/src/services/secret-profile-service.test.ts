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
  readonly challenge: string;
}

// SAFETY: the committed vector, written by merkur-e2e's own test, has these fields.
const vector = JSON.parse(
  await readFile(
    new URL('../../../../packages/shared/test-vectors/secret-delivery.json', import.meta.url),
    'utf8',
  ),
) as Vector;
const CHALLENGE = vector.challenge;
const NEXT_CHALLENGE = Buffer.alloc(32, 8).toString('base64url');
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

/** A box; `keyed` when its daemon has announced its key and challenge. */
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
      secret_challenge: keyed ? CHALLENGE : null,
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

/** A delivery alice's browser sealed and signed under `challenge`. */
const delivery = (
  deviceId: string,
  revision: number,
  certificateText = ALICE_CERTIFICATE,
  challenge = CHALLENGE,
): SecretDelivery => ({
  deviceId,
  revision,
  challenge,
  sealed: SEALED,
  certificate: certificateText,
  signature: signSecretDelivery(
    DELEGATE,
    deviceId,
    new Uint8Array(Buffer.from(challenge, 'base64url')),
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
    .select([
      'secret_delivery_revision',
      'secret_delivery',
      'secret_delivery_challenge',
      'secret_applied_revision',
      'secret_challenge',
    ])
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
}

const version = (id: string, next: number, ciphertext = 'B'.repeat(40)) => ({
  id,
  version: next,
  nonce: 'A'.repeat(16),
  ciphertext,
});

const boxList = (next: number, ciphertext = 'C'.repeat(40)) => ({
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
    expect(listed.boxList).toBeNull();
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
      profiles.write(ALICE, [version(PROFILE, 2, 'C'.repeat(40)), version(OTHER, 2)], null, [
        delivery('box-1', 1),
      ]),
    );
    const listed = await Effect.runPromise(profiles.list('alice'));
    expect(listed.profiles.map((profile) => [profile.id, profile.version])).toEqual([
      [PROFILE, 2],
      [OTHER, 2],
    ]);
    expect(await boxRow('box-1')).toEqual({
      secret_delivery_revision: 1,
      secret_delivery: SEALED,
      secret_delivery_challenge: CHALLENGE,
      secret_applied_revision: 0,
      secret_challenge: CHALLENGE,
    });
    expect(listed.boxes.find((box) => box.deviceId === 'box-1')).toMatchObject({
      deliveryKey: KEY,
      challenge: CHALLENGE,
      deliveryRevision: 1,
      deliveryChallenge: CHALLENGE,
      appliedRevision: 0,
    });
    expect(woken).toEqual(['alice']);
    expect(told).toEqual(['alice']);
  });

  test('a stale version, revision or challenge anywhere refuses the whole write', async () => {
    await addBox('box-1');
    const profiles = service();
    await Effect.runPromise(profiles.create('alice', PROFILE, SEALED_PROFILE));
    await Effect.runPromise(profiles.create('alice', OTHER, SEALED_PROFILE));
    for (const [written, list, deliveries, refusal] of [
      // Another browser saved the profile first.
      [[version(PROFILE, 3)], null, [], SecretProfileConflictError],
      // One of two profiles is stale: the other does not move either.
      [[version(PROFILE, 2), version(OTHER, 5)], null, [], SecretProfileConflictError],
      // The box list skips a version.
      [[version(PROFILE, 2)], boxList(2), [], SecretProfileConflictError],
      // A delivery skips a revision, repeats one, or names a box twice.
      [[version(PROFILE, 2)], null, [delivery('box-1', 2)], SecretDeliveryConflictError],
      [
        [version(PROFILE, 2)],
        null,
        [delivery('box-1', 1), delivery('box-1', 1)],
        SecretDeliveryConflictError,
      ],
      // Sealed under a challenge the daemon does not hold: it would never open.
      [
        [version(PROFILE, 2)],
        null,
        [delivery('box-1', 1, ALICE_CERTIFICATE, NEXT_CHALLENGE)],
        SecretDeliveryConflictError,
      ],
      // A sealed delivery of no possible length.
      [
        [version(PROFILE, 2)],
        null,
        [{ ...delivery('box-1', 1), sealed: 'AAAA' }],
        SecretDeliveryConflictError,
      ],
    ] as const) {
      expect(await failure(profiles.write(ALICE, written, list, deliveries))).toBeInstanceOf(
        refusal,
      );
    }
    const listed = await Effect.runPromise(profiles.list('alice'));
    expect(listed.profiles.map((profile) => profile.version)).toEqual([1, 1]);
    expect(listed.boxList).toBeNull();
    expect((await boxRow('box-1')).secret_delivery_revision).toBe(0);
    expect(woken).toEqual([]);
  });

  test('the box list moves by one version per write, for its own account only', async () => {
    const profiles = service();
    await Effect.runPromise(profiles.write(ALICE, [], boxList(1), []));
    expect((await Effect.runPromise(profiles.list('alice'))).boxList).toEqual(boxList(1));
    expect(await failure(profiles.write(ALICE, [], boxList(1, 'D'.repeat(40)), []))).toBeInstanceOf(
      SecretProfileConflictError,
    );
    await Effect.runPromise(profiles.write(ALICE, [], boxList(2, 'D'.repeat(40)), []));
    expect((await Effect.runPromise(profiles.list('alice'))).boxList).toEqual(
      boxList(2, 'D'.repeat(40)),
    );
    expect((await Effect.runPromise(profiles.list('bob'))).boxList).toBeNull();
  });

  test('a delivery the sending browser did not sign is refused before it is stored', async () => {
    await addBox('box-1');
    const profiles = service();
    for (const forged of [
      // Another browser's delegation, another account's, or not one at all.
      delivery('box-1', 1, certificate('alice', 'delegation-other')),
      delivery('box-1', 1, certificate('bob', 'delegation-a')),
      { ...delivery('box-1', 1), certificate: '\u0001' },
      // Signed under another challenge, or for another box.
      { ...delivery('box-1', 1, ALICE_CERTIFICATE, NEXT_CHALLENGE), challenge: CHALLENGE },
      { ...delivery('box-2', 1), deviceId: 'box-1' },
    ]) {
      expect(await failure(profiles.write(ALICE, [], null, [forged]))).toBeInstanceOf(
        SecretDeliveryUnauthorizedError,
      );
    }
    expect((await boxRow('box-1')).secret_delivery_revision).toBe(0);
  });

  test('only the account’s own boxes with an announced key and challenge receive a delivery', async () => {
    await addBox('bobs', 'bob');
    await addBox('silent', 'alice', false);
    const profiles = service();
    for (const deviceId of ['bobs', 'silent', 'nowhere']) {
      expect(
        await failure(profiles.write(ALICE, [], null, [delivery(deviceId, 1)])),
      ).toBeInstanceOf(SecretBoxNotFoundError);
    }
  });

  test('deleting a profile carries the deliveries that clear its boxes, in one step', async () => {
    await addBox('box-1');
    const profiles = service();
    await Effect.runPromise(profiles.create('alice', PROFILE, SEALED_PROFILE));
    await Effect.runPromise(
      profiles.write(ALICE, [version(PROFILE, 2)], null, [delivery('box-1', 1)]),
    );
    expect(await failure(profiles.remove(ALICE, PROFILE, [delivery('box-1', 5)]))).toBeInstanceOf(
      SecretDeliveryConflictError,
    );
    expect((await Effect.runPromise(profiles.list('alice'))).profiles).toHaveLength(1);
    await Effect.runPromise(profiles.remove(ALICE, PROFILE, [delivery('box-1', 2)]));
    expect((await boxRow('box-1')).secret_delivery_revision).toBe(2);
    expect((await Effect.runPromise(profiles.list('alice'))).profiles).toEqual([]);
    expect(await failure(profiles.remove(ALICE, PROFILE, []))).toBeInstanceOf(
      SecretProfileNotFoundError,
    );
  });

  test('another account cannot change or delete a profile', async () => {
    const profiles = service();
    await Effect.runPromise(profiles.create('alice', PROFILE, SEALED_PROFILE));
    expect(await failure(profiles.write(BOB, [version(PROFILE, 2)], null, []))).toBeInstanceOf(
      SecretProfileNotFoundError,
    );
    expect(await failure(profiles.remove(BOB, PROFILE, []))).toBeInstanceOf(
      SecretProfileNotFoundError,
    );
  });
});

describe('daemon secrets store', () => {
  const store = () =>
    createDaemonSecretsStore(db, (userId) =>
      Effect.sync(() => {
        told.push(userId);
      }),
    );

  test('a key is kept only when the identity on the row signed it, with its challenge', async () => {
    await addBox(vector.daemonId, 'alice', false);
    const secrets = store();
    const announced = { ...KEY, challenge: CHALLENGE };
    const forged = { ...announced, signature: `B${KEY.signature.slice(1)}` };
    expect(await Effect.runPromise(secrets.recordKey('alice', vector.daemonId, forged))).toBe(
      false,
    );
    expect(await Effect.runPromise(secrets.recordKey('alice', 'nobody', announced))).toBe(false);
    expect(told).toEqual([]);
    expect(await Effect.runPromise(secrets.recordKey('alice', vector.daemonId, announced))).toBe(
      true,
    );
    // Announced again on every registration: kept once, and browsers told once.
    expect(await Effect.runPromise(secrets.recordKey('alice', vector.daemonId, announced))).toBe(
      true,
    );
    expect(told).toEqual(['alice']);
    // A new challenge under the same key (a record lost) is kept, and told.
    expect(
      await Effect.runPromise(
        secrets.recordKey('alice', vector.daemonId, { ...announced, challenge: NEXT_CHALLENGE }),
      ),
    ).toBe(true);
    expect(told).toEqual(['alice', 'alice']);
    expect(await Effect.runPromise(secrets.recordKey('bob', vector.daemonId, announced))).toBe(
      false,
    );
    const row = await db
      .selectFrom('daemons')
      .select(['secret_key', 'secret_key_signature', 'secret_challenge'])
      .where('id', '=', vector.daemonId)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({
      secret_key: KEY.publicKey,
      secret_key_signature: KEY.signature,
      secret_challenge: NEXT_CHALLENGE,
    });
  });

  test('the latest delivery is sent only while its challenge is held, and applied revisions only move forward', async () => {
    await addBox('box-1');
    const secrets = store();
    expect(await Effect.runPromise(secrets.delivery('box-1'))).toBeNull();
    const profiles = service();
    await Effect.runPromise(profiles.write(ALICE, [], null, [delivery('box-1', 1)]));
    const second = delivery('box-1', 2);
    await Effect.runPromise(profiles.write(ALICE, [], null, [second]));
    expect(await Effect.runPromise(secrets.delivery('box-1'))).toEqual({
      revision: 2,
      sealed: SEALED,
      certificate: ALICE_CERTIFICATE,
      signature: second.signature,
    });
    // Past what was delivered, the revision does not move.
    await Effect.runPromise(
      secrets.recordHeld('alice', 'box-1', { revision: 9, challenge: CHALLENGE }),
    );
    expect((await boxRow('box-1')).secret_applied_revision).toBe(0);
    told = [];
    await Effect.runPromise(
      secrets.recordHeld('alice', 'box-1', { revision: 2, challenge: NEXT_CHALLENGE }),
    );
    await Effect.runPromise(
      secrets.recordHeld('alice', 'box-1', { revision: 1, challenge: NEXT_CHALLENGE }),
    );
    expect(await boxRow('box-1')).toMatchObject({
      secret_applied_revision: 2,
      secret_challenge: NEXT_CHALLENGE,
    });
    expect(told).toEqual(['alice']);
    // The stored delivery was sealed under the challenge the daemon replaced.
    expect(await Effect.runPromise(secrets.delivery('box-1'))).toBeNull();
  });

  test('a delivery refused under a replaced challenge is withheld, and shows stale', async () => {
    await addBox('box-1');
    const secrets = store();
    const profiles = service();
    await Effect.runPromise(profiles.write(ALICE, [], null, [delivery('box-1', 1)]));
    // The daemon lost its record: it applied nothing and holds a new challenge.
    await Effect.runPromise(
      secrets.recordHeld('alice', 'box-1', { revision: 0, challenge: NEXT_CHALLENGE }),
    );
    expect(await Effect.runPromise(secrets.delivery('box-1'))).toBeNull();
    const [box] = (await Effect.runPromise(profiles.list('alice'))).boxes;
    expect(box).toMatchObject({
      challenge: NEXT_CHALLENGE,
      deliveryRevision: 1,
      deliveryChallenge: CHALLENGE,
      appliedRevision: 0,
    });
    // Sealed again under the new challenge, it is sent.
    await Effect.runPromise(
      profiles.write(ALICE, [], null, [delivery('box-1', 2, ALICE_CERTIFICATE, NEXT_CHALLENGE)]),
    );
    expect((await Effect.runPromise(secrets.delivery('box-1')))?.revision).toBe(2);
  });
});
