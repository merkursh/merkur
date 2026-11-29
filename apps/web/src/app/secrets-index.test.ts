import { beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type { ConnectionRecord, SecretBox } from '@merkur/shared/api-schema';
import { MAX_REMOVED_BOXES } from '@merkur/shared/secret-entries';
import {
  createDaemonBinding,
  decodeUserAuthorizationBytes,
  deriveDaemonIdentityKeyCommitment,
  deriveUserAuthorizationSigningKey,
  deriveUserRootKeyCommitment,
  encodeUserAuthorizationBytes,
  USER_AUTHORIZATION_PUBLIC_KEY_BYTES,
} from '@merkur/shared/user-authorization';

import { initSync } from '../../../../packages/e2e-wasm/pkg/e2e_wasm.js';
import { loadE2eWasmModule } from '../lib/e2e-wasm-module';

// The API client the account workflow imports reads the page origin when it loads.
if (globalThis.location === undefined) {
  Object.defineProperty(globalThis, 'location', {
    value: { origin: 'https://merkur.test' },
    configurable: true,
  });
}
const stored = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
  },
});
const {
  addableBoxes,
  boundIdentity,
  EMPTY_INDEX,
  indexedConnections,
  indexedProfiles,
  indexSeen,
  listedBoxes,
  markIndexSeen,
  openSecretsIndex,
  sealSecretsIndex,
  withBox,
  withConnection,
  withoutBox,
  withoutConnection,
  withoutProfile,
  withProfiles,
} = await import('./secrets-index');

// SAFETY: the committed vector, written by merkur-e2e's own test, has these fields.
const vector = JSON.parse(
  readFileSync(
    new URL('../../../../packages/shared/test-vectors/secret-delivery.json', import.meta.url),
    'utf8',
  ),
) as { readonly identityPublicKey: string; readonly identityP256PublicKey: string };

const ENTRY_A = { deviceId: 'box-a', identity: Buffer.alloc(64, 1).toString('base64url') };
const ENTRY_B = { deviceId: 'box-b', identity: Buffer.alloc(64, 2).toString('base64url') };
const PROFILE_A = 'a'.repeat(32);
const PROFILE_B = 'b'.repeat(32);
const CODEX_OLD = 'c'.repeat(32);
const CODEX_NEW = 'd'.repeat(32);
const CLAUDE = 'e'.repeat(32);

async function vaultKey(fill = 7): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', new Uint8Array(32).fill(fill), 'AES-GCM', false, [
    'encrypt',
    'decrypt',
  ]);
}

const connection = (id: string, version: number, active: boolean): ConnectionRecord => ({
  id,
  provider: 'codex',
  label: 'Codex',
  version,
  active,
  renewAt: 1,
  expiresAt: 2,
  renewingUntil: null,
  createdAt: 0,
  nonce: 'A'.repeat(16),
  ciphertext: 'B'.repeat(40),
});

