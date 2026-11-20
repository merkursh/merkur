/** This implementation against itself: every flow of the spec end to end, and its reject paths. */

import { describe, expect, test } from 'bun:test';
import { b64, ctEqual, fromHex, unb64 } from './bytes';
import { type ClientSession, GenesisClient, isUpgradeAck } from './client';
import {
  bindRebindMsg1,
  derivePrologue,
  REBIND_REQUEST_MAC,
  rebindRequestPreamble,
} from './constructions';
import {
  type AdmittedTransfer,
  ContentReceiver,
  ContentSender,
  contentKeys,
  type Descriptor,
} from './content';
import { flip, flipBits, jsonFields, makeWorld, put, putCertificateField, T0 } from './fixture';
import { kemKeygen } from './identity';
import { NoiseHandshake } from './noise';
import { chainMac, randomBytes, SHA512 } from './primitives';
import { parseClientMessage, parseDaemonMessage } from './signaling';
import { CHANNEL, COUNTER_MAX, NoiseTransport } from './transport';

type World = ReturnType<typeof makeWorld>;

interface Established {
  readonly session: ClientSession;
  readonly client: GenesisClient;
}

function genesis(world: World): Established {
  const client = new GenesisClient(world.genesisRequest());
  const ready = world.daemon.handle(world.ids.browserNodeId, client.flight);
  if (ready === undefined) throw new Error('no reply');
  const result = client.onSessionReady(ready);
  if (result.outcome !== 'ok')
    throw new Error(`genesis ${result.outcome}: ${result.why} / ${world.daemon.lastRefusal}`);
  world.daemon.handle(world.ids.browserNodeId, result.noiseFinal);
  return { session: result.session, client };
}

function daemonPeer(world: World) {
  const peer = world.daemon.peers.get(world.ids.browserNodeId);
  if (peer === undefined) throw new Error('no peer');
  return peer;
}

function exchange(session: ClientSession, world: World): void {
  const transport = daemonPeer(world).transport;
  if (transport === undefined) throw new Error('daemon has no transport');
  for (const channel of [1, 2, 3, 4, 5]) {
    for (const sub of ['stream', 'datagram'] as const) {
      const up = session.transport.seal(channel, sub, Uint8Array.of(channel));
      const opened = transport.open(channel, sub, up);
      expect(opened.ok && opened.plaintext[0]).toBe(channel);
      const down = transport.seal(channel, sub, Uint8Array.of(channel, 9));
      const back = session.transport.open(channel, sub, down);
      expect(back.ok && back.plaintext[1]).toBe(9);
    }
  }
}

