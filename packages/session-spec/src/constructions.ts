/** The pure constructions of §6, §8, §9 and §11: transcripts, digests, MACs and key schedules. */

import { ascii, concat, refuse, u8, u32be, u64be, utf8 } from './bytes';
import { MLDSA_SIG, MLKEM_CT, MLKEM_EK } from './identity';
import type { Checkpoint } from './noise';
import {
  bindMsg1,
  chainMac,
  domainHash,
  Expand,
  Extract,
  HMAC,
  MSG1_TAG_GENESIS,
  MSG1_TAG_REBIND,
  SHA512,
  transcript,
} from './primitives';

function nonEmpty(value: string, name: string): Uint8Array {
  const bytes = utf8(value);
  if (bytes.length === 0) refuse(`${name} empty`);
  return bytes;
}

function exact(bytes: Uint8Array, length: number, name: string): Uint8Array {
  if (bytes.length !== length) refuse(`${name} length`);
  return bytes;
}

// -------------------------------------------------------------------------- genesis (§6)

/** §6.2 request preamble `P`. */
export function genesisRequestPreamble(
  token: string,
  sessionId: string,
  browserNodeId: string,
  daemonId: string,
  clientNonce: Uint8Array,
  ek: Uint8Array,
): Uint8Array {
  return transcript(
    'merkur-session/request',
    domainHash('merkur-session/token-digest', ascii(token)),
    nonEmpty(sessionId, 'session_id'),
    nonEmpty(browserNodeId, 'browser_node_id'),
    nonEmpty(daemonId, 'daemon_id'),
    exact(clientNonce, 32, 'client_nonce'),
    exact(ek, MLKEM_EK, 'ek'),
  );
}

/** §6.3 prologue; `digest` is `SHA512(P)` or `SHA512(Pr)`. */
export function derivePrologue(
  sessionId: string,
  daemonId: string,
  digest: Uint8Array,
): Uint8Array {
  const session = utf8(sessionId);
  const daemon = utf8(daemonId);
  return concat(
    ascii('merkur-transport-pq'),
    u64be(session.length),
    session,
    u64be(daemon.length),
    daemon,
    exact(digest, 64, 'prologue digest'),
  );
}

/** §6.5 step 2: `R`. */
export function bindGenesisMsg1(preamble: Uint8Array, msg1: Uint8Array): Uint8Array {
  return bindMsg1(preamble, MSG1_TAG_GENESIS, msg1);
}

/** §6.5 step 3: the delegate proof. */
export function delegationProof(
  boundRequest: Uint8Array,
  canonicalCertificateJson: string,
): Uint8Array {
  return concat(
    ascii('merkur-session-delegation-proof\0'),
    u64be(boundRequest.length),
    boundRequest,
    SHA512(utf8(canonicalCertificateJson)),
  );
}

/** §6.5 step 5: `A`. */
export function authorizationDigest(
  proof: Uint8Array,
  delegationSignature: Uint8Array,
): Uint8Array {
  return SHA512(
    concat(
      ascii('merkur-session-delegation-authorization\0'),
      u64be(proof.length),
      proof,
      SHA512(delegationSignature),
    ),
  );
}

/** §6.7 response transcript `S`. */
export function genesisResponseTranscript(
  boundRequest: Uint8Array,
  authorization: Uint8Array,
  daemonNonce: Uint8Array,
  ct: Uint8Array,
  nextExpectedInputSeq: number,
  msg2: Uint8Array,
): Uint8Array {
  if (msg2.length === 0) refuse('msg2 empty');
  return transcript(
    'merkur-session/response',
    domainHash('merkur-session/request-digest', boundRequest),
    exact(authorization, 64, 'A'),
    exact(daemonNonce, 32, 'daemon_nonce'),
    exact(ct, MLKEM_CT, 'ct'),
    u32be(nextExpectedInputSeq),
    msg2,
  );
}

function expandSessionSecrets(prk: Uint8Array): Uint8Array {
  return concat(
    Expand(prk, ascii('merkur-session/noise-psk'), 32),
    Expand(prk, ascii('merkur-session/direct-upgrade'), 32),
    Expand(prk, ascii('merkur-session/rebind'), 64),
  );
}

/** §6.9: `B` (128 bytes). */
export function genesisCombiner(
  response: Uint8Array,
  daemonSignature: Uint8Array,
  ss: Uint8Array,
): Uint8Array {
  exact(daemonSignature, MLDSA_SIG, 'daemon_signature');
  const salt = SHA512(
    concat(
      ascii('merkur-session/kdf-salt'),
      u8(0),
      u64be(response.length),
      response,
      u64be(MLDSA_SIG),
      daemonSignature,
    ),
  );
  return expandSessionSecrets(Extract(salt, exact(ss, 32, 'ss')));
}

