import { createLogger } from '@merkur/logger';
import type { SecretBox } from '@merkur/shared/api-schema';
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
  type SecretDeliveryAuthorization,
  sealSecretDelivery,
  serializeUserDelegationCertificate,
  signSecretDelivery,
  USER_AUTHORIZATION_PUBLIC_KEY_BYTES,
  verifiedSecretDeliveryKey,
} from '@merkur/shared/user-authorization';

import type { SecretDelivery } from '../api';
import { type ActiveBrowserAccount, unlockActiveBrowserDelegation } from '../auth/account-workflow';
import { encodeBase64Url } from '../auth/encoding';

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

/** The boxes a delivery can reach, and the delivery keys that verified in this browser. */
export interface DeliveryTargets {
  readonly boxes: readonly SecretBox[];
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
 * The delivery keys that verify against the account root: each box's identity
 * bound by the root, and the key that identity announced. A key that does not
 * verify is left out, so nothing is ever sealed to it.
 */
export function verifiedDeliveryKeys(
  account: ActiveBrowserAccount,
  boxes: readonly SecretBox[],
): Map<string, Uint8Array> {
  const userId = account.session.userId;
  const rootPublicKey = decodeUserAuthorizationBytes(
    account.rootPublicKey,
    USER_AUTHORIZATION_PUBLIC_KEY_BYTES,
    'user-root public key',
  );
  const keys = new Map<string, Uint8Array>();
  for (const box of boxes) {
    if (box.deliveryKey === null) continue;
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

/** Signs one sealed delivery as this browser's delegate. */
export type DeliverySigner = (
  deviceId: string,
  version: number,
  sealed: Uint8Array,
) => SecretDeliveryAuthorization;

/**
 * Runs `use` with this browser's delegate as the signer of every delivery it
 * seals: a box opens only a delivery a browser of its account signed, so the
 * server, which holds every box's key, cannot write one. The delegate seed is
 * wiped and the key freed however `use` ends.
 */
export async function withDeliverySigner<T>(
  account: ActiveBrowserAccount,
  use: (sign: DeliverySigner) => Promise<T>,
): Promise<T> {
  const unlocked = await unlockActiveBrowserDelegation(account);
  let key: MlDsa87SigningKey | null = null;
  try {
    key = deriveUserAuthorizationSigningKey(unlocked.delegateSeed);
    const signingKey = key;
    const certificate = serializeUserDelegationCertificate(unlocked.certificate);
    return await use((deviceId, version, sealed) => ({
      certificate,
      signature: signSecretDelivery(signingKey, deviceId, version, sealed),
    }));
  } finally {
    key?.free();
    unlocked.delegateSeed.fill(0);
    unlocked.rootPublicKey.fill(0);
  }
}

/**
 * The deliveries that bring each of `deviceIds` to `contents`, sealed to the
 * box for the version after the one it holds; `null` when one of them
 * announced a key that does not verify here. A box whose daemon has announced
 * no key yet is left out: it is sealed its delivery once its key arrives
 * (`waitingBoxes`).
 */
export function sealDeliveries(
  targets: DeliveryTargets,
  sign: DeliverySigner,
  deviceIds: readonly string[],
  contents: DeliveryContents,
): SecretDelivery[] | null {
  const deliveries: SecretDelivery[] = [];
  for (const deviceId of deviceIds) {
    const box = targets.boxes.find((candidate) => candidate.deviceId === deviceId);
    if (box === undefined || box.deliveryKey === null) continue;
    const key = targets.keys.get(deviceId);
    if (key === undefined) return null;
    const version = box.deliveryVersion + 1;
    const plaintext = encodeBoxDelivery(composeBoxDelivery(contents, deviceId));
    try {
      const sealed = sealSecretDelivery(key, deviceId, version, plaintext);
      deliveries.push({
        deviceId,
        version,
        sealed: encodeBase64Url(sealed),
        ...sign(deviceId, version, sealed),
      });
    } finally {
      plaintext.fill(0);
    }
  }
  return deliveries;
}

/** Every box of the account, for a write that changes what all of them hold. */
export function everyBox(targets: DeliveryTargets): string[] {
  return targets.boxes.map((box) => box.deviceId);
}

/**
 * The boxes whose key verified here but that were never sealed anything, and
 * that `contents` gives something: a box linked before its daemon announced a
 * key, or created after the account connected a subscription.
 */
export function waitingBoxes(targets: DeliveryTargets, contents: DeliveryContents): string[] {
  return targets.boxes
    .filter(
      (box) =>
        box.deliveryVersion === 0 &&
        targets.keys.has(box.deviceId) &&
        receivesDelivery(contents, box.deviceId),
    )
    .map((box) => box.deviceId);
}
