/**
 * Live interop with the Rust implementation compiled to WebAssembly (`packages/e2e-wasm/pkg`),
 * driven only through its published `e2e_wasm.d.ts`. Each side's bytes are produced by one
 * implementation and consumed by the other.
 */

import { beforeAll, describe, expect, test } from 'bun:test';
import { p256 } from '@noble/curves/nist.js';
import * as wasm from '../../e2e-wasm/pkg/e2e_wasm.js';
import { ascii, b64, hex, utf8 } from './bytes';
import { GenesisClient, isUpgradeAck } from './client';
import {
  attemptDigest,
  authorizationDigest,
  bindGenesisMsg1,
  bindRebindMsg1,
  delegationProof,
  derivePrologue,
  finalMac,
  genesisCombiner,
  genesisRequestPreamble,
  genesisResponseTranscript,
  lineageDigest,
  REBIND_REQUEST_MAC,
  rebindRequestPreamble,
  reconcileRequestTranscript,
  renewalCommitment,
  renewalDelegationProof,
  renewalIntent,
  renewalRequestTranscript,
  upgradePayload,
} from './constructions';
import {
  type AdmittedTransfer,
  ContentReceiver,
  ContentSender,
  contentKeys,
  type Descriptor,
  encodeDescriptor,
} from './content';
import type { Peer } from './daemon';
import { flip, makeWorld, put, putCertificateField, T0 } from './fixture';
import {
  CTX,
  compositeSign,
  identityCommitment,
  kemEncapsulate,
  mlDsaKeygen,
  mlDsaSign,
  mlDsaVerify,
  p256Verify,
  requestCommitment,
} from './identity';
import { NoiseHandshake } from './noise';
import { chainMac, HMAC, randomBytes, SHA512, x25519Public } from './primitives';
import { canonicalCertificateJson } from './records';
import { encodeMessage, parseClientMessage, parseDaemonMessage } from './signaling';
import { NoiseTransport, type SubLane } from './transport';

declare module '../../e2e-wasm/pkg/e2e_wasm.js' {
  interface SessionClientBootstrap {
    /**
     * The current signature: the ciphertext is read from the signed response transcript rather
     * than passed separately. The `pkg/` copied into this worktree predates the change and
     * declares only the old leading-`ciphertext` form; a fresh `build:wasm` provides this one.
     */
    complete(
      daemonIdentityPublicKey: Uint8Array,
      p256PublicKey: Uint8Array,
      signature: Uint8Array,
      p256Signature: Uint8Array,
      responseTranscript: Uint8Array,
      pending: E2ePendingHandshake,
      noiseMsg2: Uint8Array,
    ): SessionBootstrapOutput;
  }
}

let memory: WebAssembly.Memory;

beforeAll(async () => {
  const module = await Bun.file(
    new URL('../../e2e-wasm/pkg/e2e_wasm_bg.wasm', import.meta.url),
  ).arrayBuffer();
  memory = wasm.initSync({ module: new Uint8Array(module) }).memory;
});

const FAILED = -1;
const LANES = [0, 1, 2, 3, 4] as const;
const SUBS: readonly SubLane[] = ['stream', 'datagram'];

function view(pointer: number, length: number): Uint8Array {
  return new Uint8Array(memory.buffer, pointer, length);
}

/** `E2eTransport.seal` takes the lane index; returns the framed record or `undefined`. */
function rustSeal(
  transport: wasm.E2eTransport,
  lane: number,
  sub: SubLane,
  plaintext: Uint8Array,
): Uint8Array | undefined {
  if (plaintext.length > transport.capacity) transport.reserve(plaintext.length);
  view(transport.input_ptr, plaintext.length).set(plaintext);
  const length = transport.seal(lane, sub === 'datagram', plaintext.length);
  return length === FAILED ? undefined : view(transport.output_ptr, length).slice();
}

function rustOpen(
  transport: wasm.E2eTransport,
  lane: number,
  sub: SubLane,
  record: Uint8Array,
): Uint8Array | undefined {
  if (record.length > transport.capacity) transport.reserve(record.length);
  view(transport.input_ptr, record.length).set(record);
  const length = transport.open(lane, sub === 'datagram', record.length);
  return length === FAILED ? undefined : view(transport.output_ptr, length).slice();
}

function flipByte(bytes: Uint8Array, index: number): Uint8Array {
  const out = bytes.slice();
  out[index] = (out[index] ?? 0) ^ 0x01;
  return out;
}

/** Every lane and sub-lane, both directions, then replay, wrong direction and tamper. */
function exerciseTransports(ts: NoiseTransport, rust: wasm.E2eTransport): void {
  for (const lane of LANES) {
    const channel = lane + 1;
    for (const sub of SUBS) {
      for (let round = 0; round < 3; round += 1) {
        const payload = utf8(`ts->rust ${lane} ${sub} ${round}`);
        const record = ts.seal(channel, sub, payload);
        expect(rustOpen(rust, lane, sub, record)).toEqual(payload);
        const back = utf8(`rust->ts ${lane} ${sub} ${round}`);
        const sealed = rustSeal(rust, lane, sub, back);
        if (sealed === undefined) throw new Error('rust seal failed');
        expect(Array.from(sealed.subarray(0, 5))).toEqual([0, 0, 0, 0, round]);
        const opened = ts.open(channel, sub, sealed);
        expect(opened.ok && opened.plaintext).toEqual(back);
        // Replay: refused by both.
        expect(rustOpen(rust, lane, sub, record)).toBeUndefined();
        expect(ts.open(channel, sub, sealed)).toEqual({ ok: false, reason: 'Replay' });
      }
      // Wrong direction: a record each side sealed, fed back to itself, fails its tag.
      const own = ts.seal(channel, sub, Uint8Array.of(1));
      expect(ts.open(channel, sub, own)).toEqual({ ok: false, reason: 'Auth' });
      const rustOwn = rustSeal(rust, lane, sub, Uint8Array.of(2));
      if (rustOwn === undefined) throw new Error('rust seal failed');
      expect(rustOpen(rust, lane, sub, rustOwn)).toBeUndefined();
      // Moved to another lane or sub-lane: refused by the Rust side.
      const moved = ts.seal(channel, sub, Uint8Array.of(3));
      expect(rustOpen(rust, (lane + 1) % 5, sub, moved)).toBeUndefined();
      expect(rustOpen(rust, lane, sub === 'stream' ? 'datagram' : 'stream', moved)).toBeUndefined();
      // Tamper: one ciphertext bit, one counter bit.
      const tampered = ts.seal(channel, sub, utf8('tamper'));
      expect(rustOpen(rust, lane, sub, flipByte(tampered, 6))).toBeUndefined();
      expect(rustOpen(rust, lane, sub, flipByte(tampered, 4))).toBeUndefined();
      expect(rustOpen(rust, lane, sub, tampered)).toEqual(utf8('tamper'));
      const rustTampered = rustSeal(rust, lane, sub, utf8('tamper'));
      if (rustTampered === undefined) throw new Error('rust seal failed');
      expect(ts.open(channel, sub, flipByte(rustTampered, rustTampered.length - 1)).ok).toBe(false);
      expect(ts.open(channel, sub, rustTampered).ok).toBe(true);
    }
  }
  // No lane: the Rust side refuses to seal outside 0..4.
  expect(rustSeal(rust, 5, 'stream', Uint8Array.of(1))).toBeUndefined();
}

