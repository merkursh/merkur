/** The client side: §6 genesis (§12.3), §9 rebind keeper (C1–C7, §12.6), §11 renewal, §8 proof. */

import { b64, ctEqual, refuse, SpecError } from './bytes';
import {
  attemptDigest,
  authorizationDigest,
  bindCheckpoint,
  bindGenesisMsg1,
  bindRebindMsg1,
  delegationProof,
  derivePrologue,
  finalMac,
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
  REFUSAL_REASON,
  RENEWAL_REQUEST_MAC,
  RENEWAL_RESPONSE_MAC,
  type RebindIds,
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
  compositeVerify,
  identityCommitment,
  type KemKeyPair,
  kemDecapsulate,
  kemKeygen,
  mlDsaSign,
  mlDsaVerify,
  rootKeyCommitment,
} from './identity';
import { NoiseHandshake, type NoiseKeys } from './noise';
import { chainMac, randomBytes, SHA512, verifyChainMac } from './primitives';
import {
  canonicalCertificateJson,
  type DaemonBindingPayload,
  type DelegationCertificate,
  verifyDaemonBinding,
} from './records';
import { type DaemonMessage, encodeMessage, parseDaemonMessage } from './signaling';
import { NoiseTransport } from './transport';

export interface ClientGenesisConfig {
  readonly token: string;
  readonly sessionId: string;
  readonly browserNodeId: string;
  readonly daemonId: string;
  readonly daemonMldsaPublic: Uint8Array;
  readonly daemonP256Public: Uint8Array;
  readonly binding: DaemonBindingPayload;
  readonly bindingSignature: Uint8Array;
  readonly rootPublicKey: Uint8Array;
  readonly clientNonce: Uint8Array;
  readonly kem: KemKeyPair;
  readonly certificate: DelegationCertificate;
  readonly delegateSecretKey: Uint8Array;
  readonly delegatePublicKey: Uint8Array;
  readonly staticPrivate?: Uint8Array;
}

/** §11: the intent `I`, the commitment `q` the server signs into the new capability, the nonce. */
export interface RenewalIntent {
  readonly intent: Uint8Array;
  readonly q: Uint8Array;
  readonly nonce: Uint8Array;
}

/** §12.3 outcome: `drop` keeps waiting (steps 1–3), `fail` ends the attempt (steps 4–7). */
export type ReadyOutcome =
  | { readonly outcome: 'drop'; readonly why: string }
  | { readonly outcome: 'fail'; readonly why: string }
  | { readonly outcome: 'ok'; readonly noiseFinal: string; readonly session: ClientSession };

export class GenesisClient {
  private readonly noise: NoiseHandshake;
  private readonly bound: Uint8Array;
  private readonly authorization: Uint8Array;
  private used = false;
  readonly flight: string;
  readonly preamble: Uint8Array;
  readonly msg1: Uint8Array;

  constructor(private readonly config: ClientGenesisConfig) {
    // §6.1: the root binding for exactly this daemon and its recomputed `k`.
    const k = identityCommitment(config.daemonMldsaPublic, config.daemonP256Public);
    const { binding } = config;
    if (
      binding.daemonId !== config.daemonId ||
      binding.daemonIdentityKeyCommitment !== b64(k) ||
      binding.rootKeyCommitment !== b64(rootKeyCommitment(config.rootPublicKey)) ||
      binding.userId !== config.certificate.userId ||
      !verifyDaemonBinding(binding, config.bindingSignature, config.rootPublicKey)
    ) {
      refuse('daemon binding');
    }
    this.preamble = genesisRequestPreamble(
      config.token,
      config.sessionId,
      config.browserNodeId,
      config.daemonId,
      config.clientNonce,
      config.kem.ek,
    );
    this.noise = new NoiseHandshake({
      role: 'initiator',
      staticPrivate: config.staticPrivate ?? randomBytes(32),
      prologue: derivePrologue(config.sessionId, config.daemonId, SHA512(this.preamble)),
    });
    this.msg1 = this.noise.writeMessage();
    this.bound = bindGenesisMsg1(this.preamble, this.msg1);
    const proof = delegationProof(this.bound, canonicalCertificateJson(config.certificate));
    const signature = mlDsaSign(
      config.delegateSecretKey,
      proof,
      CTX.sessionDelegation,
      randomBytes(32),
    );
    if (!mlDsaVerify(config.delegatePublicKey, proof, signature, CTX.sessionDelegation)) {
      refuse('own delegation signature');
    }
    this.authorization = authorizationDigest(proof, signature);
    this.flight = encodeMessage({
      type: 'session_auth',
      session_token: config.token,
      session_id: config.sessionId,
      client_nonce: config.clientNonce,
      encapsulation_key: config.kem.ek,
      delegation_certificate: config.certificate,
      delegation_signature: signature,
      noise_msg1: this.msg1,
    });
  }

