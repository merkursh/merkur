/** Every committed vector value the spec names, reproduced byte for byte from the spec alone. */

import { describe, expect, test } from 'bun:test';
import { ascii, b64, fromHex, hex, unb64, utf8 } from './bytes';
import {
  attemptDigest,
  bindRebindMsg1,
  derivePrologue,
  REBIND_REQUEST_MAC,
  REBIND_RESPONSE_MAC,
  rebindAnswerTranscript,
  rebindCombiner,
  rebindRequestPreamble,
  rebindResponseTranscript,
  upgradePayload,
  upgradeProof,
} from './constructions';
import {
  type AdmittedTransfer,
  ContentReceiver,
  ContentSender,
  contentKeys,
  decodeDescriptor,
} from './content';
import { FlowReceiver, FlowSender, flowKeys } from './flow';
import {
  CTX,
  compositeVerify,
  daemonIdentityFromSeed,
  kemEncapsulate,
  kemKeygen,
  mlDsaKeygen,
  mlDsaVerify,
  p256Verify,
} from './identity';
import { NoiseHandshake } from './noise';
import { chainMac, SHA512 } from './primitives';
import { issueCapability, parseCapability, verifyCapability } from './records';
import { CHANNEL, NoiseTransport } from './transport';

const VECTORS = new URL('../../shared/test-vectors/', import.meta.url);
async function vector<T>(name: string): Promise<T> {
  // SAFETY: each caller names a committed vector file and the interface that lists its fields;
  // a missing field fails that test's comparison, not silently.
  return (await Bun.file(new URL(name, VECTORS)).json()) as T;
}

interface NoiseVector {
  readonly prologue_hex: string;
  readonly psk_hex: string;
  readonly initiator_static_priv_hex: string;
  readonly initiator_ephemeral_priv_hex: string;
  readonly responder_static_priv_hex: string;
  readonly responder_ephemeral_priv_hex: string;
  readonly handshake: Record<string, string>;
  readonly initiator_to_responder: Record<'stream' | 'datagram', Section>;
  readonly responder_to_initiator: Record<'stream' | 'datagram', Section>;
}
interface Section {
  readonly channel: keyof typeof CHANNEL;
  readonly lane: number;
  readonly framed_hex: readonly string[];
  readonly plaintexts_hex: readonly string[];
}

function at(record: Record<string, string>, key: string): string {
  const value = record[key];
  if (value === undefined) throw new Error(`vector missing ${key}`);
  return value;
}

describe('noise-xxpsk3.json', async () => {
  const v = await vector<NoiseVector>('noise-xxpsk3.json');

  test('prologue is derive_prologue("vector-session", "vector-daemon", 0x42 × 64)', () => {
    expect(
      hex(derivePrologue('vector-session', 'vector-daemon', new Uint8Array(64).fill(0x42))),
    ).toBe(v.prologue_hex);
  });

  function run() {
    const initiator = new NoiseHandshake({
      role: 'initiator',
      staticPrivate: fromHex(v.initiator_static_priv_hex),
      ephemeralPrivate: fromHex(v.initiator_ephemeral_priv_hex),
      prologue: fromHex(v.prologue_hex),
      psk: fromHex(v.psk_hex),
    });
    const responder = new NoiseHandshake({
      role: 'responder',
      staticPrivate: fromHex(v.responder_static_priv_hex),
      ephemeralPrivate: fromHex(v.responder_ephemeral_priv_hex),
      prologue: fromHex(v.prologue_hex),
      psk: fromHex(v.psk_hex),
    });
    const msg1 = initiator.writeMessage(fromHex(at(v.handshake, 'msg1_payload_hex')));
    const p1 = responder.readMessage(msg1);
    const msg2 = responder.writeMessage(fromHex(at(v.handshake, 'msg2_payload_hex')));
    const p2 = initiator.readMessage(msg2);
    const msg3 = initiator.writeMessage(fromHex(at(v.handshake, 'msg3_payload_hex')));
    const p3 = responder.readMessage(msg3);
    return { initiator, responder, msg1, msg2, msg3, p1, p2, p3 };
  }

  test('handshake messages, payloads, remote statics and handshake hash', () => {
    const r = run();
    expect(hex(r.msg1)).toBe(at(v.handshake, 'msg1_hex'));
    expect(hex(r.msg2)).toBe(at(v.handshake, 'msg2_hex'));
    expect(hex(r.msg3)).toBe(at(v.handshake, 'msg3_hex'));
    expect(r.msg1.length).toBe(48);
    expect(r.msg2.length).toBe(96);
    expect(hex(r.p3)).toBe(at(v.handshake, 'msg3_payload_hex'));
    const i = r.initiator.finish();
    const d = r.responder.finish();
    expect(hex(i.remoteStatic)).toBe(at(v.handshake, 'initiator_remote_static_hex'));
    expect(hex(d.remoteStatic)).toBe(at(v.handshake, 'responder_remote_static_hex'));
    expect(hex(i.handshakeHash)).toBe(at(v.handshake, 'handshake_hash_hex'));
    expect(hex(d.handshakeHash)).toBe(at(v.handshake, 'handshake_hash_hex'));
    expect(hex(r.initiator.checkpoint.hash)).toBe(hex(r.responder.checkpoint.hash));
    expect(hex(r.initiator.checkpoint.c1)).toBe(hex(r.responder.checkpoint.c1));
  });

  test('transport records seal and open on every listed lane, replay refused', () => {
    const r = run();
    const client = new NoiseTransport('initiator', r.initiator.finish());
    const daemon = new NoiseTransport('responder', r.responder.finish());
    const sections: [NoiseTransport, NoiseTransport, Section, 'stream' | 'datagram'][] = [
      [client, daemon, v.initiator_to_responder.stream, 'stream'],
      [client, daemon, v.initiator_to_responder.datagram, 'datagram'],
      [daemon, client, v.responder_to_initiator.stream, 'stream'],
      [daemon, client, v.responder_to_initiator.datagram, 'datagram'],
    ];
    for (const [sender, receiver, section, sub] of sections) {
      const channel = CHANNEL[section.channel];
      expect(channel - 1).toBe(section.lane);
      section.plaintexts_hex.forEach((plaintext, index) => {
        const framed = sender.seal(channel, sub, fromHex(plaintext));
        expect(hex(framed)).toBe(section.framed_hex[index] ?? '');
        const opened = receiver.open(channel, sub, framed);
        expect(opened.ok && hex(opened.plaintext)).toBe(plaintext);
      });
    }
    const first = fromHex(v.initiator_to_responder.datagram.framed_hex[0] ?? '');
    expect(daemon.open(CHANNEL.displayDatagram, 'datagram', first)).toEqual({
      ok: false,
      reason: 'Replay',
    });
  });
});