describe('the secrets index', () => {
  test('one identity per daemon id, and each change is the next version', () => {
    const one = withBox(EMPTY_INDEX, ENTRY_A);
    expect(one).toEqual({ ...EMPTY_INDEX, version: 1, boxes: [ENTRY_A] });
    if (one === null) throw new Error('listed');
    // The same box again changes nothing; the same id under another identity is refused.
    expect(withBox(one, ENTRY_A)).toBe(one);
    expect(withBox(one, { ...ENTRY_A, identity: ENTRY_B.identity })).toBeNull();
    const two = withBox(one, ENTRY_B);
    expect(two).toMatchObject({ version: 2, boxes: [ENTRY_A, ENTRY_B] });
    if (two === null) throw new Error('listed');
    const removed = withoutBox(two, 'box-a');
    expect(removed).toMatchObject({ version: 3, boxes: [ENTRY_B], removed: ['box-a'] });
    // A box only ever shown, never added, is remembered as removed too.
    expect(withoutBox(two, 'box-z')).toMatchObject({
      version: 3,
      boxes: two.boxes,
      removed: ['box-z'],
    });
    expect(withoutBox(removed, 'box-a')).toBe(removed);
    // A box taken off is never put back, under its identity or another.
    expect(withBox(removed, ENTRY_A)).toBeNull();
  });

  test('the index remembers the newest removed boxes, as many as it bounds', () => {
    let index = EMPTY_INDEX;
    for (let count = 0; count <= MAX_REMOVED_BOXES; count += 1) {
      const entry = { deviceId: `box-${count}`, identity: ENTRY_A.identity };
      const listed = withBox(index, entry);
      if (listed === null) throw new Error('listed');
      index = withoutBox(listed, entry.deviceId);
    }
    expect(index.removed).toHaveLength(MAX_REMOVED_BOXES);
    expect(index.removed[0]).toBe('box-1');
    expect(index.removed.at(-1)).toBe(`box-${MAX_REMOVED_BOXES}`);
  });

  test('profiles and connections move by version, and one connection per provider is active', () => {
    const profiles = withProfiles(EMPTY_INDEX, [
      { id: PROFILE_A, version: 1 },
      { id: PROFILE_B, version: 1 },
    ]);
    const saved = withProfiles(profiles, [{ id: PROFILE_A, version: 2 }]);
    expect(saved).toMatchObject({
      version: 2,
      profiles: [
        { id: PROFILE_B, version: 1 },
        { id: PROFILE_A, version: 2 },
      ],
    });
    expect(withoutProfile(saved, PROFILE_B)).toMatchObject({
      version: 3,
      profiles: [{ id: PROFILE_A, version: 2 }],
    });

    const first = withConnection(
      withConnection(EMPTY_INDEX, { id: CODEX_OLD, version: 1, active: true }, new Set()),
      { id: CLAUDE, version: 1, active: true },
      new Set(),
    );
    // A new Codex connection: the old one stops being active, Claude's stays.
    const replaced = withConnection(
      first,
      { id: CODEX_NEW, version: 1, active: true },
      new Set([CODEX_OLD]),
    );
    expect(replaced).toMatchObject({
      version: 3,
      connections: [
        { id: CODEX_OLD, version: 1, active: false },
        { id: CLAUDE, version: 1, active: true },
        { id: CODEX_NEW, version: 1, active: true },
      ],
    });
    // A renewal keeps its own activity and leaves the others alone.
    expect(
      withConnection(replaced, { id: CODEX_OLD, version: 2, active: false }, new Set([CODEX_NEW]))
        .connections,
    ).toContainEqual({ id: CODEX_NEW, version: 1, active: true });
    expect(withoutConnection(replaced, CODEX_OLD).connections.map(({ id }) => id)).toEqual([
      CLAUDE,
      CODEX_NEW,
    ]);
  });

  test('it opens only under its key, account and version, and a missing one is empty', async () => {
    const key = await vaultKey();
    const index = {
      version: 4,
      boxes: [ENTRY_A, ENTRY_B],
      removed: ['box-gone'],
      profiles: [{ id: PROFILE_A, version: 3 }],
      connections: [{ id: CODEX_OLD, version: 2, active: true }],
    };
    const sealed = await sealSecretsIndex(key, 'user-1', index);
    expect(await openSecretsIndex(key, 'user-1', sealed)).toEqual(index);
    expect(await openSecretsIndex(key, 'user-2', sealed)).toBeNull();
    expect(await openSecretsIndex(key, 'user-1', { ...sealed, version: 3 })).toBeNull();
    expect(await openSecretsIndex(await vaultKey(8), 'user-1', sealed)).toBeNull();
    expect(await openSecretsIndex(key, 'user-1', null)).toBe(EMPTY_INDEX);
    // An index naming one id twice is not one this browser wrote.
    for (const doubled of [
      { ...index, boxes: [ENTRY_A, { ...ENTRY_A }] },
      { ...index, removed: ['box-gone', 'box-gone'] },
      // A box both on it and removed from it.
      { ...index, removed: ['box-a'] },
      { ...index, profiles: [...index.profiles, { id: PROFILE_A, version: 1 }] },
      {
        ...index,
        connections: [...index.connections, { id: CODEX_OLD, version: 1, active: false }],
      },
    ]) {
      const twice = await sealSecretsIndex(key, 'user-1', { ...doubled, version: 5 });
      expect(await openSecretsIndex(key, 'user-1', twice)).toBeNull();
    }
  });

  test('a record of another version, withheld or repeated, leaves the records not whole', () => {
    const index = {
      ...EMPTY_INDEX,
      version: 6,
      profiles: [
        { id: PROFILE_A, version: 2 },
        { id: PROFILE_B, version: 1 },
      ],
      connections: [
        { id: CODEX_OLD, version: 1, active: false },
        { id: CODEX_NEW, version: 3, active: true },
      ],
    };
    const a2 = { id: PROFILE_A, version: 2 };
    const b1 = { id: PROFILE_B, version: 1 };
    expect(indexedProfiles(index, [a2, b1])).toEqual({ records: [a2, b1], whole: true });
    // An older copy the server kept, one withheld, or one shown in place of another.
    expect(indexedProfiles(index, [{ id: PROFILE_A, version: 1 }, b1])).toEqual({
      records: [b1],
      whole: false,
    });
    expect(indexedProfiles(index, [a2])).toEqual({ records: [a2], whole: false });
    expect(indexedProfiles(index, [a2, { ...a2 }])).toEqual({ records: [a2], whole: false });
    // A profile the index does not name is left out.
    expect(indexedProfiles(index, [a2, b1, { id: CLAUDE, version: 1 }]).records).toEqual([a2, b1]);

    // The server flips which connection is active: the index decides.
    const flipped = indexedConnections(index, [
      connection(CODEX_OLD, 1, true),
      connection(CODEX_NEW, 3, false),
    ]);
    expect(flipped.whole).toBe(true);
    expect(flipped.records.map(({ id, active }) => [id, active])).toEqual([
      [CODEX_OLD, false],
      [CODEX_NEW, true],
    ]);
    expect(
      indexedConnections(index, [connection(CODEX_NEW, 3, true), connection(CODEX_NEW, 3, true)])
        .whole,
    ).toBe(false);
    expect(
      indexedConnections(index, [connection(CODEX_OLD, 1, false), connection(CODEX_NEW, 2, true)]),
    ).toMatchObject({ whole: false });
  });
});