  get boundRequest(): Uint8Array {
    return this.bound.slice();
  }

  onSessionReady(text: string): ReadyOutcome {
    if (this.used) return { outcome: 'fail', why: 'attempt spent' };
    let message: DaemonMessage;
    let response: Uint8Array;
    try {
      message = parseDaemonMessage(text);
      if (message.type !== 'session_ready') refuse('not session_ready');
      response = genesisResponseTranscript(
        this.bound,
        this.authorization,
        message.daemon_nonce,
        message.ciphertext,
        message.next_expected_input_seq,
        message.noise_msg2,
      );
      if (
        !compositeVerify(
          this.config.daemonMldsaPublic,
          this.config.daemonP256Public,
          CTX.sessionReady,
          response,
          { mldsa: message.daemon_signature, p256: message.p256_signature },
        )
      ) {
        refuse('daemon signature');
      }
    } catch (error) {
      if (!(error instanceof SpecError)) throw error;
      return { outcome: 'drop', why: error.code };
    }
    this.used = true;
    try {
      const ss = kemDecapsulate(message.ciphertext, this.config.kem.dk);
      const combined = genesisCombiner(response, message.daemon_signature, ss);
      const payload = this.noise.readMessage(message.noise_msg2);
      if (payload.length !== 0) refuse('msg2 payload');
      const secrets = bindCheckpoint(response, combined, this.noise.checkpoint);
      const lineage = lineageDigest(response);
      this.noise.installPsk(secrets.noisePsk);
      const msg3 = this.noise.writeMessage();
      const keys = this.noise.finish();
      const session = new ClientSession(
        {
          sessionId: this.config.sessionId,
          browserNodeId: this.config.browserNodeId,
          daemonId: this.config.daemonId,
        },
        secrets,
        lineage,
        keys,
      );
      const noiseFinal = encodeMessage({
        type: 'noise_final',
        data: msg3,
        mac: finalMac(secrets.chainingSecret, lineage, msg3),
      });
      return { outcome: 'ok', noiseFinal, session };
    } catch (error) {
      if (!(error instanceof SpecError)) throw error;
      return { outcome: 'fail', why: error.code };
    }
  }
}

interface Attempt {
  readonly number: bigint;
  readonly counter: bigint;
  readonly preamble: Uint8Array;
  readonly bound: Uint8Array;
  readonly digest: Uint8Array;
  readonly kem: KemKeyPair;
  readonly noise: NoiseHandshake;
  readonly flight: string;
  answered: boolean;
}

interface Tentative {
  readonly secrets: SessionSecrets;
  readonly counter: bigint;
  readonly digest: Uint8Array;
  readonly keys: NoiseKeys;
  finalSent: boolean;
}

interface ReconcileQuery {
  readonly transcript: Uint8Array;
  readonly nonce: Uint8Array;
  readonly digest: Uint8Array;
  readonly counter: bigint;
}

export type ReconcileOutcome = 'promoted' | 'cancelled' | 'ignored';

/** An established client session: the keeper of §9.1 plus the installed transport. */
export class ClientSession {
  transport: NoiseTransport;
  keys: NoiseKeys;
  directUpgradeSecret: Uint8Array;
  private chainingSecret: Uint8Array;
  private counterValue = 0n;
  private attempts = 0n;
  private attempt: Attempt | undefined;
  private tentative: Tentative | undefined;
  private query: ReconcileQuery | undefined;
  private join:
    | { readonly transcript: Uint8Array; readonly counter: bigint; readonly nonce: Uint8Array }
    | undefined;
  private renewal: { readonly request: Uint8Array; readonly nonce: Uint8Array } | undefined;

  constructor(
    readonly ids: RebindIds,
    secrets: SessionSecrets,
    readonly lineage: Uint8Array,
    keys: NoiseKeys,
  ) {
    this.chainingSecret = secrets.chainingSecret;
    this.directUpgradeSecret = secrets.directUpgradeSecret;
    this.keys = keys;
    this.transport = new NoiseTransport('initiator', keys);
  }

  get counter(): bigint {
    return this.counterValue;
  }