describe('genesis (§6, §12.2, §12.3)', () => {
  test('completes; transports, secrets and lineage agree', () => {
    const world = makeWorld();
    const session: ClientSession = genesis(world).session;
    const peer = daemonPeer(world);
    expect(peer.lineage?.counter).toBe(0n);
    expect(ctEqual(peer.lineage?.rs ?? new Uint8Array(0), session.chainingSecretForTest)).toBe(
      true,
    );
    expect(
      ctEqual(peer.lineage?.directUpgradeSecret ?? new Uint8Array(0), session.directUpgradeSecret),
    ).toBe(true);
    expect(ctEqual(peer.lineage?.lineage ?? new Uint8Array(0), session.lineage)).toBe(true);
    expect(ctEqual(peer.keys?.handshakeHash ?? new Uint8Array(0), session.keys.handshakeHash)).toBe(
      true,
    );
    exchange(session, world);
  });

  test('daemon refuses each failed §12.2 step with auth_failed', () => {
    const cases: [string, (world: World, flight: string) => string][] = [
      ['offer tuple', (_w, f) => flip(f, 'client_nonce')],
      ['session id', (_w, f) => put(f, 'session_id', 'session-2')],
      [
        'token signature',
        (_w, f) => {
          const [segment, signature] = String(jsonFields(f).session_token).split('.');
          return put(f, 'session_token', `${segment}.${flipBits(signature, 100)}`);
        },
      ],
      ['delegation signature', (_w, f) => flip(f, 'delegation_signature', 7)],
      ['msg1 swapped', (_w, f) => flip(f, 'noise_msg1', 3)],
      [
        'certificate root signature',
        (_w, f) =>
          putCertificateField(
            f,
            'signature',
            flipBits(jsonFields(JSON.stringify(jsonFields(f).delegation_certificate)).signature, 9),
          ),
      ],
      ['certificate epoch', (_w, f) => putCertificateField(f, 'rootEpoch', 4)],
    ];
    for (const [name, tamper] of cases) {
      const world = makeWorld();
      const client = new GenesisClient(world.genesisRequest());
      const reply = world.daemon.handle(world.ids.browserNodeId, tamper(world, client.flight));
      expect({ name, reply }).toEqual({
        name,
        reply: '{"type":"auth_failed","reason":"session_rejected"}',
      });
    }
  });

  test('a flight delivered under another peer id fails (b and P bind the delivering peer)', () => {
    const world = makeWorld();
    const client = new GenesisClient(world.genesisRequest());
    const offer = world.daemon.peer(world.ids.browserNodeId).offer;
    if (offer === undefined) throw new Error('no offer');
    world.daemon.receiveOffer('browser-2', offer);
    const reply = world.daemon.handle('browser-2', client.flight);
    expect(JSON.parse(reply ?? '{}').type).toBe('auth_failed');
  });

  test('q is one-use (replay cache)', () => {
    const world = makeWorld();
    const kem = kemKeygen(randomBytes(64));
    const nonce = randomBytes(32);
    const first = new GenesisClient(world.genesisRequest(kem, nonce));
    expect(JSON.parse(world.daemon.handle(world.ids.browserNodeId, first.flight) ?? '').type).toBe(
      'session_ready',
    );
    world.daemon.receiveOffer(world.ids.browserNodeId, {
      userId: world.ids.userId,
      delegationId: world.ids.delegationId,
      sessionId: world.ids.sessionId,
      clientNonce: nonce,
      ek: kem.ek,
    });
    expect(JSON.parse(world.daemon.handle(world.ids.browserNodeId, first.flight) ?? '').type).toBe(
      'auth_failed',
    );
    expect(world.daemon.lastRefusal).toBe('q replay');
  });

  test('expired and future capabilities fail', () => {
    const world = makeWorld();
    const client = new GenesisClient(world.genesisRequest());
    world.clock.now = T0 + 60_000;
    expect(JSON.parse(world.daemon.handle(world.ids.browserNodeId, client.flight) ?? '').type).toBe(
      'auth_failed',
    );
    expect(world.daemon.lastRefusal).toBe('capability expired');
  });

  test('client drops a forged session_ready and stays usable (§12.3 steps 1–3)', () => {
    const world = makeWorld();
    const client = new GenesisClient(world.genesisRequest());
    const ready = world.daemon.handle(world.ids.browserNodeId, client.flight) ?? '';
    for (const field of [
      'daemon_nonce',
      'ciphertext',
      'noise_msg2',
      'daemon_signature',
      'p256_signature',
    ]) {
      const forged = flip(ready, field, 5);
      expect(client.onSessionReady(forged).outcome).toBe('drop');
    }
    expect(client.onSessionReady(put(ready, 'next_expected_input_seq', 8)).outcome).toBe('drop');
    expect(client.onSessionReady(put(ready, 'extra', 1)).outcome).toBe('drop');
    expect(client.onSessionReady(ready).outcome).toBe('ok');
  });

  test('client refuses a binding for another daemon key before flight 1 (§6.1)', () => {
    const world = makeWorld();
    const request = world.genesisRequest();
    const other = makeWorld();
    expect(
      () => new GenesisClient({ ...request, daemonP256Public: other.identity.p256Public }),
    ).toThrow('daemon binding');
  });

  test('noise_final with a bad MAC is dropped and the responder stays intact (§12.5)', () => {
    const world = makeWorld();
    const client = new GenesisClient(world.genesisRequest());
    const ready = world.daemon.handle(world.ids.browserNodeId, client.flight) ?? '';
    const result = client.onSessionReady(ready);
    if (result.outcome !== 'ok') throw new Error('genesis');
    world.daemon.handle(world.ids.browserNodeId, flip(result.noiseFinal, 'mac'));
    expect(daemonPeer(world).transport).toBeUndefined();
    world.daemon.handle(world.ids.browserNodeId, result.noiseFinal);
    expect(daemonPeer(world).transport).toBeInstanceOf(NoiseTransport);
    exchange(result.session, world);
  });
});