/** Content both ways; `first > 0` checks the record's chunk index is range-relative. */
function exerciseContent(tsKeys: ReturnType<typeof contentKeys>, rust: wasm.E2eTransport): void {
  const objectBytes = 16_384 * 3 + 777;
  const descriptor: Descriptor = {
    request: 41n,
    source: randomBytes(32),
    object: randomBytes(32),
    objectBytes,
    first: 2,
    count: 2,
  };
  const encoded = encodeDescriptor(descriptor);
  const chunks = [randomBytes(16_384), randomBytes(777)];

  // TS sender -> Rust receiver.
  const sealed = new ContentSender(tsKeys).seal(descriptor, chunks);
  rust.content_expect_range(encoded);
  rust.reserve(sealed.header.length);
  view(rust.input_ptr, sealed.header.length).set(sealed.header);
  const receiver = rust.content_receiver(sealed.header.length);
  expect(receiver.descriptor()).toEqual(encoded);
  sealed.chunks.forEach((record, index) => {
    view(receiver.input_ptr, record.length).set(record);
    const length = receiver.open_chunk(record.length);
    expect(length).toBe(chunks[index]?.length ?? -99);
    expect(hex(view(receiver.output_ptr, length))).toBe(hex(chunks[index] ?? new Uint8Array()));
  });
  const first = sealed.chunks[0] ?? new Uint8Array();
  view(receiver.input_ptr, first.length).set(first);
  expect(receiver.open_chunk(first.length)).toBe(-2);
  receiver.free();

  // Rust sender -> TS receiver.
  const sender = rust.content_sender(encoded);
  const header = sender.header();
  expect(header.length).toBe(108);
  const records = chunks.map((plaintext) => {
    view(sender.input_ptr, plaintext.length).set(plaintext);
    const length = sender.seal_next(plaintext.length);
    expect(length).toBe(plaintext.length + 20);
    return view(sender.output_ptr, length).slice();
  });
  sender.free();
  const tsReceiver = new ContentReceiver(tsKeys);
  tsReceiver.expect(descriptor);
  const admitted: AdmittedTransfer = tsReceiver.admit(header);
  records.forEach((record, index) => {
    expect(admitted.openChunk(flipByte(record, 10)).ok).toBe(false);
    const opened = admitted.openChunk(record);
    expect(opened.ok && opened.index).toBe(index);
    expect(opened.ok && opened.plaintext).toEqual(chunks[index] ?? new Uint8Array());
  });
  expect(admitted.complete).toBe(true);

  // A tampered TS header is refused by the Rust receiver; the intact one is then admitted.
  const other: Descriptor = { ...descriptor, request: 42n };
  const again = new ContentSender(tsKeys).seal(other, chunks, 77n);
  rust.content_expect_range(encodeDescriptor(other));
  const bad = flipByte(again.header, 20);
  view(rust.input_ptr, bad.length).set(bad);
  expect(() => rust.content_receiver(bad.length)).toThrow();
  view(rust.input_ptr, again.header.length).set(again.header);
  const late = rust.content_receiver(again.header.length);
  expect(late.descriptor()).toEqual(encodeDescriptor(other));
  late.free();
  // A header for a descriptor the Rust side never asked for is refused.
  const unasked = new ContentSender(tsKeys).seal({ ...descriptor, request: 43n }, chunks);
  view(rust.input_ptr, unasked.header.length).set(unasked.header);
  expect(() => rust.content_receiver(unasked.header.length)).toThrow();
}

describe('primitives against e2e-wasm', () => {
  test('ML-DSA-87: same seed gives the same key; same rnd gives the same hedged signature', () => {
    const seed = randomBytes(32);
    const rnd = randomBytes(32);
    const message = randomBytes(300);
    const rust = wasm.MlDsa87SigningKey.fromSeed(seed);
    const ts = mlDsaKeygen(seed);
    expect(rust.publicKey).toEqual(ts.publicKey);
    const rustSignature = rust.sign(ascii(CTX.sessionDelegation), message, rnd);
    const tsSignature = mlDsaSign(ts.secretKey, message, CTX.sessionDelegation, rnd);
    expect(hex(rustSignature)).toBe(hex(tsSignature));
    expect(mlDsaVerify(ts.publicKey, message, rustSignature, CTX.sessionDelegation)).toBe(true);
    expect(
      wasm.mlDsa87Verify(ts.publicKey, ascii(CTX.sessionDelegation), message, tsSignature),
    ).toBe(true);
    expect(wasm.mlDsa87Verify(ts.publicKey, ascii(CTX.sessionReady), message, tsSignature)).toBe(
      false,
    );
    expect(
      wasm.mlDsa87Verify(
        ts.publicKey,
        ascii(CTX.sessionDelegation),
        message,
        flipByte(tsSignature, 50),
      ),
    ).toBe(false);
    rust.free();
  });

  test('k, q and the prologue', () => {
    const world = makeWorld();
    expect(
      wasm.computeDaemonIdentityKeyHash(world.identity.mldsa.publicKey, world.identity.p256Public),
    ).toEqual(identityCommitment(world.identity.mldsa.publicKey, world.identity.p256Public));
    const nonce = randomBytes(32);
    const bootstrap = new wasm.SessionClientBootstrap(randomBytes(64));
    const ek = bootstrap.encapsulationKey;
    expect(wasm.computeSessionRequestCommitment(nonce, ek)).toEqual(requestCommitment(nonce, ek));
    const digest = randomBytes(64);
    expect(wasm.derive_prologue('s-é', 'd', digest)).toEqual(derivePrologue('s-é', 'd', digest));
    bootstrap.free();
  });
});

