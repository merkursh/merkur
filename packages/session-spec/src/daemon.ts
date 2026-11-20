/** The daemon side: §12.2, §12.4, §12.5, §12.8 and §12.9 as a per-peer state machine. */

import { ctEqual, hex, refuse, SpecError } from './bytes';
import {
  attemptDigest,
  authorizationDigest,
  bindCheckpoint,
  bindGenesisMsg1,
  bindRebindMsg1,
  delegationProof,
  derivePrologue,
  FINAL_MAC,
  finalTranscript,
  genesisCombiner,
  genesisRequestPreamble,
  genesisResponseTranscript,
  JOIN_REQUEST_MAC,
  JOIN_RESPONSE_MAC,
  joinRequestTranscript,
  joinResponseTranscript,
  lineageDigest,
  REBIND_REFUSAL_MAC,
  REBIND_REQUEST_MAC,
  REBIND_RESPONSE_MAC,
  RECONCILE_REQUEST_MAC,
  RECONCILE_RESPONSE_MAC,
  RENEWAL_REQUEST_MAC,
  RENEWAL_RESPONSE_MAC,
  rebindAnswerTranscript,
  rebindCombiner,
  rebindRequestPreamble,
  rebindResponseTranscript,
  reconcileRequestTranscript,
  reconcileResponseTranscript,
  refusalTranscript,
  renewalCommitment,
  renewalDelegationProof,
  renewalIntent,
  renewalRequestTranscript,
  renewalResponseTranscript,
  type SessionSecrets,
  upgradePayload,
  upgradeProof,
} from './constructions';
import {
  CTX,
  compositeSign,
  type DaemonIdentity,
  identityCommitment,
  kemEncapsulate,
  mlDsaVerify,
  requestCommitment,
} from './identity';
import { NoiseHandshake, type NoiseKeys } from './noise';
import { chainMac, randomBytes, SHA512, verifyChainMac } from './primitives';
import {
  canonicalCertificateJson,
  checkCapabilityCommitments,
  type Enrollment,
  verifyCapability,
  verifyDelegationCertificate,
} from './records';
import { type ClientMessage, encodeMessage, parseClientMessage } from './signaling';
import { NoiseTransport } from './transport';

export interface DaemonConfig {
  readonly daemonId: string;
  readonly identity: DaemonIdentity;
  readonly serverPublicKey: Uint8Array;
  readonly enrollment: Enrollment;
  readonly now: () => number;
  readonly random?: (length: number) => Uint8Array;
  readonly nextExpectedInputSeq?: () => number;
  readonly controlLinkFresh?: () => boolean;
}

/** The server's offer over the control link (§6.1). */
export interface Offer {
  readonly userId: string;
  readonly delegationId: string;
  readonly sessionId: string;
  readonly clientNonce: Uint8Array;
  readonly ek: Uint8Array;
}

/**
 * A rebind candidate carrier. An edge candidate's routing nonce is the one the edge forwarded; a
 * direct attachment before its upgrade has none (§9.10).
 */
export interface Candidate {
  readonly id: string;
  readonly routingNonce: Uint8Array | undefined;
}

export const AUTH_FAILED = encodeMessage({ type: 'auth_failed', reason: 'session_rejected' });
export const REPLAY_RETENTION_MS = 330_000;
export const ATTEMPT_LIFETIME_MS = 8_000;
export const GENERATION_BUDGET = 8n;
export const CHALLENGE_LIFETIME_MS = 30_000;
const UPGRADE_ACK = Uint8Array.of(0x14, 0x00, 0x00, 0x00);

interface InFlight {
  readonly digest: Uint8Array;
  readonly daemonNonce: Uint8Array;
  readonly ct: Uint8Array;
  readonly seq: number;
  readonly msg2: Uint8Array;
  readonly successor: SessionSecrets;
  readonly responder: NoiseHandshake;
  readonly candidate: string | undefined;
  readonly expiresAt: number;
  readonly attempt: bigint;
}

interface Lineage {
  rs: Uint8Array;
  counter: bigint;
  readonly lineage: Uint8Array;
  highestAttempt: bigint;
  directUpgradeSecret: Uint8Array;
  expiresAtMs: number;
  generationBase: bigint;
  lastCapabilityExpiry: number;
  lastCapability: string;
  readonly userId: string;
  readonly delegationId: string;
}