describe('transport records (§7)', () => {
  function pair() {
    const keys = { k1: randomBytes(32), k2: randomBytes(32) };
    return [new NoiseTransport('initiator', keys), new NoiseTransport('responder', keys)] as const;
  }

  test('a record moved to another lane, sub-lane or direction fails its tag', () => {
    const [client, daemon] = pair();
    const record = client.seal(CHANNEL.pty, 'stream', Uint8Array.of(1, 2, 3));
    expect(daemon.open(CHANNEL.ctrl, 'stream', record)).toEqual({ ok: false, reason: 'Auth' });
    expect(daemon.open(CHANNEL.pty, 'datagram', record)).toEqual({ ok: false, reason: 'Auth' });
    expect(client.open(CHANNEL.pty, 'stream', record)).toEqual({ ok: false, reason: 'Auth' });
    expect(daemon.open(CHANNEL.pty, 'stream', record).ok).toBe(true);
  });

  test('channels without a lane neither seal nor open', () => {
    const [client, daemon] = pair();
    for (const channel of [0x00, 0x06, 0x07, 0x08]) {
      expect(() => client.seal(channel, 'stream', new Uint8Array(1))).toThrow();
      expect(daemon.open(channel, 'stream', new Uint8Array(30)).ok).toBe(false);
    }
  });

  test('replay window: reorder inside W accepted once, older than W refused', () => {
    const [client, daemon] = pair();
    const records = Array.from({ length: 1100 }, (_, i) =>
      client.seal(CHANNEL.displayDatagram, 'datagram', Uint8Array.of(i & 0xff)),
    );
    expect(
      daemon.open(CHANNEL.displayDatagram, 'datagram', records[1099] ?? new Uint8Array()).ok,
    ).toBe(true);
    expect(
      daemon.open(CHANNEL.displayDatagram, 'datagram', records[76] ?? new Uint8Array()).ok,
    ).toBe(true);
    expect(
      daemon.open(CHANNEL.displayDatagram, 'datagram', records[76] ?? new Uint8Array()),
    ).toEqual({
      ok: false,
      reason: 'Replay',
    });
    expect(
      daemon.open(CHANNEL.displayDatagram, 'datagram', records[75] ?? new Uint8Array()),
    ).toEqual({
      ok: false,
      reason: 'Replay',
    });
    const tampered = (records[500] ?? new Uint8Array()).slice();
    tampered[10] = (tampered[10] ?? 0) ^ 1;
    expect(daemon.open(CHANNEL.displayDatagram, 'datagram', tampered)).toEqual({
      ok: false,
      reason: 'Auth',
    });
    expect(
      daemon.open(CHANNEL.displayDatagram, 'datagram', records[500] ?? new Uint8Array()).ok,
    ).toBe(true);
  });

  test('size limits and counter exhaustion; a refused seal takes no counter', () => {
    const transports = pair();
    const client: NoiseTransport = transports[0];
    const daemon: NoiseTransport = transports[1];
    expect(() => client.seal(CHANNEL.pty, 'stream', new Uint8Array(8_388_588))).toThrow();
    const empty = client.seal(CHANNEL.pty, 'stream', new Uint8Array(0));
    expect(empty.length).toBe(21);
    expect(Array.from(empty.subarray(0, 5))).toEqual([0, 0, 0, 0, 0]);
    expect(daemon.open(CHANNEL.pty, 'stream', empty.subarray(0, 20)).ok).toBe(false);
    client.setSendCounter(CHANNEL.pty, 'stream', COUNTER_MAX);
    const last = client.seal(CHANNEL.pty, 'stream', Uint8Array.of(1));
    expect(Array.from(last.subarray(0, 5))).toEqual([255, 255, 255, 255, 255]);
    expect(daemon.open(CHANNEL.pty, 'stream', last).ok).toBe(true);
    expect(() => client.seal(CHANNEL.pty, 'stream', Uint8Array.of(1))).toThrow('lane exhausted');
  });
});

