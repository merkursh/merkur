import {
  MAX_SECRET_REVISION,
  SECRET_DELIVERY_MAX_BYTES,
  SECRET_DELIVERY_MIN_BYTES,
  type SealedSecretsIndex,
  type SecretDelivery,
  type SignedSecretsIndex,
} from '@merkur/shared/api-schema';
import {
  type DelegateAuthority,
  decodeUserAuthorizationBytes,
  parseUserDelegationCertificate,
  serializeUserDelegationCertificate,
  USER_AUTHORIZATION_PUBLIC_KEY_BYTES,
  type UserDelegationCertificate,
  verifySecretDeliveryAuthorization,
  verifySecretsIndexAuthorization,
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
 * A write was based on a box's delivery revision, or a secrets index version,
 * that has moved on, or on a challenge a daemon has replaced; a delivery names
 * a box twice, carries an epoch other than the index the write leaves, or is
 * of no possible length. The browser reads again and seals again.
 */
export class SecretDeliveryConflictError extends Data.TaggedError('SecretDeliveryConflictError') {}

/**
 * A delivery, or a secrets index, not signed by the browser that sends it: its
 * certificate is not that browser's delegation, or its signature does not
 * verify under the account root. Boxes refuse such a delivery anyway, and
 * browsers such an index; refusing either here keeps a stolen access token
 * from storing one. `deviceId` is null for the index.
 */
export class SecretDeliveryUnauthorizedError extends Data.TaggedError(
  'SecretDeliveryUnauthorizedError',
)<{
  readonly deviceId: string | null;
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

/** The `users` columns that hold the account's sealed secrets index. */
export const SECRETS_INDEX_COLUMNS = [
  'secrets_index_version',
  'secrets_index_nonce',
  'secrets_index_ciphertext',
] as const;

/** The secrets index as the browser reads it: null until a browser of the account writes one. */
export function storedSecretsIndex(
  row:
    | {
        readonly secrets_index_version: number;
        readonly secrets_index_nonce: string | null;
        readonly secrets_index_ciphertext: string | null;
      }
    | undefined,
): SealedSecretsIndex | null {
  return row === undefined ||
    row.secrets_index_version < 1 ||
    row.secrets_index_nonce === null ||
    row.secrets_index_ciphertext === null
    ? null
    : {
        version: row.secrets_index_version,
        nonce: row.secrets_index_nonce,
        ciphertext: row.secrets_index_ciphertext,
      };
}

/**
 * Writes the secrets index's next version over the one it follows, inside
 * `trx`, once the sending browser's delegate signed it, and answers the
 * version the account's secrets are at afterwards: the epoch every delivery in
 * the same write must carry. `index` is null for a write of deliveries alone,
 * which leaves the version where it is. The server keeps ciphertext only; the
 * compare-and-set and the signer are all it decides.
 */
export async function writeSecretsIndex(
  trx: Transaction<DatabaseSchema>,
  browser: WritingBrowser,
  index: SignedSecretsIndex | null,
  nowMs: number,
): Promise<number> {
  const { userId } = browser;
  if (index === null) {
    const row = await trx
      .selectFrom('users')
      .select('secrets_index_version')
      .where('id', '=', userId)
      .executeTakeFirstOrThrow();
    return row.secrets_index_version;
  }
  const nonce = new Uint8Array(Buffer.from(index.nonce, 'base64url'));
  const ciphertext = new Uint8Array(Buffer.from(index.ciphertext, 'base64url'));
  authorizedCertificate(
    browser,
    index,
    await accountAuthority(trx, userId, nowMs),
    (authority) =>
      verifySecretsIndexAuthorization(
        index,
        { version: index.version, nonce, ciphertext },
        authority,
      ),
    () => new SecretDeliveryUnauthorizedError({ deviceId: null }),
  );
  const written = await trx
    .updateTable('users')
    .set({
      secrets_index_version: index.version,
      secrets_index_nonce: index.nonce,
      secrets_index_ciphertext: index.ciphertext,
    })
    .where('id', '=', userId)
    .where('secrets_index_version', '=', index.version - 1)
    .executeTakeFirst();
  if (Number(written.numUpdatedRows) !== 1) throw new SecretDeliveryConflictError();
  return index.version;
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
 * account's boxes whose daemon announced a key, each box appears once, and
 * every delivery carries `epoch`, the secrets index version the write leaves.
 */
export async function writeDeliveries(
  trx: Transaction<DatabaseSchema>,
  browser: WritingBrowser,
  deliveries: readonly SecretDelivery[],
  epoch: number,
  nowMs: number,
): Promise<void> {
  const { userId } = browser;
  if (new Set(deliveries.map((delivery) => delivery.deviceId)).size !== deliveries.length) {
    throw new SecretDeliveryConflictError();
  }
  if (deliveries.length === 0) return;
  // Composed from another state of the account's secrets than the one this
  // write leaves: the browser reads again.
  if (deliveries.some((delivery) => delivery.epoch !== epoch)) {
    throw new SecretDeliveryConflictError();
  }
  const account = await accountAuthority(trx, userId, nowMs);
  for (const delivery of deliveries) {
    if (delivery.revision > MAX_SECRET_REVISION || !isSealedDelivery(delivery.sealed)) {
      throw new SecretDeliveryConflictError();
    }
    const { certificate, delegationId } = authorizedCertificate(
      browser,
      delivery,
      account,
      (authority) =>
        verifySecretDeliveryAuthorization(
          delivery,
          {
            daemonId: delivery.deviceId,
            challenge: new Uint8Array(Buffer.from(delivery.challenge, 'base64url')),
            epoch: delivery.epoch,
            sealed: new Uint8Array(Buffer.from(delivery.sealed, 'base64url')),
          },
          authority,
        ),
      () => new SecretDeliveryUnauthorizedError({ deviceId: delivery.deviceId }),
    );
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
        secret_delivery_epoch: delivery.epoch,
        secret_delivery_delegation: delegationId,
        secret_delivery_refused: 0,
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

/** The account's root as the server holds it, which a browser's delegation must chain to. */
interface AccountAuthority {
  readonly rootPublicKey: Uint8Array;
  readonly rootEpoch: number;
  readonly nowMs: number;
}

async function accountAuthority(
  trx: Transaction<DatabaseSchema>,
  userId: string,
  nowMs: number,
): Promise<AccountAuthority> {
  const account = await trx
    .selectFrom('users')
    .select(['root_public_key', 'root_epoch'])
    .where('id', '=', userId)
    .executeTakeFirstOrThrow();
  return {
    rootPublicKey: decodeUserAuthorizationBytes(
      account.root_public_key,
      USER_AUTHORIZATION_PUBLIC_KEY_BYTES,
      'user-root public key',
    ),
    rootEpoch: account.root_epoch,
    nowMs,
  };
}

/**
 * The certificate in canonical form, and its delegation's id, once it is the
 * sending browser's own delegation and `verified` holds of its delegate's
 * signature under the account root; anything else is refused with `refuse`.
 */
function authorizedCertificate(
  browser: WritingBrowser,
  signed: { readonly certificate: string; readonly signature: string },
  account: AccountAuthority,
  verified: (authority: DelegateAuthority) => boolean,
  refuse: () => SecretDeliveryUnauthorizedError,
) {
  let value: unknown;
  try {
    value = JSON.parse(signed.certificate);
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
    !verified({
      rootPublicKey: account.rootPublicKey,
      userId: browser.userId,
      serverOrigin: certificate.serverOrigin,
      rootEpoch: account.rootEpoch,
      nowMs: account.nowMs,
      // The sending browser is authenticated, so its delegation is live.
      revokedDelegationIds: new Set(),
    })
  ) {
    throw refuse();
  }
  return { certificate: canonical, delegationId: certificate.delegationId };
}

/** A table of records sealed under the secrets index: keyed by `id`, held by `user_id`. */
type SealedRecordTable = 'connections' | 'secret_profiles';

/** How many records of `table` the account holds. */
export async function countHeldRecords(
  trx: Transaction<DatabaseSchema>,
  table: SealedRecordTable,
  userId: string,
): Promise<number> {
  const held = await trx
    .selectFrom(table)
    .select(({ fn }) => fn.countAll<number>().as('count'))
    .where('user_id', '=', userId)
    .executeTakeFirstOrThrow();
  return Number(held.count);
}

/**
 * Removes the account's record `id` of `table` under the secrets index's next
 * version, with the deliveries that version carries. Throws `missing()` when
 * the account holds no such record.
 */
export async function removeSealedRecord(
  trx: Transaction<DatabaseSchema>,
  removal: {
    readonly browser: WritingBrowser;
    readonly table: SealedRecordTable;
    readonly id: string;
    readonly index: SignedSecretsIndex;
    readonly deliveries: readonly SecretDelivery[];
    readonly nowMs: number;
    readonly missing: () => Error;
  },
): Promise<void> {
  const { browser, deliveries, nowMs } = removal;
  const epoch = await writeSecretsIndex(trx, browser, removal.index, nowMs);
  const removed = await trx
    .deleteFrom(removal.table)
    .where('id', '=', removal.id)
    .where('user_id', '=', browser.userId)
    .executeTakeFirst();
  if (Number(removed.numDeletedRows) !== 1) throw removal.missing();
  await writeDeliveries(trx, browser, deliveries, epoch, nowMs);
}