export interface Peer {
  offer: Offer | undefined;
  authenticated: boolean;
  /** The signaling session the peer authenticated for. */
  sessionId: string | undefined;
  lineage: Lineage | undefined;
  genesisResponder: NoiseHandshake | undefined;
  inFlight: InFlight | undefined;
  transport: NoiseTransport | undefined;
  /** The installed handshake's split keys and hash (the content epoch, §10.1). */
  keys: NoiseKeys | undefined;
}

interface Challenge {
  readonly nonceHex: string;
  readonly tempPeerId: string;
  readonly issuedAt: number;
  readonly peerId: string;
  readonly sessionId: string | undefined;
  readonly counter: bigint | undefined;
}

export class Daemon {
  readonly peers = new Map<string, Peer>();
  private readonly replay = new Map<string, number>();
  private readonly challenges = new Map<string, Challenge>();
  private nextTempPeer = 0n;
  private readonly random: (length: number) => Uint8Array;

  constructor(readonly config: DaemonConfig) {
    this.random = config.random ?? randomBytes;
  }

  peer(peerId: string): Peer {
    let peer = this.peers.get(peerId);
    if (peer === undefined) {
      peer = {
        offer: undefined,
        authenticated: false,
        sessionId: undefined,
        lineage: undefined,
        genesisResponder: undefined,
        inFlight: undefined,
        transport: undefined,
        keys: undefined,
      };
      this.peers.set(peerId, peer);
    }
    return peer;
  }

  receiveOffer(peerId: string, offer: Offer): void {
    this.peer(peerId).offer = offer;
  }

  /**
   * §9.10, §12.2 step 1 on a direct attachment: genesis flight 1 names no browser, so it is for
   * the peer holding an offer of exactly its session, nonce and key, or for none.
   */
  offerPeer(text: string): string | undefined {
    let message: ClientMessage;
    try {
      message = parseClientMessage(text);
    } catch (error) {
      if (!(error instanceof SpecError)) throw error;
      return undefined;
    }
    if (message.type !== 'session_auth') return undefined;
    for (const [peerId, peer] of this.peers) {
      const offer = peer.offer;
      if (
        offer !== undefined &&
        offer.sessionId === message.session_id &&
        ctEqual(offer.clientNonce, message.client_nonce) &&
        ctEqual(offer.ek, message.encapsulation_key)
      ) {
        return peerId;
      }
    }
    return undefined;
  }

  private readonly openCandidates = new Set<string>();
  private readonly closedCandidates = new Set<string>();

  closeCandidate(id: string): void {
    this.openCandidates.delete(id);
    this.closedCandidates.add(id);
  }

  /**
   * Dispatches one signaling message. Returns the reply, or `undefined` for silence. A flight on
   * a rebind candidate carrier names it and the candidate's 32-byte routing nonce.
   */
  handle(peerId: string, text: string, candidate?: Candidate): string | undefined {
    let message: ClientMessage;
    try {
      message = parseClientMessage(text);
    } catch (error) {
      if (!(error instanceof SpecError)) throw error;
      return undefined;
    }
    switch (message.type) {
      case 'session_auth':
        return this.onSessionAuth(peerId, message);
      case 'noise_final':
      case 'rebind_final':
        this.onFinal(peerId, message, candidate?.id);
        return undefined;
      case 'session_rebind':
        return this.onRebind(peerId, message, candidate);
      case 'session_rebind_reconcile':
        return this.onReconcile(peerId, message);
      case 'session_rebind_join':
        return this.onJoin(peerId, message, candidate);
      case 'session_renew':
        return this.onRenew(peerId, message);
      default:
        return undefined;
    }
  }

  // ----------------------------------------------------------------------- §12.2 genesis

