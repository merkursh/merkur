/** §4 session capability, §6.4 delegation certificate and daemon binding. */

import { ascii, b64, ctEqual, refuse, unb64, utf8 } from './bytes';
import {
  CTX,
  MLDSA_PK,
  MLDSA_SIG,
  type MlDsaKeyPair,
  mlDsaSign,
  mlDsaVerify,
  rootKeyCommitment,
} from './identity';
import {
  exactKeys,
  type JsonValue,
  jsonInteger,
  jsonObject,
  jsonString,
  parseStrictJson,
} from './json';
import { SHA512 } from './primitives';

const ID = /^[A-Za-z0-9_-]{1,128}$/;
export function isId(value: string): boolean {
  return ID.test(value);
}

// ---------------------------------------------------------------- capability (§4)

export interface CapabilityPayload {
  readonly u: string;
  readonly g: string;
  readonly b: string;
  readonly d: string;
  readonly s: string;
  readonly k: string;
  readonly q: string;
  readonly iat: number;
  readonly e: number;
}

export function capabilityPayloadJson(payload: CapabilityPayload): string {
  const { u, g, b, d, s, k, q, iat, e } = payload;
  return JSON.stringify({ u, g, b, d, s, k, q, iat, e });
}

export function issueCapability(
  payload: CapabilityPayload,
  serverSecretKey: Uint8Array,
  rnd: Uint8Array,
): string {
  const segment = b64(utf8(capabilityPayloadJson(payload)));
  const signature = mlDsaSign(serverSecretKey, ascii(segment), CTX.sessionAuthorization, rnd);
  return `${segment}.${b64(signature)}`;
}

export interface CapabilityExpectation {
  readonly serverPublicKey: Uint8Array;
  readonly now: number;
  readonly daemonId: string;
  readonly sessionId: string;
  readonly userId: string;
  readonly delegationId: string;
  readonly browserNodeId: string;
}

export const CAPABILITY_MAX_LIFETIME_MS = 300_000;
export const CLOCK_SKEW_MS = 30_000;

/** Parses the token's structure and canonical payload (§12.2 step 3, shape half). */
export interface ParsedCapability {
  readonly payload: CapabilityPayload;
  /** The base64url payload segment, whose ASCII bytes the signature covers. */
  readonly segment: string;
  readonly signature: Uint8Array;
}

export function parseCapability(token: string): ParsedCapability {
  if (utf8(token).length > 8192) refuse('capability length');
  const parts = token.split('.');
  if (parts.length !== 2) refuse('capability parts');
  const [segment = '', signatureText = ''] = parts;
  if (segment.length === 0 || signatureText.length === 0) refuse('capability parts');
  const segmentBytes = unb64(segment, 1, 8192);
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(segmentBytes);
  } catch {
    refuse('capability utf8');
  }
  const entries = jsonObject(parseStrictJson(text));
  exactKeys(entries, ['u', 'g', 'b', 'd', 's', 'k', 'q', 'iat', 'e']);
  const id = (key: string): string => {
    const value = jsonString(entries.get(key));
    if (!isId(value)) refuse(`capability id ${key}`);
    return value;
  };
  const payload: CapabilityPayload = {
    u: id('u'),
    g: id('g'),
    b: id('b'),
    d: id('d'),
    s: id('s'),
    k: jsonString(entries.get('k')),
    q: jsonString(entries.get('q')),
    iat: jsonInteger(entries.get('iat')),
    e: jsonInteger(entries.get('e')),
  };
  if (capabilityPayloadJson(payload) !== text) refuse('capability non-canonical');
  unb64(payload.k, 64);
  unb64(payload.q, 64);
  const signature = unb64(signatureText, MLDSA_SIG);
  return { payload, segment, signature };
}

