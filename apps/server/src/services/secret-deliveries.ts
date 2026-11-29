import {
  MAX_SECRET_REVISION,
  SECRET_DELIVERY_MAX_BYTES,
  SECRET_DELIVERY_MIN_BYTES,
  type SecretDelivery,
} from '@merkur/shared/api-schema';
import {
  decodeUserAuthorizationBytes,
  parseUserDelegationCertificate,
  serializeUserDelegationCertificate,
  USER_AUTHORIZATION_PUBLIC_KEY_BYTES,
  type UserDelegationCertificate,
  verifySecretDeliveryAuthorization,
} from '@merkur/shared/user-authorization';
import { Data } from 'effect';
import type { Transaction } from 'kysely';

import type { DatabaseSchema } from '../db/types';

/**
 * Writing a box's sealed delivery: what every write that changes what a box
 * holds (a secret profile, an AI subscription connection) carries for each box
 * it reaches, in the same transaction as the change itself.
 *
 * One delivery per box holds everything the box is sent. A box's delivery
 * revision moves by exactly one per write, so two browsers sealing at once
 * cannot overwrite each other unseen: the second is refused and seals again.
 * A delivery must be sealed under the challenge the box's daemon last
 * announced; one sealed under an older challenge would never open there, so it
 * is refused as stale and the browser seals again.
 */

/** A delivery names a machine that is not one of this account's boxes with a key. */
export class SecretBoxNotFoundError extends Data.TaggedError('SecretBoxNotFoundError')<{
  readonly deviceId: string;
}> {}

/**
 * A delivery was based on a box's delivery revision that has moved on, or on a
 * challenge its daemon has replaced, names a box twice, or is of no possible
 * length. The browser reads again and seals again.
 */
export class SecretDeliveryConflictError extends Data.TaggedError('SecretDeliveryConflictError') {}

/**
 * A delivery not signed by the browser that sends it: its certificate is not
 * that browser's delegation, or its signature does not verify under the
 * account root. Boxes refuse such a delivery anyway; refusing it here keeps a
 * stolen access token from storing one a box would be sent after every
 * registration.
 */
export class SecretDeliveryUnauthorizedError extends Data.TaggedError(
  'SecretDeliveryUnauthorizedError',
)<{
  readonly deviceId: string;
}> {}

export type SecretDeliveryError =
  | SecretBoxNotFoundError
  | SecretDeliveryConflictError
  | SecretDeliveryUnauthorizedError;

/** Whether `cause`, thrown inside a write's transaction, is a delivery refusal. */
export function isSecretDeliveryError(cause: unknown): cause is SecretDeliveryError {
  return (
    cause instanceof SecretBoxNotFoundError ||
    cause instanceof SecretDeliveryConflictError ||
    cause instanceof SecretDeliveryUnauthorizedError
  );
}

/** The authenticated browser a write comes from. */
export interface WritingBrowser {
  readonly userId: string;
  readonly delegationId: string;
}

/** Canonical base64url of a sealed delivery's possible lengths. */
function isSealedDelivery(value: string): boolean {
  const decoded = Buffer.from(value, 'base64url');
  return (
    decoded.byteLength >= SECRET_DELIVERY_MIN_BYTES &&
    decoded.byteLength <= SECRET_DELIVERY_MAX_BYTES &&
    decoded.toString('base64url') === value
  );
}

/**
 * Writes each delivery over the version it follows, inside `trx`, throwing a
 * `SecretDeliveryError` for the first it refuses. A box must be one of the
 * account's boxes whose daemon announced a key, and each box appears once.
 */
export async function writeDeliveries(
  trx: Transaction<DatabaseSchema>,
  browser: WritingBrowser,
  deliveries: readonly SecretDelivery[],
  nowMs: number,
): Promise<void> {
  const { userId } = browser;
  if (new Set(deliveries.map((delivery) => delivery.deviceId)).size !== deliveries.length) {
    throw new SecretDeliveryConflictError();
  }
  if (deliveries.length === 0) return;
  const account = await trx
    .selectFrom('users')
    .select(['root_public_key', 'root_epoch'])
    .where('id', '=', userId)
    .executeTakeFirstOrThrow();
  const rootPublicKey = decodeUserAuthorizationBytes(
    account.root_public_key,
    USER_AUTHORIZATION_PUBLIC_KEY_BYTES,
    'user-root public key',
  );
  for (const delivery of deliveries) {
    if (delivery.revision > MAX_SECRET_REVISION || !isSealedDelivery(delivery.sealed)) {
      throw new SecretDeliveryConflictError();
    }
    const certificate = authorizedCertificate(browser, delivery, {
      rootPublicKey,
      rootEpoch: account.root_epoch,
      nowMs,
    });
    const box = await trx
      .selectFrom('daemons')
      .select(['secret_key', 'secret_challenge'])
      .where('id', '=', delivery.deviceId)
      .where('user_id', '=', userId)
      .where('box_id', 'is not', null)
      .executeTakeFirst();
    if (box === undefined || box.secret_key === null || box.secret_challenge === null) {
      throw new SecretBoxNotFoundError({ deviceId: delivery.deviceId });
    }
    const written = await trx
      .updateTable('daemons')
      .set({
        secret_delivery_revision: delivery.revision,
        secret_delivery_challenge: delivery.challenge,
        secret_delivery: delivery.sealed,
        secret_delivery_certificate: certificate,
        secret_delivery_signature: delivery.signature,
      })
      .where('id', '=', delivery.deviceId)
      .where('user_id', '=', userId)
      .where('secret_delivery_revision', '=', delivery.revision - 1)
      .where('secret_challenge', '=', delivery.challenge)
      .executeTakeFirst();
    if (Number(written.numUpdatedRows) !== 1) throw new SecretDeliveryConflictError();
  }
}

/**
 * The delivery's certificate in canonical form, once it is the sending
 * browser's own delegation and its delegate signed this delivery under the
 * account root; anything else is refused.
 */
function authorizedCertificate(
  browser: WritingBrowser,
  delivery: SecretDelivery,
  account: {
    readonly rootPublicKey: Uint8Array;
    readonly rootEpoch: number;
    readonly nowMs: number;
  },
): string {
  const refuse = () => new SecretDeliveryUnauthorizedError({ deviceId: delivery.deviceId });
  let value: unknown;
  try {
    value = JSON.parse(delivery.certificate);
  } catch (error) {
    if (error instanceof SyntaxError) throw refuse();
    throw error;
  }
  let certificate: UserDelegationCertificate;
  try {
    certificate = parseUserDelegationCertificate(value);
  } catch (error) {
    if (error instanceof Error) throw refuse();
    throw error;
  }
  const canonical = serializeUserDelegationCertificate(certificate);
  if (
    certificate.userId !== browser.userId ||
    certificate.delegationId !== browser.delegationId ||
    !verifySecretDeliveryAuthorization(
      { certificate: canonical, signature: delivery.signature },
      {
        daemonId: delivery.deviceId,
        challenge: new Uint8Array(Buffer.from(delivery.challenge, 'base64url')),
        sealed: new Uint8Array(Buffer.from(delivery.sealed, 'base64url')),
      },
      {
        rootPublicKey: account.rootPublicKey,
        userId: browser.userId,
        serverOrigin: certificate.serverOrigin,
        rootEpoch: account.rootEpoch,
        nowMs: account.nowMs,
        // The sending browser is authenticated, so its delegation is live.
        revokedDelegationIds: new Set(),
      },
    )
  ) {
    throw refuse();
  }
  return canonical;
}
