import { beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type { SecretBox } from '@merkur/shared/api-schema';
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
const {
  boundIdentity,
  EMPTY_BOX_LIST,
  listedBoxes,
  openBoxList,
  sealBoxList,
  withBox,
  withoutBox,
} = await import('./box-list');

// SAFETY: the committed vector, written by merkur-e2e's own test, has these fields.
const vector = JSON.parse(
  readFileSync(
    new URL('../../../../packages/shared/test-vectors/secret-delivery.json', import.meta.url),
    'utf8',
  ),
) as { readonly identityPublicKey: string; readonly identityP256PublicKey: string };

const ENTRY_A = { deviceId: 'box-a', identity: Buffer.alloc(64, 1).toString('base64url') };
const ENTRY_B = { deviceId: 'box-b', identity: Buffer.alloc(64, 2).toString('base64url') };

async function vaultKey(): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', new Uint8Array(32).fill(7), 'AES-GCM', false, [
    'encrypt',
    'decrypt',
  ]);
}

describe('the box list', () => {
  test('one identity per daemon id, and each change is the next version', () => {
    const one = withBox(EMPTY_BOX_LIST, ENTRY_A);
    expect(one).toEqual({ version: 1, boxes: [ENTRY_A] });
    if (one === null) throw new Error('listed');
    // The same box again changes nothing; the same id under another identity is refused.
    expect(withBox(one, ENTRY_A)).toBe(one);
    expect(withBox(one, { ...ENTRY_A, identity: ENTRY_B.identity })).toBeNull();
    const two = withBox(one, ENTRY_B);
    expect(two).toEqual({ version: 2, boxes: [ENTRY_A, ENTRY_B] });
    if (two === null) throw new Error('listed');
    expect(withoutBox(two, 'box-a')).toEqual({ version: 3, boxes: [ENTRY_B] });
    expect(withoutBox(two, 'box-z')).toBe(two);
  });

  test('it opens only under its key, account and version, and a missing one is empty', async () => {
    const key = await vaultKey();
    const sealed = await sealBoxList(key, 'user-1', 4, [ENTRY_A, ENTRY_B]);
    expect(await openBoxList(key, 'user-1', sealed)).toEqual({
      version: 4,
      boxes: [ENTRY_A, ENTRY_B],
    });
    expect(await openBoxList(key, 'user-2', sealed)).toBeNull();
    expect(await openBoxList(key, 'user-1', { ...sealed, version: 3 })).toBeNull();
    const other = await crypto.subtle.importKey(
      'raw',
      new Uint8Array(32).fill(8),
      'AES-GCM',
      false,
      ['encrypt', 'decrypt'],
    );
    expect(await openBoxList(other, 'user-1', sealed)).toBeNull();
    expect(await openBoxList(key, 'user-1', null)).toBe(EMPTY_BOX_LIST);
    // A list naming one id twice is not one this browser wrote.
    const doubled = await sealBoxList(key, 'user-1', 5, [ENTRY_A, { ...ENTRY_A }]);
    expect(await openBoxList(key, 'user-1', doubled)).toBeNull();
  });
});

describe('listed boxes', () => {
  beforeAll(async () => {
    initSync({
      module: readFileSync(
        new URL('../../../../packages/e2e-wasm/pkg/e2e_wasm_bg.wasm', import.meta.url),
      ),
    });
    await loadE2eWasmModule();
  });

  test('a box is listed only under the identity its root-signed binding names', () => {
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
    });
    const boxA = box('box-a', bind('box-a'));
    // Bound under another id, or to another identity than the keys shown.
    const boxB = box('box-b', bind('box-other'));
    const boxC = box('box-c', bind('box-c', ENTRY_B.identity));
    // On no list.
    const boxD = box('box-d', bind('box-d'));
    const boxE = box('box-e', '{');
    const boxes = [boxA, boxB, boxC, boxD, boxE];
    expect(boundIdentity(account, boxA)).toBe(identity);
    expect(boundIdentity(account, boxB)).toBeNull();
    expect(boundIdentity(account, boxE)).toBeNull();
    const list = {
      version: 1,
      boxes: ['box-a', 'box-b', 'box-c', 'box-e'].map((deviceId) => ({ deviceId, identity })),
    };
    expect([...listedBoxes(account, list, boxes)]).toEqual(['box-a']);
    // The list holds another identity for the id: the box shown is not the one listed.
    expect([
      ...listedBoxes(
        account,
        { version: 1, boxes: [{ deviceId: 'box-a', identity: ENTRY_B.identity }] },
        boxes,
      ),
    ]).toEqual([]);
    // The server shows the listed id twice, once under another identity the
    // root bound to it: neither row is listed, so neither key is sealed to.
    const twice = [box('box-a', bind('box-a')), box('box-a', bind('box-a', ENTRY_B.identity))];
    expect([...listedBoxes(account, list, twice)]).toEqual([]);
    // No list opened here: nothing is listed.
    expect([...listedBoxes(account, null, boxes)]).toEqual([]);
    root.free();
  });
});