  private onSessionAuth(
    peerId: string,
    message: Extract<ClientMessage, { type: 'session_auth' }>,
  ): string {
    const peer = this.peer(peerId);
    const { config } = this;
    try {
      const offer = peer.offer;
      if (
        offer === undefined ||
        message.session_id !== offer.sessionId ||
        !ctEqual(message.client_nonce, offer.clientNonce) ||
        !ctEqual(message.encapsulation_key, offer.ek)
      ) {
        refuse('offer');
      }
      const preamble = genesisRequestPreamble(
        message.session_token,
        message.session_id,
        peerId,
        config.daemonId,
        message.client_nonce,
        message.encapsulation_key,
      );
      const bound = bindGenesisMsg1(preamble, message.noise_msg1);
      const now = config.now();
      const capability = verifyCapability(message.session_token, {
        serverPublicKey: config.serverPublicKey,
        now,
        daemonId: config.daemonId,
        sessionId: message.session_id,
        userId: offer.userId,
        delegationId: offer.delegationId,
        browserNodeId: peerId,
      });
      const delegatePublic = verifyDelegationCertificate(
        message.delegation_certificate,
        config.enrollment,
        offer,
        now,
      );
      const proof = delegationProof(
        bound,
        canonicalCertificateJson(message.delegation_certificate),
      );
      if (
        !mlDsaVerify(delegatePublic, proof, message.delegation_signature, CTX.sessionDelegation)
      ) {
        refuse('delegation signature');
      }
      const authorization = authorizationDigest(proof, message.delegation_signature);
      const q = requestCommitment(message.client_nonce, message.encapsulation_key);
      checkCapabilityCommitments(
        capability,
        q,
        identityCommitment(config.identity.mldsa.publicKey, config.identity.p256Public),
      );
      this.expireReplay(now);
      const qKey = hex(q);
      if (this.replay.has(qKey)) refuse('q replay');
      this.replay.set(qKey, now + REPLAY_RETENTION_MS);
      const { ct, ss } = kemEncapsulate(message.encapsulation_key, this.random(32));
      const daemonNonce = this.random(32);
      const seq = config.nextExpectedInputSeq?.() ?? 1;
      const responder = new NoiseHandshake({
        role: 'responder',
        staticPrivate: this.random(32),
        prologue: derivePrologue(message.session_id, config.daemonId, SHA512(preamble)),
      });
      if (responder.readMessage(message.noise_msg1).length !== 0) refuse('msg1 payload');
      const msg2 = responder.writeMessage();
      const response = genesisResponseTranscript(bound, authorization, daemonNonce, ct, seq, msg2);
      const signature = compositeSign(config.identity, CTX.sessionReady, response, this.random(32));
      const combined = genesisCombiner(response, signature.mldsa, ss);
      const secrets = bindCheckpoint(response, combined, responder.checkpoint);
      responder.installPsk(secrets.noisePsk);
      peer.offer = undefined;
      peer.authenticated = true;
      peer.sessionId = message.session_id;
      peer.genesisResponder = responder;
      peer.inFlight = undefined;
      peer.transport = undefined;
      peer.lineage = {
        rs: secrets.chainingSecret,
        counter: 0n,
        lineage: lineageDigest(response),
        highestAttempt: 0n,
        directUpgradeSecret: secrets.directUpgradeSecret,
        expiresAtMs: Math.min(capability.e, message.delegation_certificate.expiresAt),
        generationBase: 0n,
        lastCapabilityExpiry: capability.e,
        lastCapability: message.session_token,
        userId: offer.userId,
        delegationId: offer.delegationId,
      };
      return encodeMessage({
        type: 'session_ready',
        daemon_nonce: daemonNonce,
        ciphertext: ct,
        next_expected_input_seq: seq,
        daemon_signature: signature.mldsa,
        p256_signature: signature.p256,
        noise_msg2: msg2,
      });
    } catch (error) {
      if (!(error instanceof SpecError)) throw error;
      this.lastRefusal = error.code;
      return AUTH_FAILED;
    }
  }

  /** The reason behind the last `auth_failed`, for tests. */
  lastRefusal = '';

  private expireReplay(now: number): void {
    for (const [key, expiry] of this.replay) if (expiry <= now) this.replay.delete(key);
  }

  // --------------------------------------------------------------------------- §12.5 finals