interface SessionAuthVector {
  readonly webtransport_upgrade: Record<string, string>;
  readonly rebind: Record<string, string> & {
    readonly rebind_counter: number;
    readonly attempt: number;
    readonly next_expected_input_seq: number;
  };
}

describe('session-auth.json', async () => {
  const v = await vector<SessionAuthVector>('session-auth.json');

  test('webtransport_upgrade payload and proof', () => {
    const u = v.webtransport_upgrade;
    const payload = upgradePayload(
      at(u, 'nonce_hex'),
      at(u, 'signal_session_id'),
      at(u, 'browser_node_id'),
      at(u, 'daemon_id'),
      at(u, 'wt_temp_peer_id'),
    );
    expect(payload).toBe(at(u, 'payload_utf8'));
    expect(hex(upgradeProof(fromHex(at(u, 'upgrade_secret_hex')), payload))).toBe(
      at(u, 'proof_hex'),
    );
  });

  test('rebind transcripts, MACs, ciphertext and successor secrets', () => {
    const r = v.rebind;
    const ids = {
      sessionId: at(r, 'session_id'),
      browserNodeId: at(r, 'browser_node_id'),
      daemonId: at(r, 'daemon_id'),
    };
    const rs = fromHex(at(r, 'rebind_secret_hex'));
    const { ek } = kemKeygen(fromHex(at(r, 'ml_kem_keygen_seed_hex')));
    const pr = rebindRequestPreamble(
      ids,
      BigInt(r.rebind_counter),
      fromHex(at(r, 'lineage_digest_hex')),
      fromHex(at(r, 'client_nonce_hex')),
      ek,
      BigInt(r.attempt),
    );
    expect(hex(pr)).toBe(at(r, 'request_transcript_hex'));
    expect(hex(SHA512(pr))).toBe(at(r, 'prologue_digest_hex'));
    const rr = bindRebindMsg1(pr, fromHex(at(r, 'noise_msg1_hex')));
    expect(hex(rr)).toBe(at(r, 'bound_request_transcript_hex'));
    expect(hex(chainMac(rs, REBIND_REQUEST_MAC, rr))).toBe(at(r, 'request_mac_hex'));
    const { ct, ss } = kemEncapsulate(ek, fromHex(at(r, 'ml_kem_encaps_random_hex')));
    expect(hex(ct)).toBe(at(r, 'ciphertext_hex'));
    const sr = rebindResponseTranscript(
      attemptDigest(rr),
      fromHex(at(r, 'daemon_nonce_hex')),
      ct,
      r.next_expected_input_seq,
    );
    expect(hex(sr)).toBe(at(r, 'response_transcript_hex'));
    const answer = rebindAnswerTranscript(sr, fromHex(at(r, 'noise_msg2_hex')));
    expect(hex(chainMac(rs, REBIND_RESPONSE_MAC, answer))).toBe(at(r, 'response_mac_hex'));
    expect(hex(rebindCombiner(sr, rs, ss))).toBe(at(r, 'successor_secrets_hex'));
  });
});

