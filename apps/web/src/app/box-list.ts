import type { SealedBoxList, SecretBox } from '@merkur/shared/api-schema';
import { isBoxListContent, parseJsonBytes } from '@merkur/shared/secret-entries';
import {
  decodeUserAuthorizationBytes,
  deriveDaemonIdentityKeyCommitment,
  deriveUserRootKeyCommitment,
  parseDaemonBinding,
  USER_AUTHORIZATION_PUBLIC_KEY_BYTES,
  verifyDaemonBinding,
} from '@merkur/shared/user-authorization';

import type { ActiveBrowserAccount } from '../auth/account-workflow';
import { decodeBase64Url, decodeBase64UrlExact, encodeBase64Url } from '../auth/encoding';

/**
 * The account's box list: the boxes a browser of the account linked, each
 * with the commitment of the identity its root bound. It is sealed in the
 * browser under the account's vault key, as the profiles are, so the server
 * can neither add a box nor put another identity under a box's id; a delivery
 * is sealed only to a box on it whose identity is the one shown.
 *
 * What it cannot hold off: a server that kept the sealed list from before a
 * box was removed can serve that copy again. No state a browser reads tells
 * a current copy from a replayed one; this one says so rather than guessing.
 */

const AES_NONCE_BYTES = 12;

export interface BoxListEntry {
  readonly deviceId: string;
  /** The daemon identity's key commitment, as the root-signed binding names it. */
  readonly identity: string;
}

export interface BoxList {
  /** The sealed record's version; 0 while the account has none. */
  readonly version: number;
  readonly boxes: readonly BoxListEntry[];
}

export const EMPTY_BOX_LIST: BoxList = { version: 0, boxes: [] };

function boxListAad(userId: string, version: number): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(`merkur-box-list\0${userId}\0${version}`);
}

/** Seals `list`'s boxes as the record's `version`. */
export async function sealBoxList(
  key: CryptoKey,
  userId: string,
  version: number,
  boxes: readonly BoxListEntry[],
): Promise<SealedBoxList> {
  const nonce = crypto.getRandomValues(new Uint8Array(AES_NONCE_BYTES));
  const plaintext = new TextEncoder().encode(JSON.stringify({ boxes }));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: boxListAad(userId, version) },
      key,
      plaintext,
    ),
  );
  return { version, nonce: encodeBase64Url(nonce), ciphertext: encodeBase64Url(ciphertext) };
}

/**
 * The list the record holds; `EMPTY_BOX_LIST` when there is none, `null` when
 * it does not open under `key` (another key, or a record moved to another
 * account or version), so nothing is sealed to any box.
 */
export async function openBoxList(
  key: CryptoKey,
  userId: string,
  sealed: SealedBoxList | null,
): Promise<BoxList | null> {
  if (sealed === null) return EMPTY_BOX_LIST;
  let plaintext: Uint8Array;
  try {
    plaintext = new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: decodeBase64UrlExact(sealed.nonce, AES_NONCE_BYTES, 'box list nonce'),
          additionalData: boxListAad(userId, sealed.version),
        },
        key,
        decodeBase64Url(sealed.ciphertext),
      ),
    );
  } catch (error) {
    if (error instanceof DOMException && error.name === 'OperationError') return null;
    throw error;
  }
  const parsed = parseJsonBytes(plaintext);
  if (parsed === null || !isBoxListContent(parsed.value)) return null;
  const { boxes } = parsed.value;
  if (new Set(boxes.map((box) => box.deviceId)).size !== boxes.length) return null;
  return { version: sealed.version, boxes };
}

/**
 * The list with `entry` on it, as the next version; `null` when its id is
 * already there under another identity: one identity per daemon id.
 */
export function withBox(list: BoxList, entry: BoxListEntry): BoxList | null {
  const held = list.boxes.find((box) => box.deviceId === entry.deviceId);
  if (held !== undefined) {
    return held.identity === entry.identity ? list : null;
  }
  return { version: list.version + 1, boxes: [...list.boxes, entry] };
}

/** The list without `deviceId`, as the next version; the same list when it is not on it. */
export function withoutBox(list: BoxList, deviceId: string): BoxList {
  return list.boxes.some((box) => box.deviceId === deviceId)
    ? { version: list.version + 1, boxes: list.boxes.filter((box) => box.deviceId !== deviceId) }
    : list;
}

/** What checking a binding needs of the account: its root and its user id. */
type BindingAccount = Pick<ActiveBrowserAccount, 'rootPublicKey'> & {
  readonly session: Pick<ActiveBrowserAccount['session'], 'userId'>;
};

/**
 * The identity commitment the account root bound `box`'s daemon id to, when
 * the binding the server shows verifies for this account and origin and
 * names exactly the identity keys shown; `null` otherwise.
 */
export function boundIdentity(account: BindingAccount, box: SecretBox): string | null {
  try {
    const rootPublicKey = decodeUserAuthorizationBytes(
      account.rootPublicKey,
      USER_AUTHORIZATION_PUBLIC_KEY_BYTES,
      'user-root public key',
    );
    const identity = deriveDaemonIdentityKeyCommitment(
      decodeUserAuthorizationBytes(
        box.identityPublicKey,
        USER_AUTHORIZATION_PUBLIC_KEY_BYTES,
        'identity key',
      ),
      decodeUserAuthorizationBytes(box.identityP256PublicKey, 65, 'identity P-256 key'),
    );
    const binding = parseDaemonBinding(JSON.parse(box.daemonBinding));
    const verified = verifyDaemonBinding(binding, rootPublicKey, {
      userId: account.session.userId,
      rootKeyCommitment: deriveUserRootKeyCommitment(rootPublicKey),
      daemonId: box.deviceId,
      daemonIdentityKeyCommitment: identity,
      serverOrigin: globalThis.location.origin,
      linkClaimId: binding.linkClaimId,
      issuedAt: binding.issuedAt,
    });
    return verified === null ? null : identity;
  } catch (error) {
    // A malformed binding or key is a binding that does not hold.
    if (error instanceof Error) return null;
    throw error;
  }
}

/**
 * The ids of the boxes shown that are on `list` under the identity their
 * binding names: the only boxes a delivery may reach. An id the server shows
 * more than once is never listed, so no second row under a listed id (another
 * identity the root once bound to it) can supply the key a delivery is
 * sealed to.
 */
export function listedBoxes(
  account: BindingAccount,
  list: BoxList | null,
  boxes: readonly SecretBox[],
): Set<string> {
  const listed = new Set<string>();
  if (list === null) return listed;
  const shown = new Map<string, number>();
  for (const box of boxes) shown.set(box.deviceId, (shown.get(box.deviceId) ?? 0) + 1);
  for (const box of boxes) {
    if (shown.get(box.deviceId) !== 1) continue;
    const entry = list.boxes.find((candidate) => candidate.deviceId === box.deviceId);
    if (entry !== undefined && boundIdentity(account, box) === entry.identity) {
      listed.add(box.deviceId);
    }
  }
  return listed;
}