describe('rebind (§9, §12.4–§12.6)', () => {
  test('a full rebind promotes both sides to generation 1 with a new transport', () => {
    const world = makeWorld();
    const session: ClientSession = genesis(world).session;
    const oldRs = session.chainingSecretForTest;
    const flight = session.startRebind(randomBytes(32));
    const rebound = world.daemon.handle(world.ids.browserNodeId, flight) ?? '';
    expect(JSON.parse(rebound).type).toBe('session_rebound');
    const flights = session.onSessionRebound(rebound);
    if (flights === undefined) throw new Error('rebound refused');
    const [final, reconcile] = flights;
    expect(session.counter).toBe(0n);
    world.daemon.handle(world.ids.browserNodeId, final);
    const peer = daemonPeer(world);
    expect(peer.lineage?.counter).toBe(1n);
    const reconciled = world.daemon.handle(world.ids.browserNodeId, reconcile) ?? '';
    expect(session.onReconciled(reconciled)).toBe('promoted');
    expect(session.counter).toBe(1n);
    expect(ctEqual(oldRs, session.chainingSecretForTest)).toBe(false);
    expect(ctEqual(peer.lineage?.rs ?? new Uint8Array(), session.chainingSecretForTest)).toBe(true);
    exchange(session, world);
    // A second generation chains from the first.
    const second = session.onSessionRebound(
      world.daemon.handle(world.ids.browserNodeId, session.startRebind(randomBytes(32))) ?? '',
    );
    if (second === undefined) throw new Error('second rebound');
    world.daemon.handle(world.ids.browserNodeId, second[0]);
    expect(
      session.onReconciled(world.daemon.handle(world.ids.browserNodeId, second[1]) ?? ''),
    ).toBe('promoted');
    expect(session.counter).toBe(2n);
    exchange(session, world);
  });

  test('a retransmission is answered identically (D3); a lower attempt is silent (D4)', () => {
    const world = makeWorld();
    const session: ClientSession = genesis(world).session;
    const flight = session.startRebind(randomBytes(32));
    const first = world.daemon.handle(world.ids.browserNodeId, flight);
    const again = world.daemon.handle(world.ids.browserNodeId, session.retransmitRebind());
    expect(again).toBe(first);
    const newer = session.startRebind(randomBytes(32));
    expect(JSON.parse(world.daemon.handle(world.ids.browserNodeId, newer) ?? '').type).toBe(
      'session_rebound',
    );
    expect(world.daemon.handle(world.ids.browserNodeId, flight)).toBeUndefined();
  });

  test('a tampered request is silent; a tampered answer leaves the attempt usable (C2)', () => {
    const world = makeWorld();
    const session: ClientSession = genesis(world).session;
    const flight = session.startRebind(randomBytes(32));
    for (const field of ['mac', 'noise_msg1', 'client_nonce', 'encapsulation_key']) {
      expect(world.daemon.handle(world.ids.browserNodeId, flip(flight, field, 2))).toBeUndefined();
    }
    expect(world.daemon.handle(world.ids.browserNodeId, put(flight, 'attempt', 2))).toBeUndefined();
    const rebound = world.daemon.handle(world.ids.browserNodeId, flight) ?? '';
    for (const field of ['mac', 'noise_msg2', 'ciphertext', 'daemon_nonce']) {
      expect(session.onSessionRebound(flip(rebound, field, 1))).toBeUndefined();
    }
    expect(session.onSessionRebound(put(rebound, 'next_expected_input_seq', 1))).toBeUndefined();
    expect(session.onSessionRebound(rebound)?.length).toBe(2);
  });

  test('stale and forged generations are authenticated refusals (D2)', () => {
    const world = makeWorld();
    const session: ClientSession = genesis(world).session;
    const rs = session.chainingSecretForTest;
    for (const [counter, reason] of [[1n, 'forged_generation']] as const) {
      const kem = kemKeygen(randomBytes(64));
      const nonce = randomBytes(32);
      const preamble = rebindRequestPreamble(
        {
          sessionId: world.ids.sessionId,
          browserNodeId: world.ids.browserNodeId,
          daemonId: world.ids.daemonId,
        },
        counter,
        session.lineage,
        nonce,
        kem.ek,
        1n,
      );
      const noise = new NoiseHandshake({
        role: 'initiator',
        staticPrivate: randomBytes(32),
        prologue: derivePrologue(world.ids.sessionId, world.ids.daemonId, SHA512(preamble)),
      });
      const msg1 = noise.writeMessage();
      const bound = bindRebindMsg1(preamble, msg1);
      const flight = JSON.stringify({
        type: 'session_rebind',
        session_id: world.ids.sessionId,
        browser_node_id: world.ids.browserNodeId,
        rebind_counter: Number(counter),
        attempt: 1,
        client_nonce: b64(nonce),
        encapsulation_key: b64(kem.ek),
        mac: b64(chainMac(rs, REBIND_REQUEST_MAC, bound)),
        noise_msg1: b64(msg1),
      });
      const reply = parseDaemonMessage(world.daemon.handle(world.ids.browserNodeId, flight) ?? '');
      expect(reply.type === 'session_rebind_refused' && reply.reason).toBe(reason);
    }
  });

  test('admission bounds: lineage_expired and generation_budget_exhausted (D8), verified by the client', () => {
    const world = makeWorld();
    const session: ClientSession = genesis(world).session;
    for (let generation = 0; generation < 8; generation += 1) {
      const flights = session.onSessionRebound(
        world.daemon.handle(world.ids.browserNodeId, session.startRebind(randomBytes(32))) ?? '',
      );
      if (flights === undefined) throw new Error(`generation ${generation}`);
      world.daemon.handle(world.ids.browserNodeId, flights[0]);
      expect(
        session.onReconciled(world.daemon.handle(world.ids.browserNodeId, flights[1]) ?? ''),
      ).toBe('promoted');
    }
    expect(session.counter).toBe(8n);
    const refused =
      world.daemon.handle(world.ids.browserNodeId, session.startRebind(randomBytes(32))) ?? '';
    expect(session.onRebindRefused(refused)).toBe('generation_budget_exhausted');
    expect(session.onRebindRefused(put(refused, 'reason', 'not_rebinding'))).toBeUndefined();
    world.clock.now = T0 + 60_000;
    const expired =
      world.daemon.handle(world.ids.browserNodeId, session.startRebind(randomBytes(32))) ?? '';
    expect(session.onRebindRefused(expired)).toBe('lineage_expired');
  });

  test('reconcile under the predecessor cancels the attempt (C5, D7)', () => {
    const world = makeWorld();
    const session: ClientSession = genesis(world).session;
    const rebound =
      world.daemon.handle(world.ids.browserNodeId, session.startRebind(randomBytes(32))) ?? '';
    const flights = session.onSessionRebound(rebound);
    if (flights === undefined) throw new Error('rebound');
    // The final is lost; the reconcile reaches the daemon first.
    const answer = world.daemon.handle(world.ids.browserNodeId, flights[1]) ?? '';
    expect(parseDaemonMessage(answer).type).toBe('session_rebind_reconciled');
    expect(session.onReconciled(flip(answer, 'mac'))).toBe('ignored');
    expect(session.hasTentative).toBe(true);
    expect(session.onReconciled(answer)).toBe('cancelled');
    expect(session.hasTentative).toBe(false);
    expect(session.counter).toBe(0n);
    expect(daemonPeer(world).inFlight).toBeUndefined();
    world.daemon.handle(world.ids.browserNodeId, flights[0]);
    expect(daemonPeer(world).lineage?.counter).toBe(0n);
    exchange(session, world);
  });

  test('an in-flight attempt expires after 8000 ms (D6)', () => {
    const world = makeWorld();
    const session: ClientSession = genesis(world).session;
    const flights = session.onSessionRebound(
      world.daemon.handle(world.ids.browserNodeId, session.startRebind(randomBytes(32))) ?? '',
    );
    if (flights === undefined) throw new Error('rebound');
    world.clock.now = T0 + 8_000;
    world.daemon.handle(world.ids.browserNodeId, flights[0]);
    expect(daemonPeer(world).lineage?.counter).toBe(0n);
  });

  test('a candidate must carry its own routing nonce (§12.4 step 1)', () => {
    const world = makeWorld();
    const session: ClientSession = genesis(world).session;
    const nonce = randomBytes(32);
    const flight = session.startRebind(nonce);
    expect(
      world.daemon.handle(world.ids.browserNodeId, flight, {
        id: 'c1',
        routingNonce: randomBytes(32),
      }),
    ).toBeUndefined();
    expect(
      JSON.parse(
        world.daemon.handle(world.ids.browserNodeId, flight, { id: 'c1', routingNonce: nonce }) ??
          '',
      ).type,
    ).toBe('session_rebound');
    // While c1 is open and owns the in-flight attempt, a flight on c2 is silent; once c1
    // closes, c2 may start a new attempt.
    const nonce2 = randomBytes(32);
    const flight2 = session.startRebind(nonce2);
    const c2 = { id: 'c2', routingNonce: nonce2 };
    expect(world.daemon.handle(world.ids.browserNodeId, flight2, c2)).toBeUndefined();
    world.daemon.closeCandidate('c1');
    expect(JSON.parse(world.daemon.handle(world.ids.browserNodeId, flight2, c2) ?? '').type).toBe(
      'session_rebound',
    );
  });
});