export interface SessionSecrets {
  readonly noisePsk: Uint8Array;
  readonly directUpgradeSecret: Uint8Array;
  readonly chainingSecret: Uint8Array;
}

/** §6.10 checkpoint binding (also §9.6 with `S := Sr`, `B := B'`). */
export function bindCheckpoint(
  response: Uint8Array,
  combined: Uint8Array,
  checkpoint: Checkpoint,
): SessionSecrets {
  exact(combined, 128, 'B');
  const salt2 = SHA512(
    concat(
      ascii('merkur-session/secondary-salt\0'),
      checkpoint.hash,
      u64be(response.length),
      response,
    ),
  );
  const ikm2 = concat(combined.subarray(32, 128), checkpoint.c1, checkpoint.c2);
  const prk2 = Extract(salt2, ikm2);
  return {
    noisePsk: combined.slice(0, 32),
    directUpgradeSecret: Expand(prk2, ascii('merkur-session/hybrid-direct-upgrade'), 32),
    chainingSecret: Expand(prk2, ascii('merkur-session/hybrid-rebind-secret'), 64),
  };
}

/** §6.11 lineage digest. */
export function lineageDigest(response: Uint8Array): Uint8Array {
  return domainHash('merkur-rebind/lineage', response);
}

/** §6.11 `F(attempt, msg3)`. */
export function finalTranscript(attempt: Uint8Array, msg3: Uint8Array): Uint8Array {
  return transcript('merkur-rebind-final', exact(attempt, 64, 'attempt'), msg3);
}

export const FINAL_MAC = 'merkur-rebind-final/mac\0';

export function finalMac(
  chainingSecret: Uint8Array,
  attempt: Uint8Array,
  msg3: Uint8Array,
): Uint8Array {
  return chainMac(chainingSecret, FINAL_MAC, finalTranscript(attempt, msg3));
}

// ------------------------------------------------------------------------- upgrade (§8)

export function upgradePayload(
  nonceHex: string,
  sessionId: string,
  browserNodeId: string,
  daemonId: string,
  tempPeerId: string,
): string {
  return [
    'merkur-webtransport-upgrade-proof',
    nonceHex,
    sessionId,
    browserNodeId,
    daemonId,
    tempPeerId,
  ].join('\n');
}

export function upgradeProof(directUpgradeSecret: Uint8Array, payload: string): Uint8Array {
  return HMAC(exact(directUpgradeSecret, 32, 'direct_upgrade_secret'), ascii(payload));
}

// -------------------------------------------------------------------------- rebind (§9)

export interface RebindIds {
  readonly sessionId: string;
  readonly browserNodeId: string;
  readonly daemonId: string;
}

/** §9.2 `Pr`. */
export function rebindRequestPreamble(
  ids: RebindIds,
  counter: bigint,
  lineage: Uint8Array,
  clientNonce: Uint8Array,
  ek: Uint8Array,
  attempt: bigint,
): Uint8Array {
  return transcript(
    'merkur-rebind/request',
    nonEmpty(ids.sessionId, 'session_id'),
    nonEmpty(ids.browserNodeId, 'browser_node_id'),
    nonEmpty(ids.daemonId, 'daemon_id'),
    u64be(counter),
    exact(lineage, 64, 'lineage'),
    exact(clientNonce, 32, 'client_nonce'),
    exact(ek, MLKEM_EK, 'ek'),
    u64be(attempt),
  );
}

export function bindRebindMsg1(preamble: Uint8Array, msg1: Uint8Array): Uint8Array {
  return bindMsg1(preamble, MSG1_TAG_REBIND, msg1);
}

export const REBIND_REQUEST_MAC = 'merkur-rebind/request-mac\0';
export const REBIND_RESPONSE_MAC = 'merkur-rebind/response-mac\0';
export const REBIND_REFUSAL_MAC = 'merkur-rebind-refusal-mac\0';

export function attemptDigest(boundRebindRequest: Uint8Array): Uint8Array {
  return domainHash('merkur-rebind/request-digest', boundRebindRequest);
}

/** §9.4 `Sr`. */
export function rebindResponseTranscript(
  attempt: Uint8Array,
  daemonNonce: Uint8Array,
  ct: Uint8Array,
  nextExpectedInputSeq: number,
): Uint8Array {
  return transcript(
    'merkur-rebind/response',
    exact(attempt, 64, 'attempt_digest'),
    exact(daemonNonce, 32, 'daemon_nonce'),
    exact(ct, MLKEM_CT, 'ct'),
    u32be(nextExpectedInputSeq),
  );
}

/** §9.4 `Ans`. */
export function rebindAnswerTranscript(response: Uint8Array, msg2: Uint8Array): Uint8Array {
  return transcript('merkur-rebind/answer', response, msg2);
}