describe('raw Noise_XXpsk3 handshake (E2eHandshake, PSK known up front)', () => {
  test('TS initiator ↔ Rust responder', () => {
    const psk = randomBytes(32);
    const prologue = randomBytes(150);
    const rustStatic = randomBytes(32);
    const ts = new NoiseHandshake({
      role: 'initiator',
      staticPrivate: randomBytes(32),
      prologue,
      psk,
    });
    const rust = wasm.E2eHandshake.newResponder(rustStatic, psk, prologue);
    rust.read_message(ts.writeMessage());
    ts.readMessage(rust.write_message());
    rust.read_message(ts.writeMessage());
    expect(rust.is_complete()).toBe(true);
    expect(rust.remote_static()).toEqual(ts.staticPublic);
    const keys = ts.finish();
    expect(keys.remoteStatic).toEqual(x25519Public(rustStatic));
    exerciseTransports(new NoiseTransport('initiator', keys), rust.into_transport(64));
  });

  test('Rust initiator ↔ TS responder', () => {
    const psk = randomBytes(32);
    const prologue = randomBytes(150);
    const rust = new wasm.E2eHandshake(randomBytes(32), psk, prologue);
    const ts = new NoiseHandshake({
      role: 'responder',
      staticPrivate: randomBytes(32),
      prologue,
      psk,
    });
    ts.readMessage(rust.write_message());
    rust.read_message(ts.writeMessage());
    ts.readMessage(rust.write_message());
    expect(rust.remote_static()).toEqual(ts.staticPublic);
    const keys = ts.finish();
    exerciseTransports(new NoiseTransport('responder', keys), rust.into_transport(64));
  });

  test('record size bounds agree: empty and 8 MiB records cross; one byte more is refused', () => {
    const psk = randomBytes(32);
    const prologue = randomBytes(10);
    const ts = new NoiseHandshake({
      role: 'initiator',
      staticPrivate: randomBytes(32),
      prologue,
      psk,
    });
    const rust = wasm.E2eHandshake.newResponder(randomBytes(32), psk, prologue);
    rust.read_message(ts.writeMessage());
    ts.readMessage(rust.write_message());
    rust.read_message(ts.writeMessage());
    const local = new NoiseTransport('initiator', ts.finish());
    const remote = rust.into_transport(64);
    expect(rustOpen(remote, 0, 'stream', local.seal(1, 'stream', new Uint8Array(0)))).toEqual(
      new Uint8Array(0),
    );
    const empty = rustSeal(remote, 0, 'stream', new Uint8Array(0));
    expect(empty?.length).toBe(21);
    expect(local.open(1, 'stream', empty ?? new Uint8Array()).ok).toBe(true);
    const largest = new Uint8Array(8_388_587).fill(7);
    const big = local.seal(1, 'datagram', largest);
    expect(big.length).toBe(8_388_608);
    expect(rustOpen(remote, 0, 'datagram', big)?.length).toBe(8_388_587);
    const rustBig = rustSeal(remote, 0, 'datagram', largest);
    expect(rustBig?.length).toBe(8_388_608);
    expect(local.open(1, 'datagram', rustBig ?? new Uint8Array()).ok).toBe(true);
    expect(rustSeal(remote, 0, 'datagram', new Uint8Array(8_388_588))).toBeUndefined();
  });

  test('a wrong PSK or prologue on either side fails the handshake', () => {
    const prologue = randomBytes(40);
    const ts = new NoiseHandshake({
      role: 'initiator',
      staticPrivate: randomBytes(32),
      prologue,
      psk: randomBytes(32),
    });
    const rust = wasm.E2eHandshake.newResponder(randomBytes(32), randomBytes(32), prologue);
    rust.read_message(ts.writeMessage());
    ts.readMessage(rust.write_message());
    expect(() => rust.read_message(ts.writeMessage())).toThrow();

    const rust2 = new wasm.E2eHandshake(randomBytes(32), randomBytes(32), randomBytes(40));
    const ts2 = new NoiseHandshake({
      role: 'responder',
      staticPrivate: randomBytes(32),
      prologue: randomBytes(40),
      psk: randomBytes(32),
    });
    // Message 1's payload is already encrypted under the prologue-bound `h`.
    expect(() => ts2.readMessage(rust2.write_message())).toThrow('noise decrypt');
    const ts3 = new NoiseHandshake({
      role: 'initiator',
      staticPrivate: randomBytes(32),
      prologue: randomBytes(40),
      psk: randomBytes(32),
    });
    const rust3 = wasm.E2eHandshake.newResponder(randomBytes(32), randomBytes(32), randomBytes(40));
    expect(() => rust3.read_message(ts3.writeMessage())).toThrow();
  });
});

function peerOf(world: ReturnType<typeof makeWorld>): Peer {
  const peer = world.daemon.peers.get(world.ids.browserNodeId);
  if (peer === undefined) throw new Error('no peer');
  return peer;
}

/**
 * The genesis `noise_final` MAC under `RS_0`. e2e-wasm keeps `RS_0` inside its keeper and exposes
 * no genesis final MAC, so this is computed from the TS daemon's `RS_0`. That `RS_0`, `K_mac` and
 * the lineage agree with Rust's is proven separately: the keeper's `requestMac` and
 * `requestTranscript` (keyed by `RS_0`, binding the lineage) are compared byte for byte below.
 */
function genesisFinalMac(world: ReturnType<typeof makeWorld>, msg3: Uint8Array): Uint8Array {
  const lineage = peerOf(world).lineage;
  if (lineage === undefined) throw new Error('no lineage');
  return finalMac(lineage.rs, lineage.lineage, msg3);
}