  get hasTentative(): boolean {
    return this.tentative !== undefined;
  }

  /** Test-only view of the chaining secret, to compare against the daemon. */
  get chainingSecretForTest(): Uint8Array {
    return this.chainingSecret.slice();
  }

  // ------------------------------------------------------------------- rebind (§9.2, §9.3)

  /** Builds flight 1 of a new attempt (C7). `clientNonce` is the candidate's routing nonce. */
  startRebind(
    clientNonce: Uint8Array,
    kemSeed: Uint8Array = randomBytes(64),
    staticPrivate: Uint8Array = randomBytes(32),
  ): string {
    if (this.tentative?.finalSent) refuse('reconcile the tentative successor first');
    this.attempts += 1n;
    const kem = kemKeygen(kemSeed);
    const preamble = rebindRequestPreamble(
      this.ids,
      this.counterValue,
      this.lineage,
      clientNonce,
      kem.ek,
      this.attempts,
    );
    const noise = new NoiseHandshake({
      role: 'initiator',
      staticPrivate,
      prologue: derivePrologue(this.ids.sessionId, this.ids.daemonId, SHA512(preamble)),
    });
    const msg1 = noise.writeMessage();
    const bound = bindRebindMsg1(preamble, msg1);
    const flight = encodeMessage({
      type: 'session_rebind',
      session_id: this.ids.sessionId,
      browser_node_id: this.ids.browserNodeId,
      rebind_counter: Number(this.counterValue),
      attempt: Number(this.attempts),
      client_nonce: clientNonce,
      encapsulation_key: kem.ek,
      mac: chainMac(this.chainingSecret, REBIND_REQUEST_MAC, bound),
      noise_msg1: msg1,
    });
    this.attempt = {
      number: this.attempts,
      counter: this.counterValue,
      preamble,
      bound,
      digest: attemptDigest(bound),
      kem,
      noise,
      flight,
      answered: false,
    };
    return flight;
  }

  /** C7: a retransmission resends the identical bytes. */
  retransmitRebind(): string {
    if (this.attempt === undefined) refuse('no attempt');
    return this.attempt.flight;
  }

  /**
   * §12.6 step 1. Returns `[rebind_final, session_rebind_reconcile]` on success, `undefined` when
   * the answer is dropped (attempt unchanged) or abandoned.
   */
  onSessionRebound(text: string): readonly [string, string] | undefined {
    const attempt = this.attempt;
    if (attempt === undefined || attempt.answered) return undefined;
    let message: DaemonMessage;
    let response: Uint8Array;
    try {
      message = parseDaemonMessage(text);
      if (message.type !== 'session_rebound') return undefined;
      response = rebindResponseTranscript(
        attempt.digest,
        message.daemon_nonce,
        message.ciphertext,
        message.next_expected_input_seq,
      );
      const answer = rebindAnswerTranscript(response, message.noise_msg2);
      if (!verifyChainMac(this.chainingSecret, REBIND_RESPONSE_MAC, answer, message.mac)) {
        return undefined;
      }
    } catch (error) {
      if (!(error instanceof SpecError)) throw error;
      return undefined;
    }
    attempt.answered = true;
    try {
      const payload = attempt.noise.readMessage(message.noise_msg2);
      if (payload.length !== 0) refuse('msg2 payload');
      const ss = kemDecapsulate(message.ciphertext, attempt.kem.dk);
      const combined = rebindCombiner(response, this.chainingSecret, ss);
      const secrets = bindCheckpoint(response, combined, attempt.noise.checkpoint);
      attempt.noise.installPsk(secrets.noisePsk);
      const msg3 = attempt.noise.writeMessage();
      const keys = attempt.noise.finish();
      this.tentative = {
        secrets,
        counter: attempt.counter + 1n,
        digest: attempt.digest,
        keys,
        finalSent: true,
      };
      const final = encodeMessage({
        type: 'rebind_final',
        data: msg3,
        mac: finalMac(secrets.chainingSecret, attempt.digest, msg3),
      });
      return [final, this.reconcileQuery()];
    } catch (error) {
      if (!(error instanceof SpecError)) throw error;
      this.tentative = undefined;
      this.attempt = undefined;
      return undefined;
    }
  }

