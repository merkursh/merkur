import { afterAll, beforeAll, expect, test } from 'bun:test';
import { BoxHostAuthority, BoxHostKey } from '../../../../packages/e2e-wasm/pkg/e2e_wasm.js';
import { loadE2eWasmModule } from '../lib/e2e-wasm-module';
import { requestBoxLinks } from './box-link';
import { decodeBase64Url, encodeBase64Url } from './encoding';

const ORIGIN = 'https://app.merkur.test';
const CODE = `claim-1.${'A'.repeat(43)}`;
const previousPin = process.env.VITE_MERKUR_BOX_HOST_AUTHORITY_KEY;

let authority: BoxHostAuthority;
let hosts: Map<string, BoxHostKey>;

beforeAll(async () => {
  await loadE2eWasmModule();
  authority = new BoxHostAuthority(new Uint8Array(32).fill(1));
  process.env.VITE_MERKUR_BOX_HOST_AUTHORITY_KEY = encodeBase64Url(authority.publicKey);
  hosts = new Map(
    ['fsn-1', 'fsn-2'].map((id, index) => [id, new BoxHostKey(new Uint8Array(64).fill(index + 2))]),
  );
});

afterAll(() => {
  if (previousPin === undefined) delete process.env.VITE_MERKUR_BOX_HOST_AUTHORITY_KEY;
  else process.env.VITE_MERKUR_BOX_HOST_AUTHORITY_KEY = previousPin;
});

/** A host as the server serves it, certified by `signer` for `certifiedAs`. */
function served(id: string, signer = authority, certifiedAs = id) {
  const key = hosts.get(id);
  if (key === undefined) throw new Error(`no test host ${id}`);
  return {
    id,
    linkKey: encodeBase64Url(key.encapsulationKey),
    linkKeySignature: encodeBase64Url(
      signer.certify(certifiedAs, ORIGIN, key.encapsulationKey, new Uint8Array(32).fill(9)),
    ),
  };
}

function seal(hostId: string, ciphertext: string): string {
  const key = hosts.get(hostId);
  if (key === undefined) throw new Error(`no test host ${hostId}`);
  return encodeBase64Url(
    key.sealLinkCode(
      decodeBase64Url(ciphertext),
      'box-1',
      ORIGIN,
      CODE,
      crypto.getRandomValues(new Uint8Array(32)),
    ),
  );
}

test('a request goes to each certified host, and the answering host opens it', async () => {
  const requests = await requestBoxLinks(
    [served('fsn-1'), served('fsn-2')],
    'box-1',
    ORIGIN,
    () => {
      throw new Error('every host is certified');
    },
  );
  expect(requests.links.map((link) => link.hostId)).toEqual(['fsn-1', 'fsn-2']);
  const toSecond = requests.links[1]?.ciphertext ?? '';
  expect(requests.open('fsn-2', seal('fsn-2', toSecond))).toBe(CODE);
});

test("the answer opens only with the answering host's request", async () => {
  const requests = await requestBoxLinks(
    [served('fsn-1'), served('fsn-2')],
    'box-1',
    ORIGIN,
    () => {},
  );
  const toFirst = requests.links[0]?.ciphertext ?? '';
  expect(() => requests.open('fsn-2', seal('fsn-1', toFirst))).toThrow();
});

test('a host whose certificate does not verify is left out, and with none left nothing is sent', async () => {
  const uncertified: string[] = [];
  const other = new BoxHostAuthority(new Uint8Array(32).fill(7));
  // fsn-2 signed by another authority, then fsn-1's key presented under fsn-2's name.
  for (const impostor of [served('fsn-2', other), { ...served('fsn-1'), id: 'fsn-2' }]) {
    const requests = await requestBoxLinks([served('fsn-1'), impostor], 'box-1', ORIGIN, (hostId) =>
      uncertified.push(hostId),
    );
    expect(requests.links.map((link) => link.hostId)).toEqual(['fsn-1']);
    requests.dispose();
  }
  expect(uncertified).toEqual(['fsn-2', 'fsn-2']);
  await expect(
    requestBoxLinks([served('fsn-2', other)], 'box-1', ORIGIN, () => {}),
  ).rejects.toThrow('no box host has a certified link key');
  other.free();
});

test('a list naming a host twice is refused before anything is sealed', async () => {
  await expect(
    requestBoxLinks([served('fsn-1'), served('fsn-1')], 'box-1', ORIGIN, () => {}),
  ).rejects.toThrow('names a host twice');
});

test('disposing wipes the requests, after which none opens', async () => {
  const requests = await requestBoxLinks([served('fsn-1')], 'box-1', ORIGIN, () => {});
  const sealed = seal('fsn-1', requests.links[0]?.ciphertext ?? '');
  requests.dispose();
  requests.dispose();
  expect(() => requests.open('fsn-1', sealed)).toThrow();
});