/** Rust browser (SessionClientBootstrap + transcript builders) against the TS daemon. */
function rustGenesis() {
  const world = makeWorld();
  const { ids } = world;
  const bootstrap = new wasm.SessionClientBootstrap(randomBytes(64));
  const ek = bootstrap.encapsulationKey;
  const clientNonce = randomBytes(32);
  const token = world.issue(requestCommitment(clientNonce, ek));
  world.daemon.receiveOffer(ids.browserNodeId, {
    userId: ids.userId,
    delegationId: ids.delegationId,
    sessionId: ids.sessionId,
    clientNonce,
    ek,
  });
  const preamble = wasm.buildSessionRequestTranscript(
    ascii(token),
    ids.sessionId,
    ids.browserNodeId,
    ids.daemonId,
    clientNonce,
    ek,
  );
  expect(hex(preamble)).toBe(
    hex(
      genesisRequestPreamble(
        token,
        ids.sessionId,
        ids.browserNodeId,
        ids.daemonId,
        clientNonce,
        ek,
      ),
    ),
  );
  const prologue = wasm.derive_prologue(
    ids.sessionId,
    ids.daemonId,
    wasm.hashSessionRequestTranscript(preamble),
  );
  expect(prologue).toEqual(derivePrologue(ids.sessionId, ids.daemonId, SHA512(preamble)));
  const start = wasm.E2ePendingHandshake.start(randomBytes(32), prologue);
  const msg1 = start.msg1;
  expect(msg1.length).toBe(48);
  const pending = start.takeHandshake();
  const bound = wasm.bindSessionRequestMsg1(preamble, msg1);
  expect(hex(bound)).toBe(hex(bindGenesisMsg1(preamble, msg1)));
  const certificateJson = canonicalCertificateJson(world.certificate);
  const proof = wasm.buildSessionDelegationProofTranscript(bound, utf8(certificateJson));
  expect(hex(proof)).toBe(hex(delegationProof(bound, certificateJson)));
  const delegate = wasm.MlDsa87SigningKey.fromSeed(world.delegateSeed);
  const signature = delegate.sign(ascii(CTX.sessionDelegation), proof, randomBytes(32));
  const authorization = wasm.computeSessionDelegationAuthorizationDigest(proof, signature);
  expect(authorization).toEqual(authorizationDigest(proof, signature));
  const flight = encodeMessage({
    type: 'session_auth',
    session_token: token,
    session_id: ids.sessionId,
    client_nonce: clientNonce,
    encapsulation_key: ek,
    delegation_certificate: world.certificate,
    delegation_signature: signature,
    noise_msg1: msg1,
  });
  return { world, bootstrap, pending, bound, authorization, flight, delegate, token };
}

function completeRustGenesis(g: ReturnType<typeof rustGenesis>) {
  const { world, ids } = { world: g.world, ids: g.world.ids };
  const readyText = world.daemon.handle(ids.browserNodeId, g.flight) ?? '';
  const ready = parseDaemonMessage(readyText);
  if (ready.type !== 'session_ready')
    throw new Error(`daemon refused: ${world.daemon.lastRefusal}`);
  const response = wasm.buildSessionResponseTranscript(
    g.bound,
    g.authorization,
    ready.daemon_nonce,
    ready.ciphertext,
    ready.next_expected_input_seq,
    ready.noise_msg2,
  );
  expect(hex(response)).toBe(
    hex(
      genesisResponseTranscript(
        g.bound,
        g.authorization,
        ready.daemon_nonce,
        ready.ciphertext,
        ready.next_expected_input_seq,
        ready.noise_msg2,
      ),
    ),
  );
  const output = g.bootstrap.complete(
    world.identity.mldsa.publicKey,
    world.identity.p256Public,
    ready.daemon_signature,
    ready.p256_signature,
    response,
    g.pending,
    ready.noise_msg2,
  );
  return { ready, response, output };
}

