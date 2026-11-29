import type {
  ConnectionRecord,
  SealedSecretsIndex,
  SecretBox,
  SecretProfileRecord,
} from '@merkur/shared/api-schema';
import {
  isSecretsIndexContent,
  MAX_INDEXED_BOXES,
  MAX_REMOVED_BOXES,
  parseJsonBytes,
} from '@merkur/shared/secret-entries';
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
 * The account's secrets index: the boxes a browser of the account linked,
 * each with the commitment of the identity its root bound, and the version of
 * every profile and connection record, with which connection of each provider
 * is active. It is sealed in the browser under the account's vault key, as the
 * records are, and every write that changes one of them writes its next
 * version, so its version is the account's epoch.
 *
 * What it holds off: a server that adds a box, puts another identity under a
 * box's id, serves an older version of one record, withholds one, or flips
 * which connection is active. A browser seals only from records the index
 * names, at the version it names, to boxes on it.
 *
 * What it narrows: a server that serves an older copy of the whole index and
 * every record with it. A browser that has opened a newer index for the account
 * keeps its version and refuses an older one (`indexSeen`), and every daemon
 * refuses a delivery of an older epoch than the one it holds; a browser that
 * never saw a newer index, sealing for a box that never held one, cannot tell.
 */

const AES_NONCE_BYTES = 12;

export interface IndexedBox {
  readonly deviceId: string;
  /** The daemon identity's key commitment, as the root-signed binding names it. */
  readonly identity: string;
}

export interface IndexedRecord {
  readonly id: string;
  readonly version: number;
}

export interface IndexedConnection extends IndexedRecord {
  /** Whether this is its provider's connection the boxes are delivered. */
  readonly active: boolean;
}

export interface SecretsIndex {
  /** The sealed record's version, the account's epoch; 0 while the account has none. */
  readonly version: number;
  readonly boxes: readonly IndexedBox[];
  /**
   * The daemon ids of boxes taken off the index, oldest first: a removed box's
   * root binding outlives it, so the server could show it again; it is never
   * offered to add, nor put back.
   */
  readonly removed: readonly string[];
  readonly profiles: readonly IndexedRecord[];
  readonly connections: readonly IndexedConnection[];
}

export const EMPTY_INDEX: SecretsIndex = {
  version: 0,
  boxes: [],
  removed: [],
  profiles: [],
  connections: [],
};

function indexAad(userId: string, version: number): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(`merkur-secrets-index\0${userId}\0${version}`);
}

/** Seals `index` as its own version. */
export async function sealSecretsIndex(
  key: CryptoKey,
  userId: string,
  index: SecretsIndex,
): Promise<SealedSecretsIndex> {
  const nonce = crypto.getRandomValues(new Uint8Array(AES_NONCE_BYTES));
  const plaintext = new TextEncoder().encode(
    JSON.stringify({
      boxes: index.boxes,
      removed: index.removed,
      profiles: index.profiles,
      connections: index.connections,
    }),
  );
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: indexAad(userId, index.version) },
      key,
      plaintext,
    ),
  );
  return {
    version: index.version,
    nonce: encodeBase64Url(nonce),
    ciphertext: encodeBase64Url(ciphertext),
  };
}

/**
 * The index the record holds; `EMPTY_INDEX` when there is none, `null` when
 * it does not open under `key` (another key, or a record moved to another
 * account or version) or names one id twice.
 */