  private onFinal(
    peerId: string,
    message: Extract<ClientMessage, { type: 'noise_final' | 'rebind_final' }>,
    candidate: string | undefined,
  ): void {
    const peer = this.peers.get(peerId);
    const lineage = peer?.lineage;
    if (peer === undefined || !peer.authenticated || lineage === undefined) return;
    this.expireAttempt(peer);
    let responder: NoiseHandshake;
    const inFlight = peer.inFlight;
    if (message.type === 'rebind_final') {
      if (inFlight === undefined || inFlight.candidate !== candidate) return;
      const transcript = finalTranscript(inFlight.digest, message.data);
      if (!verifyChainMac(inFlight.successor.chainingSecret, FINAL_MAC, transcript, message.mac)) {
        return;
      }
      responder = inFlight.responder;
      peer.inFlight = undefined;
    } else {
      const pending = peer.genesisResponder;
      if (inFlight !== undefined || lineage.counter !== 0n || pending === undefined) return;
      const transcript = finalTranscript(lineage.lineage, message.data);
      if (!verifyChainMac(lineage.rs, FINAL_MAC, transcript, message.mac)) return;
      responder = pending;
      peer.genesisResponder = undefined;
    }
    let keys: NoiseKeys;
    try {
      responder.readMessage(message.data);
      keys = responder.finish();
    } catch (error) {
      if (!(error instanceof SpecError)) throw error;
      return;
    }
    peer.transport = new NoiseTransport('responder', keys);
    peer.keys = keys;
    if (message.type === 'rebind_final' && inFlight !== undefined) {
      lineage.directUpgradeSecret = inFlight.successor.directUpgradeSecret;
      lineage.rs = inFlight.successor.chainingSecret;
      lineage.counter += 1n;
      lineage.highestAttempt = 0n;
    }
  }

  private expireAttempt(peer: Peer): void {
    if (peer.inFlight !== undefined && this.config.now() >= peer.inFlight.expiresAt) {
      peer.inFlight = undefined;
    }
  }

  // --------------------------------------------------------------------------- §12.4 rebind

  private refusal(digest: Uint8Array, rs: Uint8Array, reason: string): string {
    return encodeMessage({
      type: 'session_rebind_refused',
      reason,
      mac: chainMac(rs, REBIND_REFUSAL_MAC, refusalTranscript(digest, reason)),
    });
  }

  private onRebind(
    peerId: string,
    message: Extract<ClientMessage, { type: 'session_rebind' }>,
    via: Candidate | undefined,
  ): string | undefined {
    const peer = this.peers.get(peerId);
    const lineage = peer?.lineage;
    // Step 1.
    if (peer === undefined || !peer.authenticated || lineage === undefined) return undefined;
    if (message.session_id !== peer.sessionId || message.browser_node_id !== peerId) {
      return undefined;
    }
    this.expireAttempt(peer);
    const candidate = via?.id;
    if (via !== undefined) {
      this.openCandidates.add(via.id);
      if (via.routingNonce !== undefined && !ctEqual(message.client_nonce, via.routingNonce)) {
        return undefined;
      }
      const owner = peer.inFlight?.candidate;
      if (owner !== undefined && owner !== via.id && this.openCandidates.has(owner)) {
        return undefined;
      }
    }
    // Step 2.
    let preamble: Uint8Array;
    let bound: Uint8Array;
    try {
      preamble = rebindRequestPreamble(
        { sessionId: message.session_id, browserNodeId: peerId, daemonId: this.config.daemonId },
        BigInt(message.rebind_counter),
        lineage.lineage,
        message.client_nonce,
        message.encapsulation_key,
        BigInt(message.attempt),
      );
      bound = bindRebindMsg1(preamble, message.noise_msg1);
    } catch (error) {
      if (!(error instanceof SpecError)) throw error;
      return undefined;
    }
    // Step 3.
    if (!verifyChainMac(lineage.rs, REBIND_REQUEST_MAC, bound, message.mac)) return undefined;
    const digest = attemptDigest(bound);
    // Step 4 (D8). An established peer's genesis `noise_final` was accepted.
    if (peer.transport === undefined) return this.refusal(digest, lineage.rs, 'not_rebinding');
    const now = this.config.now();
    if ((this.config.controlLinkFresh ?? (() => true))() === false) {
      return this.refusal(digest, lineage.rs, 'control_link_stale');
    }
    if (!(now < lineage.expiresAtMs)) return this.refusal(digest, lineage.rs, 'lineage_expired');
    if (!(lineage.counter - lineage.generationBase < GENERATION_BUDGET)) {
      return this.refusal(digest, lineage.rs, 'generation_budget_exhausted');
    }
    // Step 5 (D2).
    const counter = BigInt(message.rebind_counter);
    if (counter < lineage.counter) return this.refusal(digest, lineage.rs, 'stale_generation');
    if (counter > lineage.counter) return this.refusal(digest, lineage.rs, 'forged_generation');
    // Step 6 (D3).
    const inFlight = peer.inFlight;
    if (inFlight !== undefined && ctEqual(inFlight.digest, digest)) {
      return this.rebound(inFlight, lineage.rs);
    }
    // Step 7 (D4).
    const attempt = BigInt(message.attempt);
    if (!(attempt > lineage.highestAttempt)) return undefined;
    // Step 8.
    let next: InFlight;
    try {
      const { ct, ss } = kemEncapsulate(message.encapsulation_key, this.random(32));
      const daemonNonce = this.random(32);
      const seq = this.config.nextExpectedInputSeq?.() ?? 1;
      const response = rebindResponseTranscript(digest, daemonNonce, ct, seq);
      const combined = rebindCombiner(response, lineage.rs, ss);
      const responder = new NoiseHandshake({
        role: 'responder',
        staticPrivate: this.random(32),
        prologue: derivePrologue(message.session_id, this.config.daemonId, SHA512(preamble)),
      });
      if (responder.readMessage(message.noise_msg1).length !== 0) refuse('msg1 payload');
      const msg2 = responder.writeMessage();
      const successor = bindCheckpoint(response, combined, responder.checkpoint);
      responder.installPsk(successor.noisePsk);
      next = {
        digest,
        daemonNonce,
        ct,
        seq,
        msg2,
        successor,
        responder,
        candidate,
        expiresAt: now + ATTEMPT_LIFETIME_MS,
        attempt,
      };
    } catch (error) {
      if (!(error instanceof SpecError)) throw error;
      const stage = error.code.replace(/[^a-z0-9_]/g, '_');
      return this.refusal(digest, lineage.rs, `crypto:${stage}`.slice(0, 96));
    }
    lineage.highestAttempt = attempt;
    // Step 9.
    peer.inFlight = next;
    return this.rebound(next, lineage.rs);
  }

