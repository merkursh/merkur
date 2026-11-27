import { beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type { SecretBox } from '@merkur/shared/api-schema';
import { encodeBoxDelivery, parseBoxDelivery } from '@merkur/shared/secret-entries';

import { BoxHostKey, initSync } from '../../../../packages/e2e-wasm/pkg/e2e_wasm.js';
import { loadE2eWasmModule } from '../lib/e2e-wasm-module';
import type { DeliveryContents, DeliveryTargets } from './box-deliveries';
import { boxCredentialOf } from './connection-records';

// The API client the account workflow imports reads the page origin when it loads.
if (globalThis.location === undefined) {
  Object.defineProperty(globalThis, 'location', {
    value: { origin: 'https://merkur.test' },
    configurable: true,
  });
}
const { composeBoxDelivery, receivesDelivery, sealDeliveries, waitingBoxes } = await import(
  './box-deliveries'
);

const CLAUDE = { claude: { token: 'claude-box-credential' } };

function box(deviceId: string, deliveryVersion: number, keyed = true): SecretBox {
  return {
    deviceId,
    name: deviceId,
    identityPublicKey: '',
    identityP256PublicKey: '',
    daemonBinding: '{}',
    deliveryKey: keyed ? { publicKey: '', signature: '', p256Signature: '' } : null,
    deliveryVersion,
    appliedVersion: deliveryVersion,
  };
}

const profiles = [
  { entries: [['REGION', 'eu']] as const, recipients: ['box-a'] },
  { entries: [['REGION', 'us']] as const, recipients: ['box-a', 'box-b'] },
];

describe('composing a delivery', () => {
  test("a box gets its profile's entries and every active connection", () => {
    const contents: DeliveryContents = { profiles, connections: CLAUDE };
    // The first profile, in creation order, that names it.
    expect(composeBoxDelivery(contents, 'box-a')).toEqual({
      entries: [['REGION', 'eu']],
      connections: CLAUDE,
    });
    expect(composeBoxDelivery(contents, 'box-b').entries).toEqual([['REGION', 'us']]);
    // A box no profile names still gets the connections.
    expect(composeBoxDelivery(contents, 'box-c')).toEqual({ entries: [], connections: CLAUDE });
  });

  test('a box receives something once a profile names it or the account has a connection', () => {
    expect(receivesDelivery({ profiles, connections: {} }, 'box-c')).toBe(false);
    expect(receivesDelivery({ profiles, connections: {} }, 'box-b')).toBe(true);
    expect(receivesDelivery({ profiles: [], connections: CLAUDE }, 'box-c')).toBe(true);
  });

  test('waiting boxes: keyed here, never sealed anything, and given something', () => {
    const targets: DeliveryTargets = {
      boxes: [box('box-a', 0), box('box-b', 3), box('box-c', 0), box('box-d', 0, false)],
      keys: new Map([
        ['box-a', new Uint8Array()],
        ['box-b', new Uint8Array()],
        ['box-c', new Uint8Array()],
      ]),
    };
    expect(waitingBoxes(targets, { profiles, connections: {} })).toEqual(['box-a']);
    // With a connection, a box no profile names is waiting too.
    expect(waitingBoxes(targets, { profiles, connections: CLAUDE })).toEqual(['box-a', 'box-c']);
  });

  test('the box credential carries no renewable token', () => {
    const bytes = encodeBoxDelivery({
      entries: [],
      connections: boxCredentialOf({
        provider: 'codex',
        accessToken: ['header', 'access', 'mac'].join('.'),
        idToken: ['header', 'identity', 'mac'].join('.'),
        accountId: 'account-1',
        refreshToken: 'renewable',
        refreshedAt: 1_700_000_000_000,
        expiresAt: 1_700_864_000_000,
      }),
    });
    expect(new TextDecoder().decode(bytes)).not.toContain('renewable');
    expect(parseBoxDelivery(bytes)?.connections.codex?.accountId).toBe('account-1');
  });
});

describe('sealing deliveries', () => {
  let key: Uint8Array;
  beforeAll(async () => {
    // From the file, not a fetch another test in the run may have replaced.
    initSync({
      module: readFileSync(
        new URL('../../../../packages/e2e-wasm/pkg/e2e_wasm_bg.wasm', import.meta.url),
      ),
    });
    await loadE2eWasmModule();
    const host = new BoxHostKey(new Uint8Array(64).fill(3));
    key = host.encapsulationKey;
    host.free();
  });

  test('each keyed box is sealed the version after its own, signed for that version', () => {
    const signed: string[] = [];
    const targets: DeliveryTargets = {
      boxes: [box('box-a', 2), box('box-b', 0), box('box-c', 0, false)],
      keys: new Map([
        ['box-a', key],
        ['box-b', key],
      ]),
    };
    const deliveries = sealDeliveries(
      targets,
      (deviceId, version) => {
        signed.push(`${deviceId}@${version}`);
        return { certificate: 'certificate', signature: 'signature' };
      },
      ['box-a', 'box-b', 'box-c'],
      { profiles, connections: CLAUDE },
    );
    // A box with no key yet is left for when its key arrives.
    expect(deliveries?.map(({ deviceId, version }) => `${deviceId}@${version}`)).toEqual([
      'box-a@3',
      'box-b@1',
    ]);
    expect(signed).toEqual(['box-a@3', 'box-b@1']);
  });

  test('a box whose announced key did not verify refuses the whole write', () => {
    const targets: DeliveryTargets = {
      boxes: [box('box-a', 0), box('box-b', 0)],
      keys: new Map([['box-a', key]]),
    };
    expect(
      sealDeliveries(
        targets,
        () => ({ certificate: 'certificate', signature: 'signature' }),
        ['box-a', 'box-b'],
        { profiles: [], connections: CLAUDE },
      ),
    ).toBeNull();
  });
});