/** §9.5 refusal transcript: plain concatenation. */
export function refusalTranscript(attempt: Uint8Array, reason: string): Uint8Array {
  return concat(exact(attempt, 64, 'attempt_digest'), ascii(reason));
}

export const REFUSAL_REASON = /^[a-z0-9_:]{1,96}$/;

/** §9.6 `B'`. */
export function rebindCombiner(
  response: Uint8Array,
  chainingSecret: Uint8Array,
  ss: Uint8Array,
): Uint8Array {
  const salt = SHA512(
    concat(ascii('merkur-rebind/kdf-salt'), u8(0), u64be(response.length), response),
  );
  return expandSessionSecrets(
    Extract(salt, concat(exact(chainingSecret, 64, 'RS'), exact(ss, 32, 'ss'))),
  );
}

export const RECONCILE_REQUEST_MAC = 'merkur-rebind-reconcile/request-mac\0';
export const RECONCILE_RESPONSE_MAC = 'merkur-rebind-reconcile/response-mac\0';

/** §9.9 `Q`. */
export function reconcileRequestTranscript(
  ids: RebindIds,
  lineage: Uint8Array,
  counter: bigint,
  attempt: Uint8Array,
  nonce: Uint8Array,
): Uint8Array {
  return transcript(
    'merkur-rebind-reconcile/request',
    nonEmpty(ids.sessionId, 'session_id'),
    nonEmpty(ids.browserNodeId, 'browser_node_id'),
    nonEmpty(ids.daemonId, 'daemon_id'),
    exact(lineage, 64, 'lineage'),
    u64be(counter),
    exact(attempt, 64, 'attempt_digest'),
    exact(nonce, 32, 'nonce'),
  );
}

/** §9.9 `Z`. */
export function reconcileResponseTranscript(request: Uint8Array, counter: bigint): Uint8Array {
  return transcript('merkur-rebind-reconcile/response', SHA512(request), u64be(counter));
}

export const JOIN_REQUEST_MAC = 'merkur-rebind-join/request-mac\0';
export const JOIN_RESPONSE_MAC = 'merkur-rebind-join/response-mac\0';

/** §9.10 `J`: `nonce` is the edge candidate's routing nonce. */
export function joinRequestTranscript(
  ids: RebindIds,
  lineage: Uint8Array,
  counter: bigint,
  nonce: Uint8Array,
): Uint8Array {
  return transcript(
    'merkur-rebind-join/request',
    nonEmpty(ids.sessionId, 'session_id'),
    nonEmpty(ids.browserNodeId, 'browser_node_id'),
    nonEmpty(ids.daemonId, 'daemon_id'),
    exact(lineage, 64, 'lineage'),
    u64be(counter),
    exact(nonce, 32, 'nonce'),
  );
}

/** §9.10 `W`. */
export function joinResponseTranscript(request: Uint8Array): Uint8Array {
  return transcript('merkur-rebind-join/response', SHA512(request));
}

// ------------------------------------------------------------------------- renewal (§11)

export const RENEWAL_REQUEST_MAC = 'merkur-session-renewal/request-mac\0';
export const RENEWAL_RESPONSE_MAC = 'merkur-session-renewal/response-mac\0';

export function renewalIntent(ids: RebindIds, lineage: Uint8Array, nonce: Uint8Array): Uint8Array {
  return transcript(
    'merkur-session-renewal/intent',
    nonEmpty(ids.sessionId, 'session_id'),
    nonEmpty(ids.browserNodeId, 'browser_node_id'),
    nonEmpty(ids.daemonId, 'daemon_id'),
    exact(lineage, 64, 'lineage'),
    exact(nonce, 32, 'nonce'),
  );
}

export function renewalCommitment(intent: Uint8Array): Uint8Array {
  return SHA512(concat(ascii('merkur-session-renewal/commitment\0'), intent));
}

export function renewalDelegationProof(
  intent: Uint8Array,
  token: string,
  canonicalCertificateJson: string,
): Uint8Array {
  return transcript(
    'merkur-session-renewal/delegation',
    intent,
    ascii(token),
    SHA512(utf8(canonicalCertificateJson)),
  );
}

export function renewalRequestTranscript(
  proof: Uint8Array,
  signature: Uint8Array,
  counter: bigint,
): Uint8Array {
  return transcript(
    'merkur-session-renewal/request',
    proof,
    exact(signature, MLDSA_SIG, 'renewal signature'),
    u64be(counter),
  );
}

export function renewalResponseTranscript(
  request: Uint8Array,
  accepted: boolean,
  expiresAtMs: number | bigint,
  generationBase: number | bigint,
): Uint8Array {
  return transcript(
    'merkur-session-renewal/response',
    SHA512(request),
    u8(accepted ? 1 : 0),
    u64be(expiresAtMs),
    u64be(generationBase),
  );
}