describe('genesis: Rust client (e2e-wasm) ↔ TS daemon', () => {
  test('flight 1 transcripts agree byte for byte and the TS daemon accepts it', () => {
    const g = rustGenesis();
    const { output, response } = completeRustGenesis(g);
    const peer = peerOf(g.world);
    const secrets = output.transportSecrets;
    expect(secrets.length).toBe(64);
    // Rust's direct_upgrade_secret (after the checkpoint binding) equals the TS daemon's.
    expect(hex(secrets.subarray(32))).toBe(
      hex(peer.lineage?.directUpgradeSecret ?? new Uint8Array()),
    );
    expect(hex(peer.lineage?.lineage ?? new Uint8Array())).toBe(hex(lineageDigest(response)));
  });

  test('noise_final from the Rust keeper commits; transports, content and upgrade interoperate', () => {
    const g = rustGenesis();
    const { output } = completeRustGenesis(g);
    const { world } = g;
    const keeper = output.takeRebindKeeper();
    const msg3 = output.msg3;
    // The API has no genesis `noise_final` MAC: `finalMac` covers only a tentative rebind.
    expect(() => keeper.finalMac(msg3)).toThrow('no uncertain rebind');
    const mac = genesisFinalMac(world, msg3);
    const noiseFinal = encodeMessage({ type: 'noise_final', data: msg3, mac });
    // One field changed: refused, responder intact.
    world.daemon.handle(
      world.ids.browserNodeId,
      encodeMessage({ type: 'noise_final', data: msg3, mac: flipByte(mac, 0) }),
    );
    expect(peerOf(world).transport).toBeUndefined();
    world.daemon.handle(
      world.ids.browserNodeId,
      encodeMessage({ type: 'noise_final', data: flipByte(msg3, 60), mac }),
    );
    expect(peerOf(world).transport).toBeUndefined();
    world.daemon.handle(world.ids.browserNodeId, noiseFinal);
    const peer = peerOf(world);
    const transport = peer.transport;
    const keys = peer.keys;
    if (transport === undefined || keys === undefined) throw new Error('daemon did not install');
    const handshake = output.takeHandshake();
    expect(handshake.is_complete()).toBe(true);
    const rust = handshake.into_transport(64);
    exerciseTransports(transport, rust);
    // Content keyed by the TS daemon's handshake hash and split keys opens in Rust and back:
    // the only way to check §5.4's handshake hash, which e2e-wasm does not export.
    exerciseContent(contentKeys('responder', keys), rust);

    // Upgrade: the proof computed with Rust's secret is acked by the TS daemon.
    const challengeText = world.daemon.challenge(
      'attach',
      encodeMessage({
        type: 'webtransport_upgrade_init',
        browser_node_id: world.ids.browserNodeId,
      }),
    );
    const challenge = parseDaemonMessage(challengeText ?? '');
    if (challenge.type !== 'webtransport_upgrade_challenge') throw new Error('no challenge');
    const payload = upgradePayload(
      challenge.nonce_hex,
      world.ids.sessionId,
      world.ids.browserNodeId,
      world.ids.daemonId,
      challenge.temp_peer_id,
    );
    const proof = wasm.hmacSha512(output.transportSecrets.subarray(32), ascii(payload));
    expect(proof).toEqual(HMAC(output.transportSecrets.subarray(32), ascii(payload)));
    const ack = world.daemon.upgrade(
      'attach',
      encodeMessage({ type: 'webtransport_upgrade_proof', proof_hex: hex(proof) }),
    );
    expect(ack !== undefined && isUpgradeAck(ack)).toBe(true);
    keeper.free();
  });

  test('Rust refuses a session_ready whose transcript has any one field changed', () => {
    for (const field of ['seq', 'nonce', 'ct', 'msg2', 'sig', 'p256'] as const) {
      const g = rustGenesis();
      const readyText = g.world.daemon.handle(g.world.ids.browserNodeId, g.flight) ?? '';
      const ready = parseDaemonMessage(readyText);
      if (ready.type !== 'session_ready') throw new Error('refused');
      const seq =
        field === 'seq' ? ready.next_expected_input_seq + 1 : ready.next_expected_input_seq;
      const nonce = field === 'nonce' ? flipByte(ready.daemon_nonce, 0) : ready.daemon_nonce;
      const msg2 = field === 'msg2' ? flipByte(ready.noise_msg2, 0) : ready.noise_msg2;
      const ct = field === 'ct' ? flipByte(ready.ciphertext, 100) : ready.ciphertext;
      const response = wasm.buildSessionResponseTranscript(
        g.bound,
        g.authorization,
        nonce,
        ct,
        seq,
        msg2,
      );
      expect(() =>
        g.bootstrap.complete(
          g.world.identity.mldsa.publicKey,
          g.world.identity.p256Public,
          field === 'sig' ? flipByte(ready.daemon_signature, 9) : ready.daemon_signature,
          field === 'p256' ? flipByte(ready.p256_signature, 40) : ready.p256_signature,
          response,
          g.pending,
          msg2,
        ),
      ).toThrow();
    }
  });

  test('the TS daemon refuses a Rust-built session_auth with any one field changed', () => {
    const changes: [string, (g: ReturnType<typeof rustGenesis>) => string][] = [
      ['noise_msg1', (g) => flip(g.flight, 'noise_msg1', 40)],
      ['delegation_signature', (g) => flip(g.flight, 'delegation_signature', 3)],
      ['session_id', (g) => put(g.flight, 'session_id', 'session-2')],
      [
        'certificate_issued',
        (g) =>
          putCertificateField(
            putCertificateField(g.flight, 'issuedAt', g.world.certificate.issuedAt + 1),
            'expiresAt',
            g.world.certificate.expiresAt + 1,
          ),
      ],
    ];
    for (const [name, change] of changes) {
      const g = rustGenesis();
      const reply = g.world.daemon.handle(g.world.ids.browserNodeId, change(g));
      expect({ name, type: JSON.parse(reply ?? '{}').type }).toEqual({ name, type: 'auth_failed' });
    }
  });
});

describe('MUST rules the Rust side enforces on TS-built input', () => {
  /** A hand-built daemon answer to a Rust flight, so one rule at a time can be broken. */
  function handBuiltReady(payload: Uint8Array, highS: boolean) {
    const g = rustGenesis();
    const flight = parseClientMessage(g.flight);
    if (flight.type !== 'session_auth') throw new Error('not session_auth');
    const msg1 = flight.noise_msg1;
    const ek = flight.encapsulation_key;
    const preamble = g.bound.subarray(0, g.bound.length - 16 - msg1.length);
    const { ids } = g.world;
    const responder = new NoiseHandshake({
      role: 'responder',
      staticPrivate: randomBytes(32),
      prologue: derivePrologue(ids.sessionId, ids.daemonId, SHA512(preamble)),
    });
    responder.readMessage(msg1);
    const msg2 = responder.writeMessage(payload);
    const { ct } = kemEncapsulate(ek, randomBytes(32));
    const nonce = randomBytes(32);
    const response = genesisResponseTranscript(g.bound, g.authorization, nonce, ct, 3, msg2);
    const signature = compositeSign(g.world.identity, CTX.sessionReady, response, randomBytes(32));
    let p256Signature = signature.p256;
    if (highS) {
      const n = p256.Point.CURVE().n;
      let s = 0n;
      for (const byte of signature.p256.subarray(32)) s = (s << 8n) | BigInt(byte);
      let flipped = n - s;
      const out = signature.p256.slice();
      for (let index = 63; index >= 32; index -= 1) {
        out[index] = Number(flipped & 0xffn);
        flipped >>= 8n;
      }
      p256Signature = out;
      expect(p256Verify(g.world.identity.p256Public, CTX.sessionReady, response, out)).toBe(false);
    }
    return () =>
      g.bootstrap.complete(
        g.world.identity.mldsa.publicKey,
        g.world.identity.p256Public,
        signature.mldsa,
        p256Signature,
        response,
        g.pending,
        msg2,
      );
  }

  test('control: a correctly hand-built answer completes', () => {
    expect(handBuiltReady(new Uint8Array(0), false)().msg3.length).toBe(64);
  });

  test('a non-empty message 2 payload is refused (§5.2)', () => {
    expect(handBuiltReady(utf8('x'), false)).toThrow();
  });

  test('a high-S P-256 signature is refused (§2.3)', () => {
    expect(handBuiltReady(new Uint8Array(0), true)).toThrow();
  });

  test('a non-empty message 1 payload is refused by the Rust responder (§5.2)', () => {
    const prologue = randomBytes(64);
    const ts = new NoiseHandshake({ role: 'initiator', staticPrivate: randomBytes(32), prologue });
    expect(() =>
      wasm.E2eResponderStart.start(randomBytes(32), prologue, ts.writeMessage(utf8('x'))),
    ).toThrow();
    const empty = new NoiseHandshake({
      role: 'initiator',
      staticPrivate: randomBytes(32),
      prologue,
    });
    expect(
      wasm.E2eResponderStart.start(randomBytes(32), prologue, empty.writeMessage()).msg2.length,
    ).toBe(96);
  });
});