  private rebound(inFlight: InFlight, rs: Uint8Array): string {
    const response = rebindResponseTranscript(
      inFlight.digest,
      inFlight.daemonNonce,
      inFlight.ct,
      inFlight.seq,
    );
    return encodeMessage({
      type: 'session_rebound',
      daemon_nonce: inFlight.daemonNonce,
      ciphertext: inFlight.ct,
      next_expected_input_seq: inFlight.seq,
      mac: chainMac(rs, REBIND_RESPONSE_MAC, rebindAnswerTranscript(response, inFlight.msg2)),
      noise_msg2: inFlight.msg2,
    });
  }

  /**
   * §12.9 step 1: authenticated, with an installed transport and a lineage, and naming this
   * peer's session and node id.
   */
  private established(
    peerId: string,
    message: { readonly session_id: string; readonly browser_node_id: string },
  ): { readonly peer: Peer; readonly lineage: Lineage } | undefined {
    const peer = this.peers.get(peerId);
    const lineage = peer?.lineage;
    if (peer === undefined || !peer.authenticated || lineage === undefined) return undefined;
    if (peer.transport === undefined) return undefined;
    if (message.session_id !== peer.sessionId || message.browser_node_id !== peerId) {
      return undefined;
    }
    return { peer, lineage };
  }

  // ------------------------------------------------------------------------ §12.9 reconcile

  private onReconcile(
    peerId: string,
    message: Extract<ClientMessage, { type: 'session_rebind_reconcile' }>,
  ): string | undefined {
    const established = this.established(peerId, message);
    if (established === undefined) return undefined;
    const { peer, lineage } = established;
    this.expireAttempt(peer);
    const n = BigInt(message.rebind_counter);
    const transcript = reconcileRequestTranscript(
      { sessionId: message.session_id, browserNodeId: peerId, daemonId: this.config.daemonId },
      lineage.lineage,
      n,
      message.attempt_digest,
      message.client_nonce,
    );
    if (n === lineage.counter) {
      if (!verifyChainMac(lineage.rs, RECONCILE_REQUEST_MAC, transcript, message.mac)) {
        return undefined;
      }
      if (peer.inFlight === undefined || ctEqual(peer.inFlight.digest, message.attempt_digest)) {
        peer.inFlight = undefined;
      }
    } else if (lineage.counter === n + 1n) {
      if (!verifyChainMac(lineage.rs, RECONCILE_REQUEST_MAC, transcript, message.successor_mac)) {
        return undefined;
      }
    } else {
      return undefined;
    }
    const m = lineage.counter;
    return encodeMessage({
      type: 'session_rebind_reconciled',
      client_nonce: message.client_nonce,
      rebind_counter: Number(m),
      mac: chainMac(lineage.rs, RECONCILE_RESPONSE_MAC, reconcileResponseTranscript(transcript, m)),
    });
  }