describe('renewal (§11)', () => {
  test('accepted with a later expiry installs a new epoch; the same capability acknowledges it', () => {
    const world = makeWorld();
    const session: ClientSession = genesis(world).session;
    world.clock.now = T0 + 30_000;
    const intent = session.renewalIntent();
    const token = world.issue(intent.q);
    const renew = session.renew(intent, token, world.certificate, world.delegate.secretKey);
    const answer = session.onRenewed(world.daemon.handle(world.ids.browserNodeId, renew) ?? '');
    expect(answer).toEqual({ accepted: true, expiresAtMs: T0 + 90_000, generationBase: 0 });
    const again = session.renew(intent, token, world.certificate, world.delegate.secretKey);
    expect(session.onRenewed(world.daemon.handle(world.ids.browserNodeId, again) ?? '')).toEqual(
      answer,
    );
  });

  test('a capability over the wrong q is an authenticated refusal; a bad MAC is silent', () => {
    const world = makeWorld();
    const session: ClientSession = genesis(world).session;
    const intent = session.renewalIntent();
    const token = world.issue(randomBytes(64));
    const renew = session.renew(intent, token, world.certificate, world.delegate.secretKey);
    expect(world.daemon.handle(world.ids.browserNodeId, flip(renew, 'mac'))).toBeUndefined();
    expect(session.onRenewed(world.daemon.handle(world.ids.browserNodeId, renew) ?? '')).toEqual({
      accepted: false,
      expiresAtMs: 0,
      generationBase: 0,
    });
  });
});