interface CapabilityVector {
  readonly seedHex: string;
  readonly extraEntropyHex: string;
  readonly verifyKeyBase64Url: string;
  readonly token: string;
  readonly context: string;
  readonly payload: {
    readonly u: string;
    readonly g: string;
    readonly b: string;
    readonly d: string;
    readonly s: string;
    readonly k: string;
    readonly q: string;
    readonly iat: number;
    readonly e: number;
  };
  readonly verifyAtMs: number;
}

describe('session-authorization-mldsa87.json', async () => {
  const v = await vector<CapabilityVector>('session-authorization-mldsa87.json');
  const key = mlDsaKeygen(fromHex(v.seedHex));
  const expectation = {
    serverPublicKey: key.publicKey,
    now: v.verifyAtMs,
    daemonId: v.payload.d,
    sessionId: v.payload.s,
    userId: v.payload.u,
    delegationId: v.payload.g,
    browserNodeId: v.payload.b,
  };

  test('verify key and token reproduce from the seed and rnd', () => {
    expect(b64(key.publicKey)).toBe(v.verifyKeyBase64Url);
    expect(v.context).toBe(CTX.sessionAuthorization);
    expect(issueCapability(v.payload, key.secretKey, fromHex(v.extraEntropyHex))).toBe(v.token);
  });

  test('token parses to the payload and verifies at verifyAtMs', () => {
    expect(parseCapability(v.token).payload).toEqual(v.payload);
    expect(verifyCapability(v.token, expectation)).toEqual(v.payload);
  });

  test('token is refused when expired, early, for another peer, or tampered', () => {
    expect(() => verifyCapability(v.token, { ...expectation, now: v.payload.e })).toThrow();
    expect(() =>
      verifyCapability(v.token, { ...expectation, now: v.payload.iat - 30_001 }),
    ).toThrow();
    expect(() => verifyCapability(v.token, { ...expectation, browserNodeId: 'other' })).toThrow();
    const [segment = '', signature = ''] = v.token.split('.');
    const flipped = `${segment}.${signature.slice(0, 10)}${signature.charAt(10) === 'A' ? 'B' : 'A'}${signature.slice(11)}`;
    expect(() => verifyCapability(flipped, expectation)).toThrow();
    const spaced = b64(utf8(JSON.stringify(v.payload, null, 1)));
    expect(() => parseCapability(`${spaced}.${signature}`)).toThrow('capability non-canonical');
    expect(() => parseCapability(`${segment}.${signature}=`)).toThrow();
    expect(() => parseCapability(`${segment}.${signature}.x`)).toThrow();
  });
});

interface CompositeVector {
  readonly seedHex: string;
  readonly context: string;
  readonly transcript: string;
  readonly mldsaPublicKey: string;
  readonly p256PublicKey: string;
  readonly mldsaSignature: string;
  readonly p256Signature: string;
}

describe('daemon-identity-composite.json', async () => {
  const v = await vector<CompositeVector>('daemon-identity-composite.json');
  const identity = daemonIdentityFromSeed(fromHex(v.seedHex));
  const message = unb64(v.transcript, 1, 4096);

  test('both public keys reproduce from the seed', () => {
    expect(b64(identity.mldsa.publicKey)).toBe(v.mldsaPublicKey);
    expect(b64(identity.p256Public)).toBe(v.p256PublicKey);
  });

  test('both signatures verify under merkur-daemon-control', () => {
    expect(v.context).toBe(CTX.daemonControl);
    const signature = { mldsa: unb64(v.mldsaSignature, 4627), p256: unb64(v.p256Signature, 64) };
    expect(
      compositeVerify(identity.mldsa.publicKey, identity.p256Public, v.context, message, signature),
    ).toBe(true);
    expect(
      mlDsaVerify(identity.mldsa.publicKey, message, signature.mldsa, 'merkur-session-ready'),
    ).toBe(false);
    expect(p256Verify(identity.p256Public, 'merkur-session-ready', message, signature.p256)).toBe(
      false,
    );
    expect(p256Verify(identity.p256Public, v.context, ascii('other'), signature.p256)).toBe(false);
  });
});