  // --------------------------------------------------------------------------- §9.10 join

  private onJoin(
    peerId: string,
    message: Extract<ClientMessage, { type: 'session_rebind_join' }>,
    via: Candidate | undefined,
  ): string | undefined {
    const routingNonce = via?.routingNonce;
    if (via === undefined || routingNonce === undefined) return undefined;
    if (this.closedCandidates.has(via.id)) return undefined;
    this.openCandidates.add(via.id);
    const established = this.established(peerId, message);
    if (established === undefined) return undefined;
    const { peer, lineage } = established;
    // An attempt still held refuses the join until the daemon's sweep retires it.
    if (peer.inFlight !== undefined) return undefined;
    const m = BigInt(message.rebind_counter);
    if (m !== lineage.counter) return undefined;
    const transcript = joinRequestTranscript(
      { sessionId: message.session_id, browserNodeId: peerId, daemonId: this.config.daemonId },
      lineage.lineage,
      m,
      routingNonce,
    );
    if (!verifyChainMac(lineage.rs, JOIN_REQUEST_MAC, transcript, message.mac)) return undefined;
    return encodeMessage({
      type: 'session_rebind_joined',
      rebind_counter: Number(m),
      mac: chainMac(lineage.rs, JOIN_RESPONSE_MAC, joinResponseTranscript(transcript)),
    });
  }

  // -------------------------------------------------------------------------- §11 renewal

  private onRenew(
    peerId: string,
    message: Extract<ClientMessage, { type: 'session_renew' }>,
  ): string | undefined {
    const established = this.established(peerId, message);
    if (established === undefined) return undefined;
    const { lineage } = established;
    const { config } = this;
    const ids = { sessionId: message.session_id, browserNodeId: peerId, daemonId: config.daemonId };
    const intent = renewalIntent(ids, lineage.lineage, message.client_nonce);
    const proof = renewalDelegationProof(
      intent,
      message.session_token,
      canonicalCertificateJson(message.delegation_certificate),
    );
    const request = renewalRequestTranscript(
      proof,
      message.delegation_signature,
      BigInt(message.rebind_counter),
    );
    if (!verifyChainMac(lineage.rs, RENEWAL_REQUEST_MAC, request, message.mac)) return undefined;
    if (BigInt(message.rebind_counter) !== lineage.counter) return undefined;
    const answer = (accepted: boolean, expiresAtMs: number, generationBase: bigint): string =>
      encodeMessage({
        type: 'session_renewed',
        client_nonce: message.client_nonce,
        rebind_counter: Number(lineage.counter),
        accepted,
        expires_at_ms: expiresAtMs,
        generation_base: Number(generationBase),
        mac: chainMac(
          lineage.rs,
          RENEWAL_RESPONSE_MAC,
          renewalResponseTranscript(request, accepted, expiresAtMs, generationBase),
        ),
      });
    try {
      if ((config.controlLinkFresh ?? (() => true))() === false) refuse('control link stale');
      const now = config.now();
      const capability = verifyCapability(message.session_token, {
        serverPublicKey: config.serverPublicKey,
        now,
        daemonId: config.daemonId,
        sessionId: message.session_id,
        userId: lineage.userId,
        delegationId: lineage.delegationId,
        browserNodeId: peerId,
      });
      checkCapabilityCommitments(
        capability,
        renewalCommitment(intent),
        identityCommitment(config.identity.mldsa.publicKey, config.identity.p256Public),
      );
      const delegatePublic = verifyDelegationCertificate(
        message.delegation_certificate,
        config.enrollment,
        { userId: lineage.userId, delegationId: lineage.delegationId },
        now,
      );
      if (
        !mlDsaVerify(delegatePublic, proof, message.delegation_signature, CTX.sessionDelegation)
      ) {
        refuse('renewal delegation signature');
      }
      if (capability.e > lineage.lastCapabilityExpiry) {
        lineage.expiresAtMs = Math.min(capability.e, message.delegation_certificate.expiresAt);
        lineage.generationBase = lineage.counter;
        lineage.lastCapabilityExpiry = capability.e;
        lineage.lastCapability = message.session_token;
      }
      return answer(true, lineage.expiresAtMs, lineage.generationBase);
    } catch (error) {
      if (!(error instanceof SpecError)) throw error;
      return answer(false, 0, 0n);
    }
  }

