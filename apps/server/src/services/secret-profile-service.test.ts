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
  signSecretsIndex,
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
const ALICE = { userId: 'alice', delegationId: 'delegation-a' } as const;
const BOB = { userId: 'bob', delegationId: 'delegation-b' } as const;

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

/**
 * A delivery alice's browser sealed and signed under `challenge`, composed at
 * secrets index version `epoch`.
 */
const delivery = (
  deviceId: string,
  revision: number,
  epoch: number,
  certificateText = ALICE_CERTIFICATE,
  challenge = CHALLENGE,
): SecretDelivery => ({
  deviceId,
  revision,
  challenge,
  epoch,
  sealed: SEALED,
  certificate: certificateText,
  signature: signSecretDelivery(
    DELEGATE,
    deviceId,
    new Uint8Array(Buffer.from(challenge, 'base64url')),
    epoch,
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
      'secret_delivery_epoch',
      'secret_delivery_delegation',
      'secret_delivery_refused',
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

/** The sealed secrets index's version `next`, as the server keeps it. */
const stored = (next: number, ciphertext = 'C'.repeat(40)) => ({
  version: next,
  nonce: 'A'.repeat(16),
  ciphertext,
});

/** The sealed secrets index's version `next`, as `browser` signs and writes it. */
const index = (
  next: number,
  ciphertext = 'C'.repeat(40),
  browser: { readonly userId: 'alice' | 'bob'; readonly delegationId: string } = ALICE,
) => ({
  ...stored(next, ciphertext),
  certificate: certificate(browser.userId, browser.delegationId),
  signature: signSecretsIndex(
    DELEGATE,
    browser.userId,
    next,
    new Uint8Array(Buffer.from('A'.repeat(16), 'base64url')),
    new Uint8Array(Buffer.from(ciphertext, 'base64url')),
  ),
});

describe('secret profiles', () => {
  test('a profile is created at version 1, with the index that names it', async () => {
    const profiles = service();
    await Effect.runPromise(profiles.create(ALICE, PROFILE, SEALED_PROFILE, index(1)));
    const listed = await Effect.runPromise(profiles.list(ALICE));
    expect(listed.profiles).toEqual([
      { id: PROFILE, version: 1, ...SEALED_PROFILE, updatedAt: expect.any(Number) },
    ]);
    expect(listed.index).toEqual(stored(1));
    expect((await Effect.runPromise(profiles.list(BOB))).profiles).toEqual([]);
    expect(
      await failure(profiles.create(BOB, PROFILE, SEALED_PROFILE, index(1, undefined, BOB))),
    ).toBeInstanceOf(SecretProfileConflictError);
    // An index that skips a version refuses the profile with it.
    expect(await failure(profiles.create(ALICE, OTHER, SEALED_PROFILE, index(3)))).toBeInstanceOf(
      SecretDeliveryConflictError,
    );
    expect((await Effect.runPromise(profiles.list(ALICE))).profiles).toHaveLength(1);
    expect(told).toEqual(['alice']);
  });

  test('an account keeps at most its limit of profiles', async () => {
    const profiles = service();
    for (let count = 0; count < MAX_SECRET_PROFILES; count += 1) {
      await Effect.runPromise(
        profiles.create(
          ALICE,
          count.toString(16).padStart(32, '0'),
          SEALED_PROFILE,
          index(count + 1),
        ),
      );
    }
    expect(
      await failure(profiles.create(ALICE, OTHER, SEALED_PROFILE, index(MAX_SECRET_PROFILES + 1))),
    ).toBeInstanceOf(SecretProfileLimitError);
  });

  test('a write moves profiles, the index and deliveries by one, and wakes the daemons and browsers', async () => {
    await addBox('box-1');
    await addBox('box-2');
    const profiles = service();
    await Effect.runPromise(profiles.create(ALICE, PROFILE, SEALED_PROFILE, index(1)));
    await Effect.runPromise(profiles.create(ALICE, OTHER, SEALED_PROFILE, index(2)));
    told = [];
    // A box moves from one profile to the other: both change, in one step.
    await Effect.runPromise(
      profiles.write(ALICE, [version(PROFILE, 2, 'C'.repeat(40)), version(OTHER, 2)], index(3), [
        delivery('box-1', 1, 3),
      ]),
    );
    const listed = await Effect.runPromise(profiles.list(ALICE));
    expect(listed.profiles.map((profile) => [profile.id, profile.version])).toEqual([
      [PROFILE, 2],
      [OTHER, 2],
    ]);
    expect(listed.index?.version).toBe(3);
    expect(await boxRow('box-1')).toEqual({
      secret_delivery_revision: 1,
      secret_delivery: SEALED,
      secret_delivery_challenge: CHALLENGE,
      secret_delivery_epoch: 3,
      secret_delivery_delegation: 'delegation-a',
      secret_delivery_refused: 0,
      secret_applied_revision: 0,
      secret_challenge: CHALLENGE,
    });
    expect(listed.boxes.find((box) => box.deviceId === 'box-1')).toMatchObject({
      deliveryKey: KEY,
      challenge: CHALLENGE,
      deliveryRevision: 1,
      deliveryChallenge: CHALLENGE,
      appliedRevision: 0,
      deliveryRefused: false,
      refusedHere: false,
    });
    expect(woken).toEqual(['alice']);
    expect(told).toEqual(['alice']);
  });

  test('a stale version, index, revision, epoch or challenge anywhere refuses the whole write', async () => {
    await addBox('box-1');
    const profiles = service();
    await Effect.runPromise(profiles.create(ALICE, PROFILE, SEALED_PROFILE, index(1)));
    await Effect.runPromise(profiles.create(ALICE, OTHER, SEALED_PROFILE, index(2)));
    for (const [written, sealedIndex, deliveries, refusal] of [
      // Another browser saved the profile first.
      [[version(PROFILE, 3)], index(3), [], SecretProfileConflictError],
      // One of two profiles is stale: the other does not move either.
      [[version(PROFILE, 2), version(OTHER, 5)], index(3), [], SecretProfileConflictError],
      // A profile changes without the index that names it.
      [[version(PROFILE, 2)], null, [], SecretProfileConflictError],
      // The index skips a version, or repeats one.
      [[version(PROFILE, 2)], index(4), [], SecretDeliveryConflictError],
      [[version(PROFILE, 2)], index(2), [], SecretDeliveryConflictError],
      // A delivery of another epoch than the index the write leaves.
      [[version(PROFILE, 2)], index(3), [delivery('box-1', 1, 2)], SecretDeliveryConflictError],
      // A delivery skips a revision, repeats one, or names a box twice.
      [[version(PROFILE, 2)], index(3), [delivery('box-1', 2, 3)], SecretDeliveryConflictError],
      [
        [version(PROFILE, 2)],
        index(3),
        [delivery('box-1', 1, 3), delivery('box-1', 1, 3)],
        SecretDeliveryConflictError,
      ],
      // Sealed under a challenge the daemon does not hold: it would never open.
      [
        [version(PROFILE, 2)],
        index(3),
        [delivery('box-1', 1, 3, ALICE_CERTIFICATE, NEXT_CHALLENGE)],
        SecretDeliveryConflictError,
      ],
      // A sealed delivery of no possible length.
      [
        [version(PROFILE, 2)],
        index(3),
        [{ ...delivery('box-1', 1, 3), sealed: 'AAAA' }],
        SecretDeliveryConflictError,
      ],
    ] as const) {
      expect(await failure(profiles.write(ALICE, written, sealedIndex, deliveries))).toBeInstanceOf(
        refusal,
      );
    }
    const listed = await Effect.runPromise(profiles.list(ALICE));
    expect(listed.profiles.map((profile) => profile.version)).toEqual([1, 1]);
    expect(listed.index?.version).toBe(2);
    expect((await boxRow('box-1')).secret_delivery_revision).toBe(0);
    expect(woken).toEqual([]);
  });

  test('the index moves by one version per write, for its own account only', async () => {
    const profiles = service();
    await Effect.runPromise(profiles.write(ALICE, [], index(1), []));
    expect((await Effect.runPromise(profiles.list(ALICE))).index).toEqual(stored(1));
    expect(await failure(profiles.write(ALICE, [], index(1, 'D'.repeat(40)), []))).toBeInstanceOf(
      SecretDeliveryConflictError,
    );
    await Effect.runPromise(profiles.write(ALICE, [], index(2, 'D'.repeat(40)), []));
    expect((await Effect.runPromise(profiles.list(ALICE))).index).toEqual(
      stored(2, 'D'.repeat(40)),
    );
    expect((await Effect.runPromise(profiles.list(BOB))).index).toBeNull();
  });

  test('a delivery the sending browser did not sign is refused before it is stored', async () => {
    await addBox('box-1');
    const profiles = service();
    await Effect.runPromise(profiles.write(ALICE, [], index(1), []));
    for (const forged of [
      // Another browser's delegation, another account's, or not one at all.
      delivery('box-1', 1, 1, certificate('alice', 'delegation-other')),
      delivery('box-1', 1, 1, certificate('bob', 'delegation-a')),
      { ...delivery('box-1', 1, 1), certificate: '\u0001' },
      // Signed under another challenge, for another epoch, or for another box.
      { ...delivery('box-1', 1, 1, ALICE_CERTIFICATE, NEXT_CHALLENGE), challenge: CHALLENGE },
      { ...delivery('box-1', 1, 2), epoch: 1 },
      { ...delivery('box-2', 1, 1), deviceId: 'box-1' },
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
    await Effect.runPromise(profiles.write(ALICE, [], index(1), []));
    for (const deviceId of ['bobs', 'silent', 'nowhere']) {
      expect(
        await failure(profiles.write(ALICE, [], null, [delivery(deviceId, 1, 1)])),
      ).toBeInstanceOf(SecretBoxNotFoundError);
    }
  });

  test('deleting a profile carries the index and the deliveries that clear its boxes, in one step', async () => {
    await addBox('box-1');
    const profiles = service();
    await Effect.runPromise(profiles.create(ALICE, PROFILE, SEALED_PROFILE, index(1)));
    await Effect.runPromise(
      profiles.write(ALICE, [version(PROFILE, 2)], index(2), [delivery('box-1', 1, 2)]),
    );
    expect(
      await failure(profiles.remove(ALICE, PROFILE, index(3), [delivery('box-1', 5, 3)])),
    ).toBeInstanceOf(SecretDeliveryConflictError);
    expect((await Effect.runPromise(profiles.list(ALICE))).profiles).toHaveLength(1);
    await Effect.runPromise(profiles.remove(ALICE, PROFILE, index(3), [delivery('box-1', 2, 3)]));
    expect((await boxRow('box-1')).secret_delivery_revision).toBe(2);
    expect((await Effect.runPromise(profiles.list(ALICE))).profiles).toEqual([]);
    expect(await failure(profiles.remove(ALICE, PROFILE, index(4), []))).toBeInstanceOf(
      SecretProfileNotFoundError,
    );
  });

  test('another account cannot change or delete a profile', async () => {
    const profiles = service();
    await Effect.runPromise(profiles.create(ALICE, PROFILE, SEALED_PROFILE, index(1)));
    const bobs = index(1, undefined, BOB);
    expect(await failure(profiles.write(BOB, [version(PROFILE, 2)], bobs, []))).toBeInstanceOf(
      SecretProfileNotFoundError,
    );
    // Bob's own index is untouched by the write refused above.
    expect(await failure(profiles.remove(BOB, PROFILE, bobs, []))).toBeInstanceOf(
      SecretProfileNotFoundError,
    );
  });

  test('an index the sending browser did not sign is refused: an access token alone writes none', async () => {
    const profiles = service();
    const signed = index(1);
    for (const forged of [
      // Signed over other bytes, for another account, or by another delegation.
      { ...signed, ciphertext: 'D'.repeat(40) },
      index(1, undefined, BOB),
      index(1, undefined, { userId: 'alice', delegationId: 'delegation-other' }),
      { ...signed, certificate: '\u0001' },
      { ...signed, signature: index(2).signature },
    ]) {
      expect(await failure(profiles.write(ALICE, [], forged, []))).toBeInstanceOf(
        SecretDeliveryUnauthorizedError,
      );
    }
    expect((await Effect.runPromise(profiles.list(ALICE))).index).toBeNull();
    await Effect.runPromise(profiles.write(ALICE, [], signed, []));
    expect((await Effect.runPromise(profiles.list(ALICE))).index).toEqual(stored(1));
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

  test('the latest delivery is sent with its epoch while its challenge is held, and applied revisions only move forward', async () => {
    await addBox('box-1');
    const secrets = store();
    expect(await Effect.runPromise(secrets.delivery('box-1'))).toBeNull();
    const profiles = service();
    await Effect.runPromise(profiles.write(ALICE, [], index(1), []));
    await Effect.runPromise(profiles.write(ALICE, [], null, [delivery('box-1', 1, 1)]));
    const second = delivery('box-1', 2, 1);
    await Effect.runPromise(profiles.write(ALICE, [], null, [second]));
    expect(await Effect.runPromise(secrets.delivery('box-1'))).toEqual({
      revision: 2,
      epoch: 1,
      sealed: SEALED,
      certificate: ALICE_CERTIFICATE,
      signature: second.signature,
    });
    // Past what was delivered, the revision does not move.
    await Effect.runPromise(
      secrets.recordHeld('alice', 'box-1', { revision: 9, challenge: CHALLENGE, refused: 0 }),
    );
    expect((await boxRow('box-1')).secret_applied_revision).toBe(0);
    told = [];
    await Effect.runPromise(
      secrets.recordHeld('alice', 'box-1', {
        revision: 2,
        challenge: NEXT_CHALLENGE,
        refused: 0,
      }),
    );
    await Effect.runPromise(
      secrets.recordHeld('alice', 'box-1', {
        revision: 1,
        challenge: NEXT_CHALLENGE,
        refused: 0,
      }),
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
    await Effect.runPromise(profiles.write(ALICE, [], index(1), []));
    await Effect.runPromise(profiles.write(ALICE, [], null, [delivery('box-1', 1, 1)]));
    // The daemon lost its record: it applied nothing and holds a new challenge.
    await Effect.runPromise(
      secrets.recordHeld('alice', 'box-1', {
        revision: 0,
        challenge: NEXT_CHALLENGE,
        refused: 0,
      }),
    );
    expect(await Effect.runPromise(secrets.delivery('box-1'))).toBeNull();
    const [box] = (await Effect.runPromise(profiles.list(ALICE))).boxes;
    expect(box).toMatchObject({
      challenge: NEXT_CHALLENGE,
      deliveryRevision: 1,
      deliveryChallenge: CHALLENGE,
      appliedRevision: 0,
    });
    // Sealed again under the new challenge, it is sent.
    await Effect.runPromise(
      profiles.write(ALICE, [], null, [delivery('box-1', 2, 1, ALICE_CERTIFICATE, NEXT_CHALLENGE)]),
    );
    expect((await Effect.runPromise(secrets.delivery('box-1')))?.revision).toBe(2);
  });

  test('a refused delivery is withheld, and each delegation reseals it once per challenge', async () => {
    await addBox('box-1');
    const secrets = store();
    const profiles = service();
    const OTHER_BROWSER = { userId: 'alice', delegationId: 'delegation-c' } as const;
    const otherCertificate = certificate('alice', 'delegation-c');
    const refusedHere = async (browser: typeof ALICE | typeof OTHER_BROWSER) =>
      (await Effect.runPromise(profiles.list(browser))).boxes[0]?.refusedHere;
    await Effect.runPromise(profiles.write(ALICE, [], index(1), []));
    await Effect.runPromise(profiles.write(ALICE, [], null, [delivery('box-1', 1, 1)]));
    told = [];
    await Effect.runPromise(
      secrets.recordHeld('alice', 'box-1', { revision: 0, challenge: CHALLENGE, refused: 1 }),
    );
    expect(told).toEqual(['alice']);
    expect(await Effect.runPromise(secrets.delivery('box-1'))).toBeNull();
    expect((await Effect.runPromise(profiles.list(ALICE))).boxes[0]?.deliveryRefused).toBe(true);
    // Refused for this delegation, not yet for the other, which reseals.
    expect(await refusedHere(ALICE)).toBe(true);
    expect(await refusedHere(OTHER_BROWSER)).toBe(false);
    await Effect.runPromise(
      profiles.write(OTHER_BROWSER, [], null, [delivery('box-1', 2, 1, otherCertificate)]),
    );
    expect((await boxRow('box-1')).secret_delivery_refused).toBe(0);
    expect((await Effect.runPromise(secrets.delivery('box-1')))?.revision).toBe(2);
    // The daemon refuses that one too: now neither reseals, and nothing loops.
    await Effect.runPromise(
      secrets.recordHeld('alice', 'box-1', { revision: 0, challenge: CHALLENGE, refused: 2 }),
    );
    expect(await refusedHere(ALICE)).toBe(true);
    expect(await refusedHere(OTHER_BROWSER)).toBe(true);
    // A failed write after the daemon moved its challenge is still refused,
    // and stays so: a stale delivery no delegation reseals twice.
    await Effect.runPromise(profiles.write(ALICE, [], null, [delivery('box-1', 3, 1)]));
    await Effect.runPromise(
      secrets.recordHeld('alice', 'box-1', { revision: 0, challenge: NEXT_CHALLENGE, refused: 3 }),
    );
    expect((await boxRow('box-1')).secret_delivery_refused).toBe(1);
    expect(await refusedHere(ALICE)).toBe(true);
    // A delivery that applies forgets the refusals before it.
    await Effect.runPromise(
      profiles.write(OTHER_BROWSER, [], null, [
        delivery('box-1', 4, 1, otherCertificate, NEXT_CHALLENGE),
      ]),
    );
    await Effect.runPromise(
      secrets.recordHeld('alice', 'box-1', { revision: 4, challenge: CHALLENGE, refused: 0 }),
    );
    expect(await refusedHere(ALICE)).toBe(false);
    expect(await refusedHere(OTHER_BROWSER)).toBe(false);
  });

  test('a refusal marks only the revision refused, not a newer one written since', async () => {
    await addBox('box-1');
    const secrets = store();
    const profiles = service();
    await Effect.runPromise(profiles.write(ALICE, [], index(1), []));
    await Effect.runPromise(profiles.write(ALICE, [], null, [delivery('box-1', 1, 1)]));
    await Effect.runPromise(profiles.write(ALICE, [], null, [delivery('box-1', 2, 1)]));
    // The daemon's refusal of revision 1 arrives after revision 2 was stored.
    await Effect.runPromise(
      secrets.recordHeld('alice', 'box-1', { revision: 0, challenge: CHALLENGE, refused: 1 }),
    );
    expect((await boxRow('box-1')).secret_delivery_refused).toBe(0);
    expect((await Effect.runPromise(secrets.delivery('box-1')))?.revision).toBe(2);
    expect((await Effect.runPromise(profiles.list(ALICE))).boxes[0]?.refusedHere).toBe(false);
  });
});