describe('content transfer: TS ↔ Rust over a live handshake', () => {
  test('both directions, range-relative chunk index, duplicate and tamper', () => {
    const psk = randomBytes(32);
    const prologue = randomBytes(20);
    for (const tsRole of ['initiator', 'responder'] as const) {
      const ts = new NoiseHandshake({
        role: tsRole,
        staticPrivate: randomBytes(32),
        prologue,
        psk,
      });
      const rust =
        tsRole === 'initiator'
          ? wasm.E2eHandshake.newResponder(randomBytes(32), psk, prologue)
          : new wasm.E2eHandshake(randomBytes(32), psk, prologue);
      if (tsRole === 'initiator') {
        rust.read_message(ts.writeMessage());
        ts.readMessage(rust.write_message());
        rust.read_message(ts.writeMessage());
      } else {
        ts.readMessage(rust.write_message());
        rust.read_message(ts.writeMessage());
        ts.readMessage(rust.write_message());
      }
      exerciseContent(contentKeys(tsRole, ts.finish()), rust.into_transport(64));
    }
  });
});

describe('rebind: Rust RebindKeeper ↔ TS daemon', () => {
  function established() {
    const g = rustGenesis();
    const { output } = completeRustGenesis(g);
    const keeper = output.takeRebindKeeper();
    g.world.daemon.handle(
      g.world.ids.browserNodeId,
      encodeMessage({
        type: 'noise_final',
        data: output.msg3,
        mac: genesisFinalMac(g.world, output.msg3),
      }),
    );
    expect(peerOf(g.world).transport).toBeInstanceOf(NoiseTransport);
    return { ...g, keeper };
  }

  function rustRebindFlight(
    e: ReturnType<typeof established>,
    attempt: bigint,
    nonce: Uint8Array = randomBytes(32),
  ) {
    const { world, keeper } = e;
    const { ids } = world;
    const bootstrap = new wasm.RebindClientBootstrap(randomBytes(64));
    const ek = bootstrap.encapsulationKey;
    const preamble = keeper.requestTranscript(
      ids.sessionId,
      ids.browserNodeId,
      ids.daemonId,
      attempt,
      nonce,
      ek,
    );
    const lineage = peerOf(world).lineage;
    if (lineage === undefined) throw new Error('no lineage');
    expect(hex(preamble)).toBe(
      hex(rebindRequestPreamble(ids, keeper.counter, lineage.lineage, nonce, ek, attempt)),
    );
    const prologue = wasm.derive_prologue(
      ids.sessionId,
      ids.daemonId,
      wasm.hashRebindRequestTranscript(preamble),
    );
    expect(prologue).toEqual(derivePrologue(ids.sessionId, ids.daemonId, SHA512(preamble)));
    const start = wasm.E2ePendingHandshake.start(randomBytes(32), prologue);
    const msg1 = start.msg1;
    const pending = start.takeHandshake();
    const bound = keeper.bindRequestMsg1(preamble, msg1);
    expect(hex(bound)).toBe(hex(bindRebindMsg1(preamble, msg1)));
    const mac = keeper.requestMac(bound);
    expect(hex(mac)).toBe(hex(chainMac(lineage.rs, REBIND_REQUEST_MAC, bound)));
    const flight = encodeMessage({
      type: 'session_rebind',
      session_id: ids.sessionId,
      browser_node_id: ids.browserNodeId,
      rebind_counter: Number(keeper.counter),
      attempt: Number(attempt),
      client_nonce: nonce,
      encapsulation_key: ek,
      mac,
      noise_msg1: msg1,
    });
    return { bootstrap, bound, pending, flight, nonce };
  }

  function reconcileFlight(e: ReturnType<typeof established>, counter: bigint) {
    const { world, keeper } = e;
    const { ids } = world;
    const nonce = randomBytes(32);
    const transcript = keeper.reconciliationTranscript(
      ids.sessionId,
      ids.browserNodeId,
      ids.daemonId,
      nonce,
    );
    const lineage = peerOf(world).lineage;
    if (lineage === undefined) throw new Error('no lineage');
    expect(hex(transcript)).toBe(
      hex(
        reconcileRequestTranscript(
          ids,
          lineage.lineage,
          counter,
          keeper.pendingAttemptDigest,
          nonce,
        ),
      ),
    );
    const flight = encodeMessage({
      type: 'session_rebind_reconcile',
      session_id: ids.sessionId,
      browser_node_id: ids.browserNodeId,
      rebind_counter: Number(counter),
      client_nonce: nonce,
      attempt_digest: keeper.pendingAttemptDigest,
      mac: keeper.reconciliationMac(transcript, false),
      successor_mac: keeper.reconciliationMac(transcript, true),
    });
    return { transcript, flight };
  }

  test('a full rebind commits on the TS daemon and the Rust keeper reconciles to generation 1', () => {
    const e = established();
    const { world, keeper } = e;
    const r = rustRebindFlight(e, 1n);
    // One field changed: silent.
    for (const tampered of [
      put(r.flight, 'attempt', 2),
      put(r.flight, 'rebind_counter', 1),
      put(r.flight, 'mac', b64(randomBytes(64))),
    ]) {
      expect(world.daemon.handle(world.ids.browserNodeId, tampered)).toBeUndefined();
    }
    const reboundText = world.daemon.handle(world.ids.browserNodeId, r.flight) ?? '';
    // D3: a retransmission gets the identical answer.
    expect(world.daemon.handle(world.ids.browserNodeId, r.flight)).toBe(reboundText);
    const rebound = parseDaemonMessage(reboundText);
    if (rebound.type !== 'session_rebound') throw new Error(reboundText);
    const args = [
      r.bound,
      rebound.daemon_nonce,
      rebound.ciphertext,
      rebound.next_expected_input_seq,
      rebound.noise_msg2,
    ] as const;
    expect(keeper.verifyResponse(...args, rebound.mac)).toBe(true);
    expect(keeper.verifyResponse(...args, flipByte(rebound.mac, 3))).toBe(false);
    expect(
      keeper.verifyResponse(
        r.bound,
        rebound.daemon_nonce,
        rebound.ciphertext,
        rebound.next_expected_input_seq + 1,
        rebound.noise_msg2,
        rebound.mac,
      ),
    ).toBe(false);
    expect(
      keeper.verifyResponse(
        r.bound,
        rebound.daemon_nonce,
        rebound.ciphertext,
        rebound.next_expected_input_seq,
        flipByte(rebound.noise_msg2, 2),
        rebound.mac,
      ),
    ).toBe(false);
    const out = keeper.completeRebind(r.bootstrap, ...args, rebound.mac, r.pending);
    expect(keeper.hasPending).toBe(true);
    expect(hex(keeper.pendingAttemptDigest)).toBe(hex(attemptDigest(r.bound)));
    const inFlight = peerOf(world).inFlight;
    if (inFlight === undefined) throw new Error('no attempt');
    expect(hex(out.transportSecrets.subarray(32))).toBe(
      hex(inFlight.successor.directUpgradeSecret),
    );
    expect(hex(out.transportSecrets.subarray(0, 32))).toBe(hex(inFlight.successor.noisePsk));
    const msg3 = out.msg3;
    const mac = keeper.finalMac(msg3);
    world.daemon.handle(
      world.ids.browserNodeId,
      encodeMessage({ type: 'rebind_final', data: msg3, mac: flipByte(mac, 1) }),
    );
    expect(peerOf(world).lineage?.counter).toBe(0n);
    world.daemon.handle(
      world.ids.browserNodeId,
      encodeMessage({ type: 'rebind_final', data: msg3, mac }),
    );
    const peer = peerOf(world);
    expect(peer.lineage?.counter).toBe(1n);
    const reconcile = reconcileFlight(e, 0n);
    const answerText = world.daemon.handle(world.ids.browserNodeId, reconcile.flight) ?? '';
    const answer = parseDaemonMessage(answerText);
    if (answer.type !== 'session_rebind_reconciled') throw new Error(answerText);
    expect(answer.rebind_counter).toBe(1);
    expect(keeper.reconcile(reconcile.transcript, 1n, flipByte(answer.mac, 0))).toBe(false);
    expect(keeper.reconcile(reconcile.transcript, 0n, answer.mac)).toBe(false);
    expect(keeper.reconcile(reconcile.transcript, 1n, answer.mac)).toBe(true);
    // C4: a verified successor-generation answer promotes the keeper by itself.
    expect({ counter: keeper.counter, pending: keeper.hasPending }).toEqual({
      counter: 1n,
      pending: false,
    });
    const transport = peer.transport;
    if (transport === undefined) throw new Error('no successor transport');
    const handshake = out.takeHandshake();
    const successorRust = handshake.into_transport(64);
    exerciseTransports(transport, successorRust);
    const successorKeys = peer.keys;
    if (successorKeys === undefined) throw new Error('no successor keys');
    exerciseContent(contentKeys('responder', successorKeys), successorRust);
    // Generation 2 chains from generation 1.
    const r2 = rustRebindFlight(e, 1n);
    const rebound2 = parseDaemonMessage(
      world.daemon.handle(world.ids.browserNodeId, r2.flight) ?? '',
    );
    if (rebound2.type !== 'session_rebound') throw new Error('second rebind refused');
    const out2 = keeper.completeRebind(
      r2.bootstrap,
      r2.bound,
      rebound2.daemon_nonce,
      rebound2.ciphertext,
      rebound2.next_expected_input_seq,
      rebound2.noise_msg2,
      rebound2.mac,
      r2.pending,
    );
    world.daemon.handle(
      world.ids.browserNodeId,
      encodeMessage({ type: 'rebind_final', data: out2.msg3, mac: keeper.finalMac(out2.msg3) }),
    );
    expect(peerOf(world).lineage?.counter).toBe(2n);
  });

  test('reconcile under the predecessor cancels; the Rust keeper drops its tentative successor', () => {
    const e = established();
    const { world, keeper } = e;
    const r = rustRebindFlight(e, 1n);
    const rebound = parseDaemonMessage(
      world.daemon.handle(world.ids.browserNodeId, r.flight) ?? '',
    );
    if (rebound.type !== 'session_rebound') throw new Error('refused');
    keeper.completeRebind(
      r.bootstrap,
      r.bound,
      rebound.daemon_nonce,
      rebound.ciphertext,
      rebound.next_expected_input_seq,
      rebound.noise_msg2,
      rebound.mac,
      r.pending,
    );
    const reconcile = reconcileFlight(e, 0n);
    const answer = parseDaemonMessage(
      world.daemon.handle(world.ids.browserNodeId, reconcile.flight) ?? '',
    );
    if (answer.type !== 'session_rebind_reconciled') throw new Error('no answer');
    expect(answer.rebind_counter).toBe(0);
    expect(peerOf(world).inFlight).toBeUndefined();
    expect(keeper.reconcile(reconcile.transcript, 0n, answer.mac)).toBe(true);
    expect(keeper.hasPending).toBe(false);
    expect(keeper.counter).toBe(0n);
  });

  test('an authenticated refusal verifies in Rust; an altered reason does not', () => {
    const e = established();
    const { world, keeper } = e;
    world.clock.now = T0 + 120_000;
    const r = rustRebindFlight(e, 1n);
    const refused = parseDaemonMessage(
      world.daemon.handle(world.ids.browserNodeId, r.flight) ?? '',
    );
    if (refused.type !== 'session_rebind_refused') throw new Error('not refused');
    expect(refused.reason).toBe('lineage_expired');
    expect(keeper.verifyRefusal(r.bound, refused.reason, refused.mac)).toBe(true);
    expect(keeper.verifyRefusal(r.bound, 'generation_budget_exhausted', refused.mac)).toBe(false);
    expect(keeper.verifyRefusal(r.bound, refused.reason, flipByte(refused.mac, 63))).toBe(false);
  });

  test('a proven rebind before the genesis noise_final is refused not_rebinding (D8)', () => {
    const g = rustGenesis();
    const { output } = completeRustGenesis(g);
    const e = { ...g, keeper: output.takeRebindKeeper() };
    expect(peerOf(g.world).transport).toBeUndefined();
    const r = rustRebindFlight(e, 1n);
    const refused = parseDaemonMessage(
      g.world.daemon.handle(g.world.ids.browserNodeId, r.flight) ?? '',
    );
    if (refused.type !== 'session_rebind_refused') throw new Error('not refused');
    expect(refused.reason).toBe('not_rebinding');
    expect(e.keeper.verifyRefusal(r.bound, refused.reason, refused.mac)).toBe(true);
    expect(peerOf(g.world).inFlight).toBeUndefined();
  });

  test('renewal: Rust-built transcripts equal TS ones; the TS daemon accepts; Rust verifies the answer', () => {
    const e = established();
    const { world, keeper } = e;
    const { ids } = world;
    const lineage = peerOf(world).lineage;
    if (lineage === undefined) throw new Error('no lineage');
    world.clock.now = T0 + 10_000;
    const nonce = randomBytes(32);
    const intent = keeper.renewalIntent(ids.sessionId, ids.browserNodeId, ids.daemonId, nonce);
    expect(hex(intent)).toBe(hex(renewalIntent(ids, lineage.lineage, nonce)));
    const q = keeper.renewalCommitment(intent);
    expect(hex(q)).toBe(hex(renewalCommitment(intent)));
    const token = world.issue(q);
    const certificateJson = canonicalCertificateJson(world.certificate);
    const proof = keeper.renewalDelegationProof(intent, token, utf8(certificateJson));
    expect(hex(proof)).toBe(hex(renewalDelegationProof(intent, token, certificateJson)));
    const signature = e.delegate.sign(ascii(CTX.sessionDelegation), proof, randomBytes(32));
    const request = keeper.renewalRequest(proof, signature);
    expect(hex(request)).toBe(hex(renewalRequestTranscript(proof, signature, 0n)));
    const flight = encodeMessage({
      type: 'session_renew',
      session_id: ids.sessionId,
      browser_node_id: ids.browserNodeId,
      rebind_counter: 0,
      client_nonce: nonce,
      session_token: token,
      delegation_certificate: world.certificate,
      delegation_signature: signature,
      mac: keeper.renewalMac(request),
    });
    const tampered = put(flight, 'client_nonce', b64(randomBytes(32)));
    expect(world.daemon.handle(ids.browserNodeId, tampered)).toBeUndefined();
    const answer = parseDaemonMessage(world.daemon.handle(ids.browserNodeId, flight) ?? '');
    if (answer.type !== 'session_renewed') throw new Error('no renewal answer');
    expect(answer.accepted).toBe(true);
    expect(answer.expires_at_ms).toBe(T0 + 70_000);
    const verify = (accepted: boolean, expiry: number, base: number, mac: Uint8Array) =>
      keeper.verifyRenewal(request, BigInt(expiry), BigInt(base), accepted, mac);
    expect(verify(true, answer.expires_at_ms, answer.generation_base, answer.mac)).toBe(true);
    expect(verify(false, answer.expires_at_ms, answer.generation_base, answer.mac)).toBe(false);
    expect(verify(true, answer.expires_at_ms + 1, answer.generation_base, answer.mac)).toBe(false);
  });
});