/** §12.2 step 3 in its listed order. */
export function verifyCapability(token: string, expect: CapabilityExpectation): CapabilityPayload {
  const { payload, segment, signature } = parseCapability(token);
  const lifetime = payload.e - payload.iat;
  if (!(lifetime > 0 && lifetime <= CAPABILITY_MAX_LIFETIME_MS)) refuse('capability lifetime');
  if (payload.d !== expect.daemonId) refuse('capability daemon');
  if (payload.s !== expect.sessionId) refuse('capability session');
  if (payload.u !== expect.userId || payload.g !== expect.delegationId) refuse('capability user');
  if (payload.b !== expect.browserNodeId) refuse('capability browser');
  if (payload.iat > expect.now + CLOCK_SKEW_MS) refuse('capability future');
  if (!(expect.now < payload.e)) refuse('capability expired');
  if (!mlDsaVerify(expect.serverPublicKey, ascii(segment), signature, CTX.sessionAuthorization)) {
    refuse('capability signature');
  }
  return payload;
}

/** §12.2 step 6: the token's `q` and `k` against the recomputed and own commitments. */
export function checkCapabilityCommitments(
  payload: CapabilityPayload,
  requestCommitment: Uint8Array,
  identityCommitment: Uint8Array,
): void {
  if (!ctEqual(unb64(payload.q, 64), requestCommitment)) refuse('capability q');
  if (!ctEqual(unb64(payload.k, 64), identityCommitment)) refuse('capability k');
}

// ------------------------------------------------------- delegation certificate (§6.4)

export const DELEGATION_SCOPES = ['terminal-session', 'session-revoke'] as const;
export const DELEGATION_LIFETIME_MS = 2_592_000_000;

export interface DelegationCertificate {
  readonly userId: string;
  readonly rootKeyCommitment: string;
  readonly delegationId: string;
  readonly delegatePublicKey: string;
  readonly scopes: readonly string[];
  readonly serverOrigin: string;
  /** The spec gives no type; this implementation uses a JSON integer. */
  readonly rootEpoch: number;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly signature: string;
}

type UnsignedCertificate = Omit<DelegationCertificate, 'signature'>;

function unsignedJson(certificate: UnsignedCertificate): string {
  const {
    userId,
    rootKeyCommitment: commitment,
    delegationId,
    delegatePublicKey,
    scopes,
    serverOrigin,
    rootEpoch,
    issuedAt,
    expiresAt,
  } = certificate;
  return JSON.stringify({
    userId,
    rootKeyCommitment: commitment,
    delegationId,
    delegatePublicKey,
    scopes,
    serverOrigin,
    rootEpoch,
    issuedAt,
    expiresAt,
  });
}

/** The canonical certificate JSON: all ten keys in order, no whitespace. */
export function canonicalCertificateJson(certificate: DelegationCertificate): string {
  return JSON.stringify({
    ...JSON.parse(unsignedJson(certificate)),
    signature: certificate.signature,
  });
}

export function signDelegationCertificate(
  unsigned: UnsignedCertificate,
  rootSecretKey: Uint8Array,
  rnd: Uint8Array,
): DelegationCertificate {
  const signature = mlDsaSign(
    rootSecretKey,
    utf8(unsignedJson(unsigned)),
    CTX.browserDelegation,
    rnd,
  );
  return { ...unsigned, signature: b64(signature) };
}

/** Shape (§3.3 / §6.4): exact keys, types and sizes. */
export function parseDelegationCertificate(value: JsonValue | undefined): DelegationCertificate {
  const entries = jsonObject(value);
  exactKeys(entries, [
    'userId',
    'rootKeyCommitment',
    'delegationId',
    'delegatePublicKey',
    'scopes',
    'serverOrigin',
    'rootEpoch',
    'issuedAt',
    'expiresAt',
    'signature',
  ]);
  const scopesValue = entries.get('scopes');
  if (scopesValue?.kind !== 'array') refuse('certificate scopes');
  const scopes = scopesValue.items.map((item) => jsonString(item));
  const certificate: DelegationCertificate = {
    userId: jsonString(entries.get('userId')),
    rootKeyCommitment: jsonString(entries.get('rootKeyCommitment')),
    delegationId: jsonString(entries.get('delegationId')),
    delegatePublicKey: jsonString(entries.get('delegatePublicKey')),
    scopes,
    serverOrigin: jsonString(entries.get('serverOrigin')),
    rootEpoch: jsonInteger(entries.get('rootEpoch')),
    issuedAt: jsonInteger(entries.get('issuedAt')),
    expiresAt: jsonInteger(entries.get('expiresAt')),
    signature: jsonString(entries.get('signature')),
  };
  unb64(certificate.rootKeyCommitment, 64);
  unb64(certificate.delegatePublicKey, MLDSA_PK);
  unb64(certificate.signature, MLDSA_SIG);
  if (
    scopes.length !== DELEGATION_SCOPES.length ||
    scopes.some((scope, index) => scope !== DELEGATION_SCOPES[index])
  ) {
    refuse('certificate scopes');
  }
  if (certificate.expiresAt - certificate.issuedAt !== DELEGATION_LIFETIME_MS) {
    refuse('certificate lifetime');
  }
  return certificate;
}

