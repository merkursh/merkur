import { createLogger } from '@merkur/logger';
import type { SealedSecretsIndex, SecretBox, SignedSecretsIndex } from '@merkur/shared/api-schema';
import {
  type BoxConnections,
  type BoxDelivery,
  encodeBoxDelivery,
  type SecretEntry,
} from '@merkur/shared/secret-entries';
import {
  decodeUserAuthorizationBytes,
  deriveUserAuthorizationSigningKey,
  type MlDsa87SigningKey,
  SECRET_DELIVERY_CHALLENGE_BYTES,
  type SecretDeliveryAuthorization,
  sealSecretDelivery,
  serializeUserDelegationCertificate,
  signSecretDelivery,
  signSecretsIndex,
  USER_AUTHORIZATION_PUBLIC_KEY_BYTES,
  verifiedSecretDeliveryKey,
} from '@merkur/shared/user-authorization';

import type { SecretDelivery } from '../api';
import { type ActiveBrowserAccount, unlockActiveBrowserDelegation } from '../auth/account-workflow';
import { decodeBase64Url, decodeBase64UrlExact, encodeBase64Url } from '../auth/encoding';

/**
 * What a box is sent: one delivery holds everything, the environment of the
 * profile that names it and the box credentials of the account's active AI
 * subscription connections. Every write that changes either (a profile saved,
 * a box moved, a connection made, renewed or dropped) seals each box it
 * reaches here, from the account's state as it will be after the write, so no
 * writer can send a box one half and drop the other.
 */

const logger = createLogger('box-deliveries');

/** A profile as the composer reads it: its entries and the boxes it names. */
export interface DeliveryProfile {
  readonly entries: readonly SecretEntry[];
  readonly recipients: readonly string[];
}

/** The account's state a delivery is composed from. */
export interface DeliveryContents {
  /** Every profile the account keeps, in creation order. */
  readonly profiles: readonly DeliveryProfile[];
  /** The box credentials of the account's active connections. */
  readonly connections: BoxConnections;
}

/**
 * The boxes the server shows, which of them are on the account's secrets
 * index under the identity shown (`listed`, the only ones a delivery
 * reaches), and the delivery keys that verified in this browser for those.
 */
export interface DeliveryTargets {
  readonly boxes: readonly SecretBox[];
  readonly listed: ReadonlySet<string>;
  readonly keys: ReadonlyMap<string, Uint8Array>;
}

/** The profile a box receives: the first, in creation order, that names it. */
export function profileOf<P extends Pick<DeliveryProfile, 'recipients'>>(
  profiles: readonly P[],
  deviceId: string,
): P | undefined {
  return profiles.find((profile) => profile.recipients.includes(deviceId));
}

/** What box `deviceId` holds once `contents` is the account's state. */
export function composeBoxDelivery(contents: DeliveryContents, deviceId: string): BoxDelivery {
  return {
    entries: profileOf(contents.profiles, deviceId)?.entries ?? [],
    connections: contents.connections,
  };
}

/** Whether `contents` gives box `deviceId` anything: a profile naming it, or a connection. */
export function receivesDelivery(contents: DeliveryContents, deviceId: string): boolean {
  return (
    profileOf(contents.profiles, deviceId) !== undefined ||
    Object.keys(contents.connections).length > 0
  );
}

/**
 * The delivery keys that verify against the account root, for the boxes on
 * the secrets index (`listed`): each box's identity bound by the root, and the key
 * that identity announced. A key that does not verify is left out, so nothing
 * is ever sealed to it.
 */
export function verifiedDeliveryKeys(
  account: ActiveBrowserAccount,
  boxes: readonly SecretBox[],
  listed: ReadonlySet<string>,
): Map<string, Uint8Array> {
  const userId = account.session.userId;
  const rootPublicKey = decodeUserAuthorizationBytes(
    account.rootPublicKey,
    USER_AUTHORIZATION_PUBLIC_KEY_BYTES,
    'user-root public key',
  );
  const keys = new Map<string, Uint8Array>();
  for (const box of boxes) {
    if (box.deliveryKey === null || !listed.has(box.deviceId)) continue;
    const key = verifiedSecretDeliveryKey(
      {
        daemonId: box.deviceId,
        identityPublicKey: box.identityPublicKey,
        identityP256PublicKey: box.identityP256PublicKey,
        daemonBinding: box.daemonBinding,
        deliveryKey: box.deliveryKey,
      },
      { userId, rootPublicKey, serverOrigin: globalThis.location.origin },
    );
    if (key === null) {
      logger.warn('secret_delivery_key_unverified', { deviceId: box.deviceId });
    } else {
      keys.set(box.deviceId, key);
    }
  }
  return keys;
}

/** Signs one sealed delivery, composed at `epoch`, as this browser's delegate. */
export type DeliverySigner = (
  deviceId: string,
  challenge: Uint8Array,
  epoch: number,
  sealed: Uint8Array,
) => SecretDeliveryAuthorization;

/** Signs the sealed secrets index's next version as this browser's delegate. */
export type IndexSigner = (sealed: SealedSecretsIndex) => SignedSecretsIndex;

