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
const {
  composeBoxDelivery,
  everyBox,
  needsDelivery,
  receivesDelivery,
  sealDeliveries,
  waitingBoxes,
} = await import('./box-deliveries');

const CLAUDE = { claude: { token: 'claude-box-credential' } };
const CHALLENGE = Buffer.alloc(32, 1).toString('base64url');
const REPLACED = Buffer.alloc(32, 2).toString('base64url');

/**
 * A box whose delivery `revision` was sealed under `sealedUnder` and applied
 * up to `applied`, or refused, and whether a delivery of this browser's
 * delegation was refused under the challenge it holds.
 */
function box(
  deviceId: string,
  revision: number,
  keyed = true,
  {
    challenge = keyed ? CHALLENGE : null,
    sealedUnder = revision === 0 ? null : CHALLENGE,
    applied = revision,
    refused = false,
    refusedHere = false,
  }: {
    challenge?: string | null;
    sealedUnder?: string | null;
    applied?: number;
    refused?: boolean;
    refusedHere?: boolean;
  } = {},
): SecretBox {
  return {
    deviceId,
    name: deviceId,
    identityPublicKey: '',
    identityP256PublicKey: '',
    daemonBinding: '{}',
    deliveryKey: keyed ? { publicKey: '', signature: '', p256Signature: '' } : null,
    challenge,
    deliveryRevision: revision,
    deliveryChallenge: sealedUnder,
    appliedRevision: applied,
    deliveryRefused: refused,
    refusedHere,
  };
}

function targets(
  boxes: readonly SecretBox[],
  keys: ReadonlyMap<string, Uint8Array>,
  listed: Iterable<string> = boxes.map((candidate) => candidate.deviceId),
): DeliveryTargets {
  return { boxes, keys, listed: new Set(listed) };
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

  test('a box needs a delivery when it was never sealed one, or the one it was sent went stale', () => {
    expect(needsDelivery(box('box-a', 0))).toBe(true);
    expect(needsDelivery(box('box-a', 3))).toBe(false);
    // Sent, not yet applied, under the challenge it holds: on its way.
    expect(needsDelivery(box('box-a', 3, true, { applied: 2 }))).toBe(false);
    // Sent under a challenge the daemon has replaced: it will never open.
    expect(needsDelivery(box('box-a', 3, true, { applied: 2, sealedUnder: REPLACED }))).toBe(true);
    // Applied, and the daemon moved on to the next challenge: nothing pending.
    expect(needsDelivery(box('box-a', 3, true, { sealedUnder: REPLACED }))).toBe(false);
    // No challenge announced yet: nothing can be sealed.
    expect(needsDelivery(box('box-a', 0, true, { challenge: null }))).toBe(false);
  });

  test('a delivery the daemon refused is sealed again once by each delegation', () => {
    // Signed by a delegation that expired while the box was stopped: this one reseals it.
    expect(needsDelivery(box('box-a', 3, true, { applied: 2, refused: true }))).toBe(true);
    // The daemon already refused one of this delegation's under the challenge it
    // holds: sealed again here, it would only be refused again.
    expect(
      needsDelivery(box('box-a', 3, true, { applied: 2, refused: true, refusedHere: true })),
    ).toBe(false);
    // Its write failed after the daemon moved its challenge: refused and stale,
    // it is still sealed again at most once per delegation.
    const failed = { applied: 2, refused: true, sealedUnder: REPLACED };
    expect(needsDelivery(box('box-a', 3, true, failed))).toBe(true);
    expect(needsDelivery(box('box-a', 3, true, { ...failed, refusedHere: true }))).toBe(false);
    // Refused, then applied by a later write: nothing pending.
    expect(needsDelivery(box('box-a', 3, true, { refused: true }))).toBe(false);
  });

  test('waiting boxes: on the secrets index, keyed here, needing a delivery, and given something', () => {
    const waiting = targets(
      [
        box('box-a', 0),
        box('box-b', 3),
        box('box-c', 0),
        box('box-d', 0, false),
        box('box-e', 2, true, { applied: 1, sealedUnder: REPLACED }),
        box('box-f', 0),
      ],
      new Map(
        ['box-a', 'box-b', 'box-c', 'box-e', 'box-f'].map((id) => [id, new Uint8Array()] as const),
      ),
      ['box-a', 'box-b', 'box-c', 'box-d', 'box-e'],
    );
    const all = {
      profiles: [...profiles, { entries: [], recipients: ['box-e'] }],
      connections: {},
    };
    expect(waitingBoxes(waiting, all)).toEqual(['box-a', 'box-e']);
    // With a connection, a box no profile names is waiting too; one the
    // index does not name never is.
    expect(waitingBoxes(waiting, { ...all, connections: CLAUDE })).toEqual([
      'box-a',
      'box-c',
      'box-e',
    ]);
  });

  test('every box means every box on the secrets index', () => {
    expect(everyBox(targets([box('box-a', 0), box('box-b', 0)], new Map(), ['box-b']))).toEqual([
      'box-b',
    ]);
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

  test('each keyed, listed box is sealed under its challenge as its next revision', () => {
    const signed: string[] = [];
    const deliveries = sealDeliveries(
      targets(
        [
          box('box-a', 2),
          box('box-b', 0, true, { challenge: REPLACED }),
          box('box-c', 0, false),
          box('box-d', 0),
          box('box-e', 0, true, { challenge: null }),
        ],
        new Map([
          ['box-a', key],
          ['box-b', key],
          ['box-d', key],
          ['box-e', key],
        ]),
        ['box-a', 'box-b', 'box-c', 'box-e'],
      ),
      (deviceId, challenge, epoch) => {
        signed.push(`${deviceId}:${Buffer.from(challenge).toString('base64url')}:${epoch}`);
        return { certificate: 'certificate', signature: 'signature' };
      },
      ['box-a', 'box-b', 'box-c', 'box-d', 'box-e'],
      { profiles, connections: CLAUDE },
      7,
    );
    // A box with no key or challenge yet is left for when they arrive; one
    // the index does not name is never sealed to.
    expect(
      deliveries?.map(
        ({ deviceId, revision, challenge, epoch }) =>
          `${deviceId}@${revision}:${challenge}:${epoch}`,
      ),
    ).toEqual([`box-a@3:${CHALLENGE}:7`, `box-b@1:${REPLACED}:7`]);
    // The signature covers the epoch the deliveries were composed at.
    expect(signed).toEqual([`box-a:${CHALLENGE}:7`, `box-b:${REPLACED}:7`]);
  });

  test('a listed box whose announced key did not verify refuses the whole write', () => {
    expect(
      sealDeliveries(
        targets([box('box-a', 0), box('box-b', 0)], new Map([['box-a', key]])),
        () => ({ certificate: 'certificate', signature: 'signature' }),
        ['box-a', 'box-b'],
        { profiles: [], connections: CLAUDE },
        1,
      ),
    ).toBeNull();
  });
});