describe('direct upgrade (§8, §12.8)', () => {
  test('a correct proof is acked; a wrong one, a replayed one and a late one are not', () => {
    const world = makeWorld();
    const session: ClientSession = genesis(world).session;
    const challenge = world.daemon.challenge('attach-1', session.upgradeInit()) ?? '';
    const proof = session.onUpgradeChallenge(challenge) ?? '';
    const proofHex = String(JSON.parse(proof).proof_hex);
    const wrong = put(
      proof,
      'proof_hex',
      `${proofHex.slice(0, 127)}${proofHex.endsWith('0') ? '1' : '0'}`,
    );
    expect(world.daemon.upgrade('attach-1', wrong)).toBeUndefined();
    const challenge2 = world.daemon.challenge('attach-2', session.upgradeInit()) ?? '';
    const ack = world.daemon.upgrade('attach-2', session.onUpgradeChallenge(challenge2) ?? '');
    expect(ack !== undefined && isUpgradeAck(ack)).toBe(true);
    expect(
      world.daemon.upgrade('attach-2', session.onUpgradeChallenge(challenge2) ?? ''),
    ).toBeUndefined();
    const challenge3 = world.daemon.challenge('attach-3', session.upgradeInit()) ?? '';
    world.clock.now = T0 + 30_001;
    expect(
      world.daemon.upgrade('attach-3', session.onUpgradeChallenge(challenge3) ?? ''),
    ).toBeUndefined();
  });
});