export async function openSecretsIndex(
  key: CryptoKey,
  userId: string,
  sealed: SealedSecretsIndex | null,
): Promise<SecretsIndex | null> {
  if (sealed === null) return EMPTY_INDEX;
  let plaintext: Uint8Array;
  try {
    plaintext = new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: decodeBase64UrlExact(sealed.nonce, AES_NONCE_BYTES, 'secrets index nonce'),
          additionalData: indexAad(userId, sealed.version),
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
  if (parsed === null || !isSecretsIndexContent(parsed.value)) return null;
  const { boxes, removed, profiles, connections } = parsed.value;
  const unique = (ids: readonly string[]) => new Set(ids).size === ids.length;
  if (
    !unique(boxes.map((box) => box.deviceId)) ||
    !unique(removed) ||
    // A box on the index is not also removed from it.
    boxes.some((box) => removed.includes(box.deviceId)) ||
    !unique(profiles.map((profile) => profile.id)) ||
    !unique(connections.map((connection) => connection.id))
  ) {
    return null;
  }
  return { version: sealed.version, boxes, removed, profiles, connections };
}

/** The index as its next version. */
function next(index: SecretsIndex, change: Partial<Omit<SecretsIndex, 'version'>>): SecretsIndex {
  return { ...index, ...change, version: index.version + 1 };
}

/**
 * The index with `entry` on it, as the next version; `null` when its id was
 * taken off it, is already there under another identity (one identity per
 * daemon id), or the index holds as many boxes as it can. The same index when
 * the box is already on it.
 */
export function withBox(index: SecretsIndex, entry: IndexedBox): SecretsIndex | null {
  if (index.removed.includes(entry.deviceId)) return null;
  const held = index.boxes.find((box) => box.deviceId === entry.deviceId);
  if (held !== undefined) return held.identity === entry.identity ? index : null;
  if (index.boxes.length >= MAX_INDEXED_BOXES) return null;
  return next(index, { boxes: [...index.boxes, entry] });
}

/**
 * The index without `deviceId`, remembered as removed whether it was on it or
 * only shown (a box never added is never offered again either), as the next
 * version; the same index when it is already remembered.
 */
export function withoutBox(index: SecretsIndex, deviceId: string): SecretsIndex {
  return index.removed.includes(deviceId)
    ? index
    : next(index, {
        boxes: index.boxes.filter((box) => box.deviceId !== deviceId),
        removed: [...index.removed, deviceId].slice(-MAX_REMOVED_BOXES),
      });
}

/** The index naming each of `profiles` at its version, as the next version. */
export function withProfiles(
  index: SecretsIndex,
  profiles: readonly IndexedRecord[],
): SecretsIndex {
  const changed = new Map(profiles.map((profile) => [profile.id, profile.version]));
  const kept = index.profiles.filter((profile) => !changed.has(profile.id));
  return next(index, {
    profiles: [...kept, ...profiles.map(({ id, version }) => ({ id, version }))],
  });
}

/** The index without profile `id`, as the next version. */
export function withoutProfile(index: SecretsIndex, id: string): SecretsIndex {
  return next(index, { profiles: index.profiles.filter((profile) => profile.id !== id) });
}

/**
 * The index naming `connection` at its version, as the next version; when it
 * is active, every other connection in `sameProvider` stops being.
 */
export function withConnection(
  index: SecretsIndex,
  connection: IndexedConnection,
  sameProvider: ReadonlySet<string>,
): SecretsIndex {
  const others = index.connections
    .filter((held) => held.id !== connection.id)
    .map((held) =>
      connection.active && sameProvider.has(held.id) ? { ...held, active: false } : held,
    );
  return next(index, { connections: [...others, connection] });
}

/** The index without connection `id`, as the next version. */
export function withoutConnection(index: SecretsIndex, id: string): SecretsIndex {
  return next(index, {
    connections: index.connections.filter((connection) => connection.id !== id),
  });
}

/**
 * The first of `records` for each id `named` holds at the version it names:
 * a record shown twice counts once, so a repeat cannot stand in for one
 * withheld.
 */
function namedOnce<R extends IndexedRecord>(
  named: ReadonlyMap<string, IndexedRecord>,
  records: readonly R[],
): R[] {
  const seen = new Set<string>();
  return records.filter((record) => {
    if (seen.has(record.id) || named.get(record.id)?.version !== record.version) return false;
    seen.add(record.id);
    return true;
  });
}

/**
 * The profile records the index names, at the version it names, and whether
 * every one it names is there: a record of another version, or one missing,
 * is a copy the server kept or withheld.
 */
export function indexedProfiles<R extends Pick<SecretProfileRecord, 'id' | 'version'>>(
  index: SecretsIndex,
  records: readonly R[],
) {
  const kept = namedOnce(new Map(index.profiles.map((profile) => [profile.id, profile])), records);
  return { records: kept, whole: kept.length === index.profiles.length };
}

/**
 * The connection records the index names, at the version it names, each
 * active as the index says rather than as the server does, and whether every
 * one it names is there.
 */
export function indexedConnections(index: SecretsIndex, records: readonly ConnectionRecord[]) {
  const named = new Map(index.connections.map((connection) => [connection.id, connection]));
  const kept = namedOnce(named, records).map((record) => ({
    ...record,
    active: named.get(record.id)?.active === true,
  }));
  return { records: kept, whole: kept.length === index.connections.length };
}

/** What checking a binding needs of the account: its root and its user id. */
type BindingAccount = Pick<ActiveBrowserAccount, 'rootPublicKey'> & {
  readonly session: Pick<ActiveBrowserAccount['session'], 'userId'>;
};

function indexSeenKey(account: BindingAccount): string {
  const root = decodeUserAuthorizationBytes(
    account.rootPublicKey,
    USER_AUTHORIZATION_PUBLIC_KEY_BYTES,
    'user-root public key',
  );
  return `merkur-secrets-index-seen:${account.session.userId}:${deriveUserRootKeyCommitment(root)}`;
}

/**
 * The highest index version this browser has opened for the account under
 * its current root; 0 when it has opened none, or its storage holds no mark.
 */
export function indexSeen(account: BindingAccount): number {
  try {
    const value = Number(globalThis.localStorage?.getItem(indexSeenKey(account)) ?? '0');
    return Number.isSafeInteger(value) && value > 0 ? value : 0;
  } catch (error) {
    // Storage this browser refuses (a `SecurityError`) holds no mark.
    if (error instanceof DOMException) return 0;
    throw error;
  }
}

/** Keeps `version` as the highest index version opened here, when it is higher. */
export function markIndexSeen(account: BindingAccount, version: number): void {
  if (version <= indexSeen(account)) return;
  try {
    globalThis.localStorage?.setItem(indexSeenKey(account), String(version));
  } catch (error) {
    // Refused or full storage loses the mark; daemons still refuse an older epoch.
    if (!(error instanceof DOMException)) throw error;
  }
}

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

/** The ids the server shows exactly once: an id shown twice is never trusted. */
function shownOnce(boxes: readonly SecretBox[]): Set<string> {
  const shown = new Map<string, number>();
  for (const box of boxes) shown.set(box.deviceId, (shown.get(box.deviceId) ?? 0) + 1);
  return new Set([...shown].flatMap(([id, count]) => (count === 1 ? [id] : [])));
}

/**
 * The ids of the boxes shown that are on `index` under the identity their
 * binding names: the only boxes a delivery may reach. An id the server shows
 * more than once is never listed, so no second row under a listed id (another
 * identity the root once bound to it) can supply the key a delivery is
 * sealed to.
 */
export function listedBoxes(
  account: BindingAccount,
  index: SecretsIndex | null,
  boxes: readonly SecretBox[],
): Set<string> {
  const listed = new Set<string>();
  if (index === null) return listed;
  const once = shownOnce(boxes);
  for (const box of boxes) {
    if (!once.has(box.deviceId)) continue;
    const entry = index.boxes.find((candidate) => candidate.deviceId === box.deviceId);
    if (entry !== undefined && boundIdentity(account, box) === entry.identity) {
      listed.add(box.deviceId);
    }
  }
  return listed;
}

/**
 * The boxes shown that are not on `index`, were never taken off it, and whose
 * root binding verifies, shown once: the ones a user may add, one by one, as
 * theirs.
 */
export function addableBoxes(
  account: BindingAccount,
  index: SecretsIndex | null,
  boxes: readonly SecretBox[],
): IndexedBox[] {
  if (index === null) return [];
  const once = shownOnce(boxes);
  return boxes.flatMap((box): IndexedBox[] => {
    if (!once.has(box.deviceId)) return [];
    if (index.boxes.some((entry) => entry.deviceId === box.deviceId)) return [];
    if (index.removed.includes(box.deviceId)) return [];
    const identity = boundIdentity(account, box);
    return identity === null ? [] : [{ deviceId: box.deviceId, identity }];
  });
}