describe('genesis: TS client ↔ Rust Noise responder (late PSK after the checkpoint)', () => {
  test('the Rust responder reads the TS message 3 under the TS-derived PSK; transports agree', () => {
    const world = makeWorld();
    const client = new GenesisClient(world.genesisRequest());
    const flight = parseClientMessage(client.flight);
    if (flight.type !== 'session_auth') throw new Error('not session_auth');
    const msg1 = flight.noise_msg1;
    const ek = flight.encapsulation_key;
    const { ids } = world;
    const prologue = derivePrologue(ids.sessionId, ids.daemonId, SHA512(client.preamble));
    const rustStart = wasm.E2eResponderStart.start(randomBytes(32), prologue, msg1);
    const msg2 = rustStart.msg2;
    expect(msg2.length).toBe(96);
    const { ct, ss } = kemEncapsulate(ek, randomBytes(32));
    const daemonNonce = randomBytes(32);
    const proof = delegationProof(client.boundRequest, canonicalCertificateJson(world.certificate));
    const authorization = authorizationDigest(proof, flight.delegation_signature);
    const response = genesisResponseTranscript(
      client.boundRequest,
      authorization,
      daemonNonce,
      ct,
      5,
      msg2,
    );
    const signature = compositeSign(world.identity, CTX.sessionReady, response, randomBytes(32));
    const combined = genesisCombiner(response, signature.mldsa, ss);
    const ready = encodeMessage({
      type: 'session_ready',
      daemon_nonce: daemonNonce,
      ciphertext: ct,
      next_expected_input_seq: 5,
      daemon_signature: signature.mldsa,
      p256_signature: signature.p256,
      noise_msg2: msg2,
    });
    const result = client.onSessionReady(ready);
    if (result.outcome !== 'ok') throw new Error(result.why);
    const rust = rustStart.installPsk(combined.subarray(0, 32));
    const final = parseClientFinal(result.noiseFinal);
    rust.read_message(final);
    expect(rust.is_complete()).toBe(true);
    const rustTransport = rust.into_transport(64);
    exerciseTransports(result.session.transport, rustTransport);
    exerciseContent(contentKeys('initiator', result.session.keys), rustTransport);
  });
});

function parseClientFinal(text: string): Uint8Array {
  const message = parseClientMessage(text);
  if (message.type !== 'noise_final') throw new Error('not noise_final');
  return message.data;
}