  // -------------------------------------------------------------------------- §8 upgrade

  /** Leg 2: a challenge for the attachment that sent `webtransport_upgrade_init`. */
  challenge(attachment: string, initText: string): string | undefined {
    let message: ClientMessage;
    try {
      message = parseClientMessage(initText);
    } catch (error) {
      if (!(error instanceof SpecError)) throw error;
      return undefined;
    }
    if (message.type !== 'webtransport_upgrade_init') return undefined;
    const peer = this.peers.get(message.browser_node_id);
    return this.issueChallenge(
      attachment,
      message.browser_node_id,
      peer?.sessionId,
      peer?.lineage?.counter,
    );
  }

  /** Leg 2's record, owned by the peer's session and generation `counter`. */
  private issueChallenge(
    attachment: string,
    peerId: string,
    sessionId: string | undefined,
    counter: bigint | undefined,
  ): string {
    const nonceHex = hex(this.random(32));
    const tempPeerId = `wt-pending-${this.nextTempPeer}`;
    this.nextTempPeer += 1n;
    this.challenges.set(attachment, {
      nonceHex,
      tempPeerId,
      issuedAt: this.config.now(),
      peerId,
      sessionId,
      counter,
    });
    return encodeMessage({
      type: 'webtransport_upgrade_challenge',
      nonce_hex: nonceHex,
      temp_peer_id: tempPeerId,
    });
  }

  /**
   * §8 on a direct rebind carrier: the challenge sent unprompted behind `session_rebound`,
   * bound to the successor generation. A second call keeps the first challenge.
   */
  successorChallenge(attachment: string, peerId: string): string | undefined {
    const peer = this.peers.get(peerId);
    const lineage = peer?.lineage;
    if (peer?.inFlight === undefined || lineage === undefined) return undefined;
    if (this.challenges.has(attachment)) return undefined;
    return this.issueChallenge(attachment, peerId, peer.sessionId, lineage.counter + 1n);
  }

  /** Leg 4: the ack bytes, or `undefined` for a rejection. */
  upgrade(attachment: string, proofText: string): Uint8Array | undefined {
    let message: ClientMessage;
    try {
      message = parseClientMessage(proofText);
    } catch (error) {
      if (!(error instanceof SpecError)) throw error;
      return undefined;
    }
    if (message.type !== 'webtransport_upgrade_proof') return undefined;
    const challenge = this.challenges.get(attachment);
    if (challenge === undefined) return undefined;
    if (this.config.now() - challenge.issuedAt > CHALLENGE_LIFETIME_MS) {
      this.challenges.delete(attachment);
      return undefined;
    }
    const peer = this.peers.get(challenge.peerId);
    const lineage = peer?.lineage;
    if (peer === undefined || !peer.authenticated || lineage === undefined) return undefined;
    if (peer.sessionId !== challenge.sessionId || lineage.counter !== challenge.counter) {
      this.challenges.delete(attachment);
      return undefined;
    }
    this.challenges.delete(attachment);
    const expected = upgradeProof(
      lineage.directUpgradeSecret,
      upgradePayload(
        challenge.nonceHex,
        peer.sessionId ?? '',
        challenge.peerId,
        this.config.daemonId,
        challenge.tempPeerId,
      ),
    );
    const offered = unb64Hex(message.proof_hex);
    return offered !== undefined && ctEqual(expected, offered) ? UPGRADE_ACK.slice() : undefined;
  }
}

function unb64Hex(text: string): Uint8Array | undefined {
  if (!/^[0-9a-f]{128}$/.test(text)) return undefined;
  const out = new Uint8Array(64);
  for (let index = 0; index < 64; index += 1) {
    out[index] = Number.parseInt(text.slice(index * 2, index * 2 + 2), 16);
  }
  return out;
}
