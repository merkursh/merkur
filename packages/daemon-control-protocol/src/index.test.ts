import { describe, expect, test } from 'bun:test';

import {
  createDaemonControlCommandAckMessage,
  createDaemonControlDelegationRevokeMessage,
  createDaemonControlLeaseMessage,
  createDaemonControlRegisteredMessage,
  createDaemonControlReleaseStagedMessage,
  createDaemonControlRevocationMessage,
  createDaemonControlSecretKeyMessage,
  createDaemonControlSecretsHeldMessage,
  createDaemonControlSecretsMessage,
  createDaemonControlSessionCancelMessage,
  createDaemonControlSessionStartMessage,
  createDaemonControlSupersededMessage,
  createDaemonControlTelemetryMessage,
  createDaemonControlTraversalRegisterMessage,
  DAEMON_CONTROL_PROTOCOL_VERSION,
  MAX_DAEMON_CONTROL_FRAME_BYTES,
  parseDaemonControlDaemonMessage,
  parseDaemonControlServerMessage,
  SECRET_DELIVERY_PLAINTEXT_MAX_BYTES,
} from './index';

const CERT_HASH = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
const CLIENT_NONCE = Buffer.alloc(32, 8).toString('base64url');
const ENCAPSULATION_KEY = Buffer.alloc(1_568, 9).toString('base64url');
const AUTHORIZATION_HASH = Buffer.alloc(64, 10).toString('base64url');
const DELEGATE_PUBLIC_KEY = Buffer.alloc(2_592, 11).toString('base64url');
const DELEGATION_SIGNATURE = Buffer.alloc(4_627, 12).toString('base64url');
const REVOCATION_NONCE = Buffer.alloc(32, 13).toString('base64url');
const ISSUED_AT = 1_800_000_000_000;
const EXPIRES_AT = ISSUED_AT + 30 * 24 * 60 * 60 * 1_000;

const EDGES = [
  {
    edgeWtUrl: 'https://edge.example:4433/',
    certHashes: [CERT_HASH, btoa(String.fromCharCode(...new Uint8Array(32).fill(8)))],
  },
];

/** The relay a lease or registration gives an account that may use the service. */
function relay(edges: typeof EDGES | []) {
  return {
    stunTicket: 'ticket',
    stunTicketSecret: 'secret',
    stunTicketLifetimeMs: 4_000,
    edgeAttachTicket: 'A'.repeat(56),
    edges,
  };
}

const SESSION_OFFER = {
  userId: 'user-1',
  purpose: 'terminal',
  delegationId: 'delegation-1',
  clientNonce: CLIENT_NONCE,
  encapsulationKey: ENCAPSULATION_KEY,
  edgeWtUrl: 'https://edge.example/session',
  edgeCertHashes: [CERT_HASH],
  resumesSessionId: 'session-0',
} as const;

const DELEGATION_CERTIFICATE = {
  userId: 'user-1',
  rootKeyCommitment: AUTHORIZATION_HASH,
  delegationId: 'delegation-1',
  delegatePublicKey: DELEGATE_PUBLIC_KEY,
  scopes: ['terminal-session', 'session-revoke'],
  serverOrigin: 'https://merkur.example',
  rootEpoch: 1,
  issuedAt: ISSUED_AT,
  expiresAt: EXPIRES_AT,
  signature: DELEGATION_SIGNATURE,
} as const;

const DELEGATION_REVOCATION = {
  userId: 'user-1',
  rootKeyCommitment: AUTHORIZATION_HASH,
  actorDelegationId: 'delegation-1',
  targets: [
    { delegationId: 'delegation-1', expiresAt: EXPIRES_AT },
    { delegationId: 'delegation-2', expiresAt: EXPIRES_AT },
  ],
  issuedAt: ISSUED_AT + 1_000,
  nonce: REVOCATION_NONCE,
  signature: DELEGATION_SIGNATURE,
} as const;