describe('boxes and the seen mark', () => {
  beforeAll(async () => {
    initSync({
      module: readFileSync(
        new URL('../../../../packages/e2e-wasm/pkg/e2e_wasm_bg.wasm', import.meta.url),
      ),
    });
    await loadE2eWasmModule();
  });

  test('the highest index version opened is kept per account and root', () => {
    const root = deriveUserAuthorizationSigningKey(new Uint8Array(32).fill(0x21));
    const other = deriveUserAuthorizationSigningKey(new Uint8Array(32).fill(0x22));
    const account = {
      rootPublicKey: encodeUserAuthorizationBytes(root.publicKey),
      session: { userId: 'user-1' },
    };
    expect(indexSeen(account)).toBe(0);
    markIndexSeen(account, 5);
    markIndexSeen(account, 3);
    expect(indexSeen(account)).toBe(5);
    // Another account, or the same one under a new root after a reset, starts over.
    expect(indexSeen({ ...account, session: { userId: 'user-2' } })).toBe(0);
    expect(
      indexSeen({ ...account, rootPublicKey: encodeUserAuthorizationBytes(other.publicKey) }),
    ).toBe(0);
    root.free();
    other.free();
  });

  test('a box is listed only under the identity its root-signed binding names, and addable otherwise', () => {
    const root = deriveUserAuthorizationSigningKey(new Uint8Array(32).fill(0x11));
    const account = {
      rootPublicKey: encodeUserAuthorizationBytes(root.publicKey),
      session: { userId: 'user-1' },
    };
    const identity = deriveDaemonIdentityKeyCommitment(
      decodeUserAuthorizationBytes(
        vector.identityPublicKey,
        USER_AUTHORIZATION_PUBLIC_KEY_BYTES,
        'identity key',
      ),
      decodeUserAuthorizationBytes(vector.identityP256PublicKey, 65, 'identity P-256 key'),
    );
    const bind = (daemonId: string, commitment = identity) =>
      JSON.stringify(
        createDaemonBinding(
          {
            userId: 'user-1',
            rootKeyCommitment: deriveUserRootKeyCommitment(root.publicKey),
            daemonId,
            daemonIdentityKeyCommitment: commitment,
            serverOrigin: 'https://merkur.test',
            linkClaimId: `claim-${daemonId}`,
            issuedAt: 1_700_000_000_000,
          },
          root,
          new Uint8Array(32).fill(0x44),
        ),
      );
    const box = (deviceId: string, daemonBinding: string): SecretBox => ({
      deviceId,
      name: deviceId,
      identityPublicKey: vector.identityPublicKey,
      identityP256PublicKey: vector.identityP256PublicKey,
      daemonBinding,
      deliveryKey: null,
      challenge: null,
      deliveryRevision: 0,
      deliveryChallenge: null,
      appliedRevision: 0,
      deliveryRefused: false,
      refusedHere: false,
    });
    const boxA = box('box-a', bind('box-a'));
    // Bound under another id, or to another identity than the keys shown.
    const boxB = box('box-b', bind('box-other'));
    const boxC = box('box-c', bind('box-c', ENTRY_B.identity));
    // On no index.
    const boxD = box('box-d', bind('box-d'));
    const boxE = box('box-e', '{');
    const boxes = [boxA, boxB, boxC, boxD, boxE];
    expect(boundIdentity(account, boxA)).toBe(identity);
    expect(boundIdentity(account, boxB)).toBeNull();
    expect(boundIdentity(account, boxE)).toBeNull();
    const index = {
      ...EMPTY_INDEX,
      version: 1,
      boxes: ['box-a', 'box-b', 'box-c', 'box-e'].map((deviceId) => ({ deviceId, identity })),
    };
    expect([...listedBoxes(account, index, boxes)]).toEqual(['box-a']);
    // Only a box off the index whose binding verifies may be added, under that identity.
    expect(addableBoxes(account, index, boxes)).toEqual([{ deviceId: 'box-d', identity }]);
    // A box taken off the index is not offered again, whatever the server shows.
    expect(addableBoxes(account, { ...index, removed: ['box-d'] }, boxes)).toEqual([]);
    expect(addableBoxes(account, null, boxes)).toEqual([]);
    // The index holds another identity for the id: the box shown is not the one listed.
    const elsewhere = { ...index, boxes: [{ deviceId: 'box-a', identity: ENTRY_B.identity }] };
    expect([...listedBoxes(account, elsewhere, boxes)]).toEqual([]);
    expect(addableBoxes(account, elsewhere, [boxA])).toEqual([]);
    // The server shows the listed id twice, once under another identity the
    // root bound to it: neither row is listed or addable, so neither key is sealed to.
    const twice = [box('box-a', bind('box-a')), box('box-a', bind('box-a', ENTRY_B.identity))];
    expect([...listedBoxes(account, index, twice)]).toEqual([]);
    expect(addableBoxes(account, EMPTY_INDEX, twice)).toEqual([]);
    // No index opened here: nothing is listed.
    expect([...listedBoxes(account, null, boxes)]).toEqual([]);
    root.free();
  });
});