  /** §12.6 step 2. Returns the authenticated reason, or `undefined` to ignore. */
  onRebindRefused(text: string): string | undefined {
    const attempt = this.attempt;
    if (attempt === undefined) return undefined;
    try {
      const message = parseDaemonMessage(text);
      if (message.type !== 'session_rebind_refused') return undefined;
      if (!REFUSAL_REASON.test(message.reason)) return undefined;
      const transcript = refusalTranscript(attempt.digest, message.reason);
      if (!verifyChainMac(this.chainingSecret, REBIND_REFUSAL_MAC, transcript, message.mac)) {
        return undefined;
      }
      return message.reason;
    } catch (error) {
      if (!(error instanceof SpecError)) throw error;
      return undefined;
    }
  }

  /** §9.9 query for the tentative successor. */
  reconcileQuery(nonce: Uint8Array = randomBytes(32)): string {
    const tentative = this.tentative;
    if (tentative === undefined) refuse('no tentative successor');
    const transcript = reconcileRequestTranscript(
      this.ids,
      this.lineage,
      this.counterValue,
      tentative.digest,
      nonce,
    );
    this.query = { transcript, nonce, digest: tentative.digest, counter: this.counterValue };
    return encodeMessage({
      type: 'session_rebind_reconcile',
      session_id: this.ids.sessionId,
      browser_node_id: this.ids.browserNodeId,
      rebind_counter: Number(this.counterValue),
      client_nonce: nonce,
      attempt_digest: tentative.digest,
      mac: chainMac(this.chainingSecret, RECONCILE_REQUEST_MAC, transcript),
      successor_mac: chainMac(tentative.secrets.chainingSecret, RECONCILE_REQUEST_MAC, transcript),
    });
  }

  /** §12.6 step 3, C4 and C5. */
  onReconciled(text: string): ReconcileOutcome {
    const query = this.query;
    const tentative = this.tentative;
    if (query === undefined || tentative === undefined) return 'ignored';
    try {
      const message = parseDaemonMessage(text);
      if (message.type !== 'session_rebind_reconciled') return 'ignored';
      if (!ctEqual(message.client_nonce, query.nonce)) return 'ignored';
      if (!ctEqual(query.digest, tentative.digest)) return 'ignored';
      const m = BigInt(message.rebind_counter);
      const z = reconcileResponseTranscript(query.transcript, m);
      if (m === query.counter + 1n) {
        if (
          !verifyChainMac(tentative.secrets.chainingSecret, RECONCILE_RESPONSE_MAC, z, message.mac)
        ) {
          return 'ignored';
        }
        this.chainingSecret = tentative.secrets.chainingSecret;
        this.directUpgradeSecret = tentative.secrets.directUpgradeSecret;
        this.counterValue = tentative.counter;
        this.attempts = 0n;
        this.keys = tentative.keys;
        this.transport = new NoiseTransport('initiator', tentative.keys);
        this.tentative = undefined;
        this.attempt = undefined;
        this.query = undefined;
        return 'promoted';
      }
      if (m === query.counter) {
        if (!verifyChainMac(this.chainingSecret, RECONCILE_RESPONSE_MAC, z, message.mac)) {
          return 'ignored';
        }
        this.tentative = undefined;
        this.query = undefined;
        return 'cancelled';
      }
      return 'ignored';
    } catch (error) {
      if (!(error instanceof SpecError)) throw error;
      return 'ignored';
    }
  }

  // ------------------------------------------------------------------------ renewal (§11)

  /** Returns the intent `I` and the commitment `q` the server signs into the new capability. */
  renewalIntent(nonce: Uint8Array = randomBytes(32)): RenewalIntent {
    const intent = renewalIntent(this.ids, this.lineage, nonce);
    return { intent, q: renewalCommitment(intent), nonce };
  }

  renew(
    intent: RenewalIntent,
    token: string,
    certificate: DelegationCertificate,
    delegateSecretKey: Uint8Array,
  ): string {
    const proof = renewalDelegationProof(
      intent.intent,
      token,
      canonicalCertificateJson(certificate),
    );
    const signature = mlDsaSign(delegateSecretKey, proof, CTX.sessionDelegation, randomBytes(32));
    const request = renewalRequestTranscript(proof, signature, this.counterValue);
    this.renewal = { request, nonce: intent.nonce };
    return encodeMessage({
      type: 'session_renew',
      session_id: this.ids.sessionId,
      browser_node_id: this.ids.browserNodeId,
      rebind_counter: Number(this.counterValue),
      client_nonce: intent.nonce,
      session_token: token,
      delegation_certificate: certificate,
      delegation_signature: signature,
      mac: chainMac(this.chainingSecret, RENEWAL_REQUEST_MAC, request),
    });
  }