interface ContentVector {
  readonly descriptor_hex: string;
  readonly epoch_hex: string;
  readonly i2r_split_hex: string;
  readonly r2i_split_hex: string;
  readonly plaintext_hex: string;
  readonly initiator_to_responder: Record<'header_hex' | 'chunk_hex', string>;
  readonly responder_to_initiator: Record<'header_hex' | 'chunk_hex', string>;
}

describe('content-transfer.json', async () => {
  const v = await vector<ContentVector>('content-transfer.json');
  const keys = {
    k1: fromHex(v.i2r_split_hex),
    k2: fromHex(v.r2i_split_hex),
    handshakeHash: fromHex(v.epoch_hex),
  };
  const descriptor = decodeDescriptor(fromHex(v.descriptor_hex));

  test('descriptor is request 17, one 37-byte chunk', () => {
    expect(descriptor.request).toBe(17n);
    expect(descriptor.objectBytes).toBe(37);
    expect(descriptor.count).toBe(1);
  });

  for (const [role, field, peer] of [
    ['initiator', 'initiator_to_responder', 'responder'],
    ['responder', 'responder_to_initiator', 'initiator'],
  ] as const) {
    test(`${field}: header and chunk reproduce and open`, () => {
      const sealed = new ContentSender(contentKeys(role, keys)).seal(descriptor, [
        fromHex(v.plaintext_hex),
      ]);
      expect(hex(sealed.header)).toBe(v[field].header_hex);
      expect(hex(sealed.chunks[0] ?? new Uint8Array(0))).toBe(v[field].chunk_hex);
      const receiver = new ContentReceiver(contentKeys(peer, keys));
      receiver.expect(descriptor);
      const admitted: AdmittedTransfer = receiver.admit(fromHex(v[field].header_hex));
      const opened = admitted.openChunk(fromHex(v[field].chunk_hex));
      expect(opened.ok && hex(opened.plaintext)).toBe(v.plaintext_hex);
      expect(admitted.openChunk(fromHex(v[field].chunk_hex))).toEqual({
        ok: false,
        reason: 'duplicate',
      });
      expect(() => receiver.admit(fromHex(v[field].header_hex))).toThrow();
    });
  }
});

interface FlowSegmentVector {
  readonly segment: number;
  readonly offset: number;
  readonly records_hex: readonly string[];
}

interface FlowDirectionVector {
  readonly flow: number;
  readonly segments: readonly FlowSegmentVector[];
}

interface FlowVector {
  readonly epoch_hex: string;
  readonly i2r_split_hex: string;
  readonly r2i_split_hex: string;
  readonly plaintexts_hex: readonly string[];
  readonly initiator_to_responder: FlowDirectionVector;
  readonly responder_to_initiator: FlowDirectionVector;
}

describe('flow-segment.json', async () => {
  const v = await vector<FlowVector>('flow-segment.json');
  const keys = {
    k1: fromHex(v.i2r_split_hex),
    k2: fromHex(v.r2i_split_hex),
    handshakeHash: fromHex(v.epoch_hex),
  };

  for (const [role, field, peer] of [
    ['initiator', 'initiator_to_responder', 'responder'],
    ['responder', 'responder_to_initiator', 'initiator'],
  ] as const) {
    test(`${field}: segments reproduce, admit once by their first record, open in order`, () => {
      const expected = v[field];
      const flow = BigInt(expected.flow);
      const sender = new FlowSender(flowKeys(role, keys));
      const receiver = new FlowReceiver(flowKeys(peer, keys));
      for (const segment of expected.segments) {
        const sealer = sender.segment(flow);
        expect(sealer.segment).toBe(BigInt(segment.segment));
        const records = [
          hex(sealer.start(BigInt(segment.offset))),
          ...v.plaintexts_hex.map((plaintext) => hex(sealer.seal(fromHex(plaintext)))),
        ];
        expect(records).toEqual([...segment.records_hex]);

        const [first, ...rest] = segment.records_hex.map(fromHex);
        if (first === undefined) throw new Error('a segment has a record 0');
        expect(() => receiver.admit(flow, sealer.segment, new Uint8Array(first.length))).toThrow();
        const admitted = receiver.admit(flow, sealer.segment, first);
        expect(admitted.offset).toBe(BigInt(segment.offset));
        for (const [index, record] of rest.entries()) {
          const opened = admitted.opener.open(record);
          expect(opened.ok && hex(opened.plaintext)).toBe(v.plaintexts_hex[index] ?? '');
        }
        expect(() => receiver.admit(flow, sealer.segment, first)).toThrow();
      }
    });
  }
});