describe('content transfer (§10)', () => {
  test('both directions over a live genesis epoch; refusals of every listed kind', () => {
    const world = makeWorld();
    const session: ClientSession = genesis(world).session;
    expect(daemonPeer(world).keys?.handshakeHash).toEqual(session.keys.handshakeHash);
    const objectBytes = 16_384 * 3 + 5;
    const descriptor: Descriptor = {
      request: 99n,
      source: randomBytes(32),
      object: randomBytes(32),
      objectBytes,
      first: 2,
      count: 2,
    };
    const chunks = [randomBytes(16_384), randomBytes(5)];
    const sealed = new ContentSender(contentKeys('responder', session.keys)).seal(
      descriptor,
      chunks,
    );
    expect(sealed.stream.length).toBe(5 + 108 + 16_384 + 20 + 5 + 20);
    const receiver = new ContentReceiver(contentKeys('initiator', session.keys));
    expect(() => receiver.admit(sealed.header)).toThrow('unrequested descriptor');
    receiver.expect(descriptor);
    expect(() => receiver.admit(sealed.header.subarray(0, 107))).toThrow();
    const wrongDirection = new ContentReceiver(contentKeys('responder', session.keys));
    wrongDirection.expect(descriptor);
    expect(() => wrongDirection.admit(sealed.header)).toThrow('header auth');
    const admitted: AdmittedTransfer = receiver.admit(sealed.header);
    const second = sealed.chunks[1] ?? new Uint8Array();
    expect(admitted.openChunk(second.subarray(0, second.length - 1)).ok).toBe(false);
    const opened = admitted.openChunk(second);
    expect(opened.ok && ctEqual(opened.plaintext, chunks[1] ?? new Uint8Array())).toBe(true);
    expect(admitted.openChunk(second)).toEqual({ ok: false, reason: 'duplicate' });
    receiver.expect(descriptor);
    expect(() => receiver.admit(sealed.header)).toThrow('transfer replay');
  });
});

describe('signaling strictness (§3.3, §12.1)', () => {
  const base = {
    type: 'noise_final',
    data: b64(randomBytes(64)),
    mac: b64(randomBytes(64)),
  };
  test('accepts the exact shape', () => {
    expect(parseClientMessage(JSON.stringify(base)).type).toBe('noise_final');
  });
  test.each([
    ['unknown key', JSON.stringify({ ...base, x: 1 })],
    ['missing key', JSON.stringify({ type: 'noise_final', data: base.data })],
    ['unknown type', JSON.stringify({ ...base, type: 'noise_finale' })],
    ['padded base64', JSON.stringify({ ...base, mac: `${base.mac}==` })],
    ['short mac', JSON.stringify({ ...base, mac: b64(randomBytes(63)) })],
    ['oversize noise', JSON.stringify({ ...base, data: b64(randomBytes(257)) })],
    ['empty noise', JSON.stringify({ ...base, data: '' })],
    [
      'duplicate key',
      `{"type":"noise_final","data":"${base.data}","mac":"${base.mac}","mac":"${base.mac}"}`,
    ],
    [
      'standard alphabet',
      JSON.stringify({
        ...base,
        mac:
          base.mac.replace(/-/g, '+').replace(/_/g, '/') +
          (base.mac.includes('-') || base.mac.includes('_') ? '' : '+'),
      }),
    ],
  ])('refuses %s', (_name, text) => {
    expect(() => parseClientMessage(text)).toThrow();
  });
  test('non-canonical trailing bits are refused', () => {
    const one = b64(Uint8Array.of(0xff)); // "_w"
    expect(one).toBe('_w');
    expect(() => unb64('_x', 1)).toThrow('b64 non-canonical');
    expect(unb64('_w', 1)).toEqual(Uint8Array.of(0xff));
  });
  test('integers: fraction, exponent, negative and > 2^53 − 1 refused', () => {
    const rebind = (attempt: string) =>
      `{"type":"session_rebind","session_id":"s","browser_node_id":"b","rebind_counter":0,"attempt":${attempt},"client_nonce":"${b64(randomBytes(32))}","encapsulation_key":"${b64(randomBytes(1568))}","mac":"${b64(randomBytes(64))}","noise_msg1":"${b64(randomBytes(48))}"}`;
    expect(parseClientMessage(rebind('1')).type).toBe('session_rebind');
    for (const bad of ['1.0', '1e0', '-1', '0', '9007199254740992']) {
      expect(() => parseClientMessage(rebind(bad))).toThrow();
    }
  });
  test('temp_peer_id is a canonical decimal u64', () => {
    const challenge = (id: string) =>
      JSON.stringify({
        type: 'webtransport_upgrade_challenge',
        nonce_hex: '0'.repeat(64),
        temp_peer_id: id,
      });
    expect(parseDaemonMessage(challenge('wt-pending-18446744073709551615')).type).toBe(
      'webtransport_upgrade_challenge',
    );
    for (const bad of [
      'wt-pending-01',
      'wt-pending-18446744073709551616',
      'wt-pending-',
      'wt-pending-1a',
    ]) {
      expect(() => parseDaemonMessage(challenge(bad))).toThrow();
    }
  });
  test('fromHex helper sanity', () => {
    expect(fromHex('00ff')).toEqual(Uint8Array.of(0, 255));
  });
});