describe('daemon control protocol v1', () => {
  test('native observation registration is exact and bounded', () => {
    const registration = createDaemonControlTraversalRegisterMessage(
      'traversal-1',
      {
        sessionId: 'session-1',
        browserNodeId: 'native-1',
        delegationId: 'delegation-1',
        rebindCounter: 2,
        generation: 4,
        ticket: Buffer.alloc(41, 7).toString('base64url'),
        receiptKey: Buffer.alloc(32, 8).toString('base64url'),
        lifetimeMs: 90_000,
      },
      '',
    );
    expect(parseDaemonControlServerMessage(JSON.stringify(registration))).toEqual(registration);
    for (const change of [
      { receiptKey: 'short' },
      { ticket: 'short' },
      { lifetimeMs: 0 },
      { rebindCounter: -1 },
      { rebindCounter: 1.5 },
      { rebindCounter: Number.MAX_SAFE_INTEGER + 1 },
      { generation: 0 },
      { generation: -1 },
      { generation: 1.5 },
      { generation: Number.MAX_SAFE_INTEGER + 1 },
      { lifetimeMs: 90_001 },
      { extra: true },
    ]) {
      expect(
        parseDaemonControlServerMessage(JSON.stringify({ ...registration, ...change })),
      ).toBeNull();
    }
    const { rebindCounter: _omitted, ...missing } = registration;
    expect(parseDaemonControlServerMessage(JSON.stringify(missing))).toBeNull();
    const { generation: _generation, ...missingGeneration } = registration;
    expect(parseDaemonControlServerMessage(JSON.stringify(missingGeneration))).toBeNull();
  });
  test('round-trips every exact daemon message variant', () => {
    const messages = [
      createDaemonControlCommandAckMessage('command-1', { status: 'accepted' }),
      createDaemonControlCommandAckMessage('command-2', {
        status: 'rejected',
        reason: 'dataplane_backpressure',
      }),
    ];
    for (const message of messages) {
      expect(parseDaemonControlDaemonMessage(JSON.stringify(message))).toEqual(message);
    }
  });

  test('round-trips every exact server message variant', () => {
    const messages = [
      createDaemonControlRegisteredMessage(
        'connection-1',
        'presence-1',
        1,
        0,
        2_000,
        5_000,
        ['stun.test:3478', 'stun.test:3479'],
        relay(EDGES),
        null,
        true,
      ),
      createDaemonControlRegisteredMessage(
        'connection-1',
        'presence-1',
        1,
        0,
        2_000,
        5_000,
        ['stun.test:3478'],
        relay(EDGES),
        'v2.0.0',
        false,
      ),
      createDaemonControlReleaseStagedMessage('v2.1.0'),
      createDaemonControlTelemetryMessage(true),
      createDaemonControlTelemetryMessage(false),
      createDaemonControlLeaseMessage(3, relay(EDGES)),
      createDaemonControlRevocationMessage(4),
      createDaemonControlSessionStartMessage(
        'command-1',
        'session-1',
        'browser-1',
        SESSION_OFFER,
        '',
      ),
      createDaemonControlSessionCancelMessage('command-2', 'session-1', 'browser-1', ''),
      createDaemonControlDelegationRevokeMessage(
        'command-3',
        DELEGATION_CERTIFICATE,
        DELEGATION_REVOCATION,
        '',
      ),
      createDaemonControlSupersededMessage(),
    ];
    for (const message of messages) {
      expect(
        parseDaemonControlServerMessage(new TextEncoder().encode(JSON.stringify(message))),
      ).toEqual(message);
    }
  });

  test('names a staged release only by an exact release tag', () => {
    for (const release of ['dev', 'v2.0', '2.0.0', 'v2.0.0 ', 7]) {
      expect(
        parseDaemonControlServerMessage({ type: 'release_staged', version: 1, release }),
      ).toBeNull();
    }
    expect(
      parseDaemonControlServerMessage({
        ...createDaemonControlReleaseStagedMessage('v2.0.0'),
        sequence: 3,
      }),
    ).toBeNull();
  });

  test('rejects legacy versions, aliases, extra fields, and inexact ack variants', () => {
    expect(
      parseDaemonControlServerMessage({ type: 'revocation', revocationGeneration: 1 }),
    ).toBeNull();
    expect(
      parseDaemonControlServerMessage({
        ...createDaemonControlRevocationMessage(1),
        protocol_version: DAEMON_CONTROL_PROTOCOL_VERSION,
      }),
    ).toBeNull();
    expect(parseDaemonControlDaemonMessage({ type: 'heartbeat', version: 1 })).toBeNull();
    expect(
      parseDaemonControlDaemonMessage({
        ...createDaemonControlCommandAckMessage('command-1', { status: 'accepted' }),
        reason: 'not_allowed_on_accepted',
      }),
    ).toBeNull();
    expect(
      parseDaemonControlDaemonMessage({
        type: 'command_ack',
        version: DAEMON_CONTROL_PROTOCOL_VERSION,
        commandId: 'command-1',
        status: 'rejected',
      }),
    ).toBeNull();
  });

  test('accepts only distinct canonical edges with one or two distinct hashes', () => {
    const lease = createDaemonControlLeaseMessage(3, relay([]));
    expect(parseDaemonControlServerMessage(lease)).toEqual(lease);
    const [edge] = EDGES;
    const relayed = lease.relay;
    if (relayed === null) throw new Error('a lease with a relay');
    for (const edges of [
      [{ ...edge, edgeWtUrl: 'http://edge.example:4433/' }],
      [{ ...edge, certHashes: [] }],
      [{ ...edge, certHashes: [CERT_HASH, CERT_HASH] }],
      [{ ...edge, certHashes: ['not-a-hash'] }],
      [edge, edge],
      [{ edgeWtUrl: edge?.edgeWtUrl, cert_hashes: edge?.certHashes }],
      Array.from({ length: 33 }, (_, index) => ({
        ...edge,
        edgeWtUrl: `https://edge-${index}.example:4433/`,
      })),
    ]) {
      expect(
        parseDaemonControlServerMessage({ ...lease, relay: { ...relayed, edges } }),
      ).toBeNull();
    }
    const { edges: _omitted, ...edgeless } = relayed;
    expect(parseDaemonControlServerMessage({ ...lease, relay: edgeless })).toBeNull();
  });

  test('accepts only an edge attach ticket of the exact wire length', () => {
    const lease = createDaemonControlLeaseMessage(3, relay(EDGES));
    expect(parseDaemonControlServerMessage(lease)).toEqual(lease);
    const relayed = lease.relay;
    if (relayed === null) throw new Error('a lease with a relay');
    for (const edgeAttachTicket of ['', 'A'.repeat(55), 'A'.repeat(57), `${'A'.repeat(55)}=`]) {
      expect(
        parseDaemonControlServerMessage({ ...lease, relay: { ...relayed, edgeAttachTicket } }),
      ).toBeNull();
    }
    const { edgeAttachTicket: _omitted, ...unticketed } = relayed;
    expect(parseDaemonControlServerMessage({ ...lease, relay: unticketed })).toBeNull();
  });

  test('a lease or registration without a relay withdraws it, and a relay is exact', () => {
    const lease = createDaemonControlLeaseMessage(3, null);
    expect(parseDaemonControlServerMessage(JSON.stringify(lease))).toEqual(lease);
    const registered = createDaemonControlRegisteredMessage(
      'connection-1',
      'presence-1',
      1,
      0,
      2_000,
      5_000,
      ['stun.test:3478'],
      null,
      null,
      true,
    );
    expect(parseDaemonControlServerMessage(JSON.stringify(registered))).toEqual(registered);
    const { relay: _omitted, ...unstated } = lease;
    expect(parseDaemonControlServerMessage(unstated)).toBeNull();
    expect(
      parseDaemonControlServerMessage({ ...lease, relay: { ...relay(EDGES), extra: true } }),
    ).toBeNull();
    for (const stunTicketLifetimeMs of [0, -1, 1.5, '4000']) {
      expect(
        parseDaemonControlServerMessage({
          ...lease,
          relay: { ...relay(EDGES), stunTicketLifetimeMs },
        }),
      ).toBeNull();
    }
  });

  test('telemetry messages require one exact boolean', () => {
    for (const enabled of [true, false]) {
      const message = createDaemonControlTelemetryMessage(enabled);
      expect(parseDaemonControlServerMessage(JSON.stringify(message))).toEqual(message);
      expect(parseDaemonControlServerMessage({ ...message, extra: true })).toBeNull();
      const { enabled: _omitted, ...missing } = message;
      expect(parseDaemonControlServerMessage(missing)).toBeNull();
    }
    for (const enabled of [0, 1, 'true', 'false', null, undefined, {}, []]) {
      expect(
        parseDaemonControlServerMessage({ type: 'telemetry', version: 1, enabled }),
      ).toBeNull();
    }
  });

  test('rejects a silence window no longer than the ping interval', () => {
    const registered = createDaemonControlRegisteredMessage(
      'connection-1',
      'presence-1',
      1,
      0,
      2_000,
      5_000,
      ['stun.test:3478', 'stun.test:3479'],
      relay(EDGES),
      null,
      true,
    );
    for (const telemetryEnabled of [0, 1, 'true', 'false', null, undefined, {}, []]) {
      expect(parseDaemonControlServerMessage({ ...registered, telemetryEnabled })).toBeNull();
    }
    const { telemetryEnabled: _omitted, ...missingTelemetry } = registered;
    expect(parseDaemonControlServerMessage(missingTelemetry)).toBeNull();
    expect(parseDaemonControlServerMessage({ ...registered, extra: true })).toBeNull();
    expect(
      parseDaemonControlServerMessage({
        ...registered,
        silentAfterMs: registered.pingIntervalMs,
      }),
    ).toBeNull();
    expect(
      parseDaemonControlServerMessage({
        ...registered,
        pingIntervalMs: 0,
      }),
    ).toBeNull();
  });

  test('rejects oversized frames before parsing JSON', () => {
    const oversized = `{"type":"command_ack","version":1,"padding":"${'x'.repeat(
      MAX_DAEMON_CONTROL_FRAME_BYTES,
    )}"}`;
    expect(parseDaemonControlDaemonMessage(oversized)).toBeNull();
  });

  test('rejects non-canonical or duplicated edge offer material', () => {
    const valid = createDaemonControlSessionStartMessage(
      'command-1',
      'session-1',
      'browser-1',
      SESSION_OFFER,
      '',
    );
    expect(
      parseDaemonControlServerMessage({
        ...valid,
        offer: { ...valid.offer, delegationId: '' },
      }),
    ).toBeNull();
    expect(
      parseDaemonControlServerMessage({
        ...valid,
        offer: { ...valid.offer, edgeWtUrl: 'http://edge.example/session' },
      }),
    ).toBeNull();
    expect(
      parseDaemonControlServerMessage({
        ...valid,
        offer: { ...valid.offer, edgeCertHashes: [CERT_HASH, CERT_HASH] },
      }),
    ).toBeNull();
    expect(
      parseDaemonControlServerMessage({
        ...valid,
        offer: { ...valid.offer, clientNonce: CLIENT_NONCE.slice(1) },
      }),
    ).toBeNull();
    expect(
      parseDaemonControlServerMessage({
        ...valid,
        offer: { ...valid.offer, encapsulationKey: ENCAPSULATION_KEY.slice(1) },
      }),
    ).toBeNull();
  });

  test('accepts canonical loopback authorization origins and rejects insecure remote origins', () => {
    for (const serverOrigin of [
      'https://merkur.example',
      'http://localhost:54331',
      'http://127.0.0.1:54331',
      'http://[::1]:54331',
    ]) {
      const message = createDaemonControlDelegationRevokeMessage(
        'command-1',
        { ...DELEGATION_CERTIFICATE, serverOrigin },
        DELEGATION_REVOCATION,
        '',
      );
      expect(parseDaemonControlServerMessage(JSON.stringify(message))).toEqual(message);
    }
    for (const serverOrigin of [
      'http://merkur.example',
      'http://127.0.0.1.example',
      'http://[::2]',
      'http://127.0.0.1:54331/',
      'http://user@127.0.0.1:54331',
      'http://127.0.0.1:54331?query=1',
    ]) {
      const message = createDaemonControlDelegationRevokeMessage(
        'command-1',
        { ...DELEGATION_CERTIFICATE, serverOrigin },
        DELEGATION_REVOCATION,
        '',
      );
      expect(parseDaemonControlServerMessage(JSON.stringify(message))).toBeNull();
    }
  });

  test('bounds revocation target expiry relative to statement issuance', () => {
    const valid = createDaemonControlDelegationRevokeMessage(
      'command-1',
      DELEGATION_CERTIFICATE,
      DELEGATION_REVOCATION,
      '',
    );
    for (const expiresAt of [
      valid.revocation.issuedAt,
      valid.revocation.issuedAt - 1,
      valid.revocation.issuedAt + 30 * 24 * 60 * 60 * 1_000 + 1,
    ]) {
      expect(
        parseDaemonControlServerMessage({
          ...valid,
          revocation: {
            ...valid.revocation,
            targets: [{ delegationId: 'delegation-1', expiresAt }],
          },
        }),
      ).toBeNull();
    }
  });

  test('requires canonical delegation certificate and revocation ordering', () => {
    const valid = createDaemonControlDelegationRevokeMessage(
      'command-1',
      DELEGATION_CERTIFICATE,
      DELEGATION_REVOCATION,
      '',
    );
    expect(parseDaemonControlServerMessage(JSON.stringify(valid))).toEqual(valid);
    expect(
      parseDaemonControlServerMessage({
        ...valid,
        actorCertificate: {
          ...valid.actorCertificate,
          expiresAt: valid.actorCertificate.expiresAt - 1,
        },
      }),
    ).toBeNull();
    expect(
      parseDaemonControlServerMessage({
        ...valid,
        revocation: {
          ...valid.revocation,
          targets: [...valid.revocation.targets].reverse(),
        },
      }),
    ).toBeNull();

    const { signature, ...certificateWithoutSignature } = valid.actorCertificate;
    expect(
      parseDaemonControlServerMessage(
        JSON.stringify({
          ...valid,
          actorCertificate: { signature, ...certificateWithoutSignature },
        }),
      ),
    ).toBeNull();
  });
  /**
   * Trace context on a command.
   *
   * `hasExactKeys` means an omitted `traceparent` is a *rejected frame*, not a
   * missing attribute — which is exactly why it is a required key carrying the
   * empty string rather than an optional one. A daemon that silently dropped
   * commands from a newer server would be far worse than one that fails loudly.
   */
  describe('traceparent', () => {
    const VALID = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
    const encode = (message: unknown) => new TextEncoder().encode(JSON.stringify(message));

    test('round-trips a valid value on session_start', () => {
      const message = createDaemonControlSessionStartMessage(
        'command-1',
        'session-1',
        'browser-1',
        SESSION_OFFER,
        VALID,
      );
      const parsed = parseDaemonControlServerMessage(encode(message));
      expect(parsed).toEqual(message);
    });

    test('accepts the empty string, which means the sender had no active span', () => {
      const message = createDaemonControlSessionCancelMessage(
        'command-1',
        'session-1',
        'browser-1',
        '',
      );
      const parsed = parseDaemonControlServerMessage(encode(message));
      expect(parsed).toEqual(message);
    });

    test.each([
      ['a malformed value', 'not-a-traceparent'],
      ['a future version', '01-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01'],
      ['uppercase hex', '00-0AF7651916CD43DD8448EB211C80319C-b7ad6b7169203331-01'],
      ['a non-string', 42],
    ])('rejects %s', (_label, traceparent) => {
      const message = {
        ...createDaemonControlSessionCancelMessage('command-1', 'session-1', 'browser-1', ''),
        traceparent,
      };
      expect(parseDaemonControlServerMessage(encode(message))).toBeNull();
    });

    test('a command missing the key entirely is rejected', () => {
      const { traceparent, ...withoutTraceparent } = createDaemonControlSessionCancelMessage(
        'command-1',
        'session-1',
        'browser-1',
        '',
      );
      expect(traceparent).toBe('');
      expect(parseDaemonControlServerMessage(encode(withoutTraceparent))).toBeNull();
    });
  });
  test('secret messages carry exact key, signature and delivery lengths', () => {
    const challenge = Buffer.alloc(32, 6).toString('base64url');
    const key = createDaemonControlSecretKeyMessage(
      ENCAPSULATION_KEY,
      DELEGATION_SIGNATURE,
      Buffer.alloc(64, 3).toString('base64url'),
      challenge,
    );
    expect(parseDaemonControlDaemonMessage(JSON.stringify(key))).toEqual(key);
    for (const changed of [
      { p256Signature: 'AAAA' },
      { publicKey: DELEGATE_PUBLIC_KEY },
      { challenge: Buffer.alloc(31, 6).toString('base64url') },
      { challenge: undefined },
    ]) {
      expect(parseDaemonControlDaemonMessage(JSON.stringify({ ...key, ...changed }))).toBeNull();
    }

    // What the daemon holds after a delivery: `0` when it did not apply, and
    // whether it refused the delivery for what it is.
    for (const [revision, refused] of [
      [0, 5],
      [0, 0],
      [4, 0],
    ] as const) {
      const held = createDaemonControlSecretsHeldMessage(revision, challenge, refused);
      expect(parseDaemonControlDaemonMessage(JSON.stringify(held))).toEqual(held);
    }
    const held = createDaemonControlSecretsHeldMessage(4, challenge, 0);
    for (const changed of [
      { revision: -1 },
      { revision: 4_294_967_296 },
      { challenge: 'AAAA' },
      { refused: true },
      { refused: -1 },
      { refused: 4_294_967_296 },
      { refused: undefined },
      // Applied and refused at once.
      { refused: 3 },
      { deliveryVersion: 4 },
    ]) {
      expect(parseDaemonControlDaemonMessage(JSON.stringify({ ...held, ...changed }))).toBeNull();
    }

    const smallest = Buffer.alloc(1_568 + 16, 5).toString('base64url');
    const largest = Buffer.alloc(1_568 + 16 + SECRET_DELIVERY_PLAINTEXT_MAX_BYTES, 5).toString(
      'base64url',
    );
    // A certificate as large as its fields allow: a 2 KiB origin, 128-byte ids.
    const certificate = JSON.stringify({
      userId: 'u'.repeat(128),
      rootKeyCommitment: AUTHORIZATION_HASH,
      delegationId: 'd'.repeat(128),
      delegatePublicKey: DELEGATE_PUBLIC_KEY,
      scopes: ['terminal-session', 'session-revoke'],
      serverOrigin: `https://${'o'.repeat(2_030)}.test`,
      rootEpoch: Number.MAX_SAFE_INTEGER,
      issuedAt: ISSUED_AT,
      expiresAt: EXPIRES_AT,
      signature: DELEGATION_SIGNATURE,
    });
    const secrets = (revision: number, sealed: string, epoch = 3) =>
      createDaemonControlSecretsMessage(revision, epoch, sealed, certificate, DELEGATION_SIGNATURE);
    for (const sealed of [smallest, largest]) {
      expect(parseDaemonControlServerMessage(JSON.stringify(secrets(2, sealed)))).toEqual(
        secrets(2, sealed),
      );
    }
    // Unreadable deliveries are told apart from a broken link, so the daemon
    // can refuse them on their own.
    const unreadable = { type: 'secrets_unreadable', version: 1 } as const;
    for (const sealed of [
      Buffer.alloc(1_568 + 15, 5).toString('base64url'),
      Buffer.alloc(1_568 + 17 + SECRET_DELIVERY_PLAINTEXT_MAX_BYTES, 5).toString('base64url'),
      `${smallest}=`,
    ]) {
      expect(parseDaemonControlServerMessage(JSON.stringify(secrets(2, sealed)))).toEqual(
        unreadable,
      );
    }
    // Revisions or epochs out of bounds, a malformed certificate or signature.
    for (const revision of [0, 4_294_967_296]) {
      expect(parseDaemonControlServerMessage(JSON.stringify(secrets(revision, smallest)))).toEqual(
        unreadable,
      );
      expect(
        parseDaemonControlServerMessage(JSON.stringify(secrets(2, smallest, revision))),
      ).toEqual(unreadable);
    }
    for (const changed of [{ signature: 'AAAA' }, { certificate: '\u0001' }, { extra: 1 }]) {
      expect(
        parseDaemonControlServerMessage(JSON.stringify({ ...secrets(2, smallest), ...changed })),
      ).toEqual(unreadable);
    }
    // Another protocol version is still not a message at all.
    expect(
      parseDaemonControlServerMessage(JSON.stringify({ ...secrets(2, smallest), version: 2 })),
    ).toBeNull();
    // The largest delivery with the largest certificate still fits one frame.
    expect(
      new TextEncoder().encode(JSON.stringify(secrets(4_294_967_295, largest, 4_294_967_295)))
        .byteLength,
    ).toBeLessThanOrEqual(MAX_DAEMON_CONTROL_FRAME_BYTES);
  });
});