export interface Enrollment {
  readonly userId: string;
  readonly rootPublicKey: Uint8Array;
  readonly serverOrigin: string;
  readonly rootEpoch: number;
  readonly revokedDelegations: ReadonlySet<string>;
}

/** §12.2 step 4 in order. Returns the delegate's public key. */
export function verifyDelegationCertificate(
  certificate: DelegationCertificate,
  enrollment: Enrollment,
  offer: { readonly userId: string; readonly delegationId: string },
  now: number,
): Uint8Array {
  if (certificate.issuedAt > now + CLOCK_SKEW_MS) refuse('certificate future');
  if (!(now < certificate.expiresAt)) refuse('certificate expired');
  if (certificate.userId !== enrollment.userId || certificate.userId !== offer.userId) {
    refuse('certificate user');
  }
  if (certificate.delegationId !== offer.delegationId) refuse('certificate delegation');
  if (
    certificate.serverOrigin !== enrollment.serverOrigin ||
    certificate.rootEpoch !== enrollment.rootEpoch
  ) {
    refuse('certificate origin/epoch');
  }
  if (
    !ctEqual(unb64(certificate.rootKeyCommitment, 64), rootKeyCommitment(enrollment.rootPublicKey))
  ) {
    refuse('certificate root commitment');
  }
  if (enrollment.revokedDelegations.has(certificate.delegationId)) refuse('certificate revoked');
  if (
    !mlDsaVerify(
      enrollment.rootPublicKey,
      utf8(unsignedJson(certificate)),
      unb64(certificate.signature, MLDSA_SIG),
      CTX.browserDelegation,
    )
  ) {
    refuse('certificate signature');
  }
  return unb64(certificate.delegatePublicKey, MLDSA_PK);
}

// --------------------------------------------------------------- daemon binding (§6.4)

export interface DaemonBindingPayload {
  readonly userId: string;
  readonly rootKeyCommitment: string;
  readonly daemonId: string;
  readonly daemonIdentityKeyCommitment: string;
  readonly serverOrigin: string;
  readonly linkClaimId: string;
  readonly issuedAt: number;
}

export function daemonBindingJson(binding: DaemonBindingPayload): string {
  const {
    userId,
    rootKeyCommitment: commitment,
    daemonId,
    daemonIdentityKeyCommitment,
    serverOrigin,
    linkClaimId,
    issuedAt,
  } = binding;
  return JSON.stringify({
    userId,
    rootKeyCommitment: commitment,
    daemonId,
    daemonIdentityKeyCommitment,
    serverOrigin,
    linkClaimId,
    issuedAt,
  });
}

export function signDaemonBinding(
  binding: DaemonBindingPayload,
  root: MlDsaKeyPair,
  rnd: Uint8Array,
): Uint8Array {
  return mlDsaSign(root.secretKey, utf8(daemonBindingJson(binding)), CTX.daemonBinding, rnd);
}

export function verifyDaemonBinding(
  binding: DaemonBindingPayload,
  signature: Uint8Array,
  rootPublicKey: Uint8Array,
): boolean {
  return mlDsaVerify(rootPublicKey, utf8(daemonBindingJson(binding)), signature, CTX.daemonBinding);
}

export function certificateDigest(certificate: DelegationCertificate): Uint8Array {
  return SHA512(utf8(canonicalCertificateJson(certificate)));
}