  onRenewed(
    text: string,
  ):
    | { readonly accepted: boolean; readonly expiresAtMs: number; readonly generationBase: number }
    | undefined {
    const renewal = this.renewal;
    if (renewal === undefined) return undefined;
    try {
      const message = parseDaemonMessage(text);
      if (message.type !== 'session_renewed') return undefined;
      if (!ctEqual(message.client_nonce, renewal.nonce)) return undefined;
      if (!message.accepted && (message.expires_at_ms !== 0 || message.generation_base !== 0)) {
        return undefined;
      }
      const response = renewalResponseTranscript(
        renewal.request,
        message.accepted,
        message.expires_at_ms,
        message.generation_base,
      );
      if (!verifyChainMac(this.chainingSecret, RENEWAL_RESPONSE_MAC, response, message.mac)) {
        return undefined;
      }
      this.renewal = undefined;
      return {
        accepted: message.accepted,
        expiresAtMs: message.expires_at_ms,
        generationBase: message.generation_base,
      };
    } catch (error) {
      if (!(error instanceof SpecError)) throw error;
      return undefined;
    }
  }

  // ------------------------------------------------------------------------- join (§9.10)

  /** Joins the edge candidate with routing nonce `nonce` to the committed generation. */
  joinQuery(nonce: Uint8Array): string {
    const transcript = joinRequestTranscript(this.ids, this.lineage, this.counterValue, nonce);
    this.join = { transcript, counter: this.counterValue, nonce };
    return encodeMessage({
      type: 'session_rebind_join',
      session_id: this.ids.sessionId,
      browser_node_id: this.ids.browserNodeId,
      rebind_counter: Number(this.counterValue),
      mac: chainMac(this.chainingSecret, JOIN_REQUEST_MAC, transcript),
    });
  }

  /**
   * §12.6 step 4: whether the daemon proved the outstanding join, on the candidate with routing
   * nonce `nonce` that carried it.
   */
  onJoined(text: string, nonce: Uint8Array): boolean {
    const join = this.join;
    if (join === undefined || join.counter !== this.counterValue) return false;
    if (!ctEqual(join.nonce, nonce)) return false;
    try {
      const message = parseDaemonMessage(text);
      if (message.type !== 'session_rebind_joined') return false;
      if (BigInt(message.rebind_counter) !== join.counter) return false;
      if (
        !verifyChainMac(
          this.chainingSecret,
          JOIN_RESPONSE_MAC,
          joinResponseTranscript(join.transcript),
          message.mac,
        )
      ) {
        return false;
      }
      this.join = undefined;
      return true;
    } catch (error) {
      if (!(error instanceof SpecError)) throw error;
      return false;
    }
  }

  // ------------------------------------------------------------------------ upgrade (§8)

  /**
   * §8 on a direct rebind carrier: the proof for the challenge behind `session_rebound`, under
   * the tentative successor's upgrade secret.
   */
  onSuccessorChallenge(text: string): string | undefined {
    // A successor is tentative only once its final left, as the Rust's committing stage.
    const tentative = this.tentative;
    if (tentative === undefined) return undefined;
    return this.prove(text, tentative.secrets.directUpgradeSecret);
  }

  upgradeInit(): string {
    return encodeMessage({
      type: 'webtransport_upgrade_init',
      browser_node_id: this.ids.browserNodeId,
    });
  }

  onUpgradeChallenge(text: string): string | undefined {
    return this.prove(text, this.directUpgradeSecret);
  }

  private prove(text: string, secret: Uint8Array): string | undefined {
    try {
      const message = parseDaemonMessage(text);
      if (message.type !== 'webtransport_upgrade_challenge') return undefined;
      const payload = upgradePayload(
        message.nonce_hex,
        this.ids.sessionId,
        this.ids.browserNodeId,
        this.ids.daemonId,
        message.temp_peer_id,
      );
      const proof = upgradeProof(secret, payload);
      let proofHex = '';
      for (const byte of proof) proofHex += byte.toString(16).padStart(2, '0');
      return encodeMessage({ type: 'webtransport_upgrade_proof', proof_hex: proofHex });
    } catch (error) {
      if (!(error instanceof SpecError)) throw error;
      return undefined;
    }
  }
}

export const UPGRADE_ACK = Uint8Array.of(0x14, 0x00, 0x00, 0x00);

export function isUpgradeAck(bytes: Uint8Array): boolean {
  return ctEqual(bytes, UPGRADE_ACK);
}