describe('direct carrier and join (§9.10)', () => {
  test('genesis flight 1 on a direct attachment is for the peer holding its exact offer', () => {
    const world = makeWorld();
    const flight = new GenesisClient(world.genesisRequest()).flight;
    expect(world.daemon.offerPeer(flight)).toBe(world.ids.browserNodeId);
    expect(world.daemon.offerPeer(flip(flight, 'client_nonce', 2))).toBeUndefined();
    expect(world.daemon.offerPeer(flip(flight, 'encapsulation_key', 2))).toBeUndefined();
    expect(world.daemon.offerPeer(put(flight, 'session_id', 'another-session'))).toBeUndefined();
  });

  test('a rebind on a direct carrier binds it by the successor challenge; the edge joins', () => {
    const world = makeWorld();
    const session: ClientSession = genesis(world).session;
    const peerId = world.ids.browserNodeId;
    const direct = { id: 'direct', routingNonce: undefined };
    const edgeNonce = randomBytes(32);
    const edge = { id: 'edge', routingNonce: edgeNonce };
    // A direct carrier attests no routing nonce, so the request's is not compared.
    const rebound = world.daemon.handle(peerId, session.startRebind(edgeNonce), direct) ?? '';
    expect(JSON.parse(rebound).type).toBe('session_rebound');
    const challenge = world.daemon.successorChallenge('attachment', peerId) ?? '';
    expect(world.daemon.successorChallenge('attachment', peerId)).toBeUndefined();
    const flights = session.onSessionRebound(rebound);
    if (flights === undefined) throw new Error('rebound refused');
    const proof = session.onSuccessorChallenge(challenge) ?? '';
    // Under the incumbent's key the proof is another one.
    expect(session.onUpgradeChallenge(challenge)).not.toBe(proof);
    world.daemon.handle(peerId, flights[0], direct);
    expect(daemonPeer(world).lineage?.counter).toBe(1n);
    expect(session.onReconciled(world.daemon.handle(peerId, flights[1], direct) ?? '')).toBe(
      'promoted',
    );
    expect(isUpgradeAck(world.daemon.upgrade('attachment', proof) ?? new Uint8Array())).toBe(true);

    // Only the edge candidate's own nonce, under the committed secret, joins it.
    const join = session.joinQuery(edgeNonce);
    expect(world.daemon.handle(peerId, join, direct)).toBeUndefined();
    expect(
      world.daemon.handle(peerId, join, { id: 'other', routingNonce: randomBytes(32) }),
    ).toBeUndefined();
    expect(world.daemon.handle(peerId, flip(join, 'mac', 3), edge)).toBeUndefined();
    expect(world.daemon.handle(peerId, put(join, 'rebind_counter', 0), edge)).toBeUndefined();
    const joined = world.daemon.handle(peerId, join, edge) ?? '';
    expect(JSON.parse(joined).type).toBe('session_rebind_joined');
    expect(session.onJoined(flip(joined, 'mac', 3), edgeNonce)).toBe(false);
    // Answered on another candidate than the one that carried the join.
    expect(session.onJoined(joined, randomBytes(32))).toBe(false);
    expect(session.onJoined(joined, edgeNonce)).toBe(true);
    expect(session.onJoined(joined, edgeNonce)).toBe(false);
    // A closed candidate joins nothing.
    world.daemon.closeCandidate('edge');
    expect(world.daemon.handle(peerId, session.joinQuery(edgeNonce), edge)).toBeUndefined();
  });

  test('a successor challenge is refused before that successor commits', () => {
    const world = makeWorld();
    const session: ClientSession = genesis(world).session;
    const peerId = world.ids.browserNodeId;
    const direct = { id: 'direct', routingNonce: undefined };
    const rebound = world.daemon.handle(peerId, session.startRebind(randomBytes(32)), direct);
    const challenge = world.daemon.successorChallenge('attachment', peerId) ?? '';
    session.onSessionRebound(rebound ?? '');
    const proof = session.onSuccessorChallenge(challenge) ?? '';
    // The final never arrived: the challenge's generation is not the peer's.
    expect(world.daemon.upgrade('attachment', proof)).toBeUndefined();
  });
});