/**
 * Runs `use` with this browser's delegate as the signer of every delivery it
 * seals and of the secrets index it writes: a box opens only a delivery a
 * browser of its account signed, so the server, which holds every box's key,
 * cannot write one, and the server stores only an index a browser of the
 * account signed, so an access token alone cannot replace it. The delegate
 * seed is wiped and the key freed however `use` ends.
 */
export async function withDeliverySigner<T>(
  account: ActiveBrowserAccount,
  use: (sign: DeliverySigner, signIndex: IndexSigner) => Promise<T>,
): Promise<T> {
  const unlocked = await unlockActiveBrowserDelegation(account);
  let key: MlDsa87SigningKey | null = null;
  try {
    key = deriveUserAuthorizationSigningKey(unlocked.delegateSeed);
    const signingKey = key;
    const certificate = serializeUserDelegationCertificate(unlocked.certificate);
    const userId = account.session.userId;
    return await use(
      (deviceId, challenge, epoch, sealed) => ({
        certificate,
        signature: signSecretDelivery(signingKey, deviceId, challenge, epoch, sealed),
      }),
      (sealed) => ({
        ...sealed,
        certificate,
        signature: signSecretsIndex(
          signingKey,
          userId,
          sealed.version,
          decodeBase64UrlExact(sealed.nonce, 12, 'secrets index nonce'),
          decodeBase64Url(sealed.ciphertext),
        ),
      }),
    );
  } finally {
    key?.free();
    unlocked.delegateSeed.fill(0);
    unlocked.rootPublicKey.fill(0);
  }
}

/**
 * The deliveries that bring each of `deviceIds` to `contents`, the account's
 * secrets as of index version `epoch`, sealed to the box under the challenge
 * its daemon holds, as its next revision; `null` when one of them announced a
 * key that does not verify here. A box off the index is never sealed to. A
 * box whose daemon has announced no key or challenge yet is left out: it is
 * sealed its delivery once they arrive (`waitingBoxes`).
 */
export function sealDeliveries(
  targets: DeliveryTargets,
  sign: DeliverySigner,
  deviceIds: readonly string[],
  contents: DeliveryContents,
  epoch: number,
): SecretDelivery[] | null {
  const deliveries: SecretDelivery[] = [];
  for (const deviceId of deviceIds) {
    if (!targets.listed.has(deviceId)) continue;
    const box = targets.boxes.find((candidate) => candidate.deviceId === deviceId);
    if (box === undefined || box.deliveryKey === null || box.challenge === null) continue;
    const key = targets.keys.get(deviceId);
    if (key === undefined) return null;
    const revision = box.deliveryRevision + 1;
    const challenge = decodeBase64UrlExact(
      box.challenge,
      SECRET_DELIVERY_CHALLENGE_BYTES,
      'delivery challenge',
    );
    const plaintext = encodeBoxDelivery(composeBoxDelivery(contents, deviceId));
    try {
      const sealed = sealSecretDelivery(key, deviceId, challenge, plaintext);
      deliveries.push({
        deviceId,
        revision,
        challenge: box.challenge,
        epoch,
        sealed: encodeBase64Url(sealed),
        ...sign(deviceId, challenge, epoch, sealed),
      });
    } finally {
      plaintext.fill(0);
    }
  }
  return deliveries;
}

/** Every box on the account's secrets index, for a write that changes what all of them hold. */
export function everyBox(targets: DeliveryTargets): string[] {
  return targets.boxes.filter((box) => targets.listed.has(box.deviceId)).map((box) => box.deviceId);
}

/**
 * Whether `box` has to be sealed its delivery again by this browser: it was
 * never sealed anything; the delivery it was sent was sealed under a challenge
 * its daemon has since replaced (a lost record, or a write that raced its last
 * apply), so it will never open there; or its daemon refused that delivery
 * (signed by a delegation that expired while the box was stopped, or failing
 * to write) and has refused none of this browser's delegation since its last
 * apply. So each delegation seals a refused delivery again at most once, and a
 * daemon that refuses every seal ends the round.
 */
export function needsDelivery(box: SecretBox): boolean {
  if (box.challenge === null) return false;
  if (box.deliveryRevision === 0) return true;
  if (box.deliveryRevision <= box.appliedRevision) return false;
  // A refusal decides before staleness: a delivery whose write failed after
  // the challenge moved is both, and only once per delegation is it sealed again.
  if (box.deliveryRefused) return !box.refusedHere;
  return box.deliveryChallenge !== box.challenge;
}

/**
 * The boxes on the secrets index whose key verified here, that `contents`
 * gives something, and that need a delivery sealed (`needsDelivery`): a box
 * linked before its daemon announced a key, created after the account
 * connected a subscription, whose last delivery went stale, or whose daemon
 * refused it from another delegation.
 */
export function waitingBoxes(targets: DeliveryTargets, contents: DeliveryContents): string[] {
  return targets.boxes
    .filter(
      (box) =>
        targets.listed.has(box.deviceId) &&
        targets.keys.has(box.deviceId) &&
        needsDelivery(box) &&
        receivesDelivery(contents, box.deviceId),
    )
    .map((box) => box.deviceId);
}
