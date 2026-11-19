/** Test world: server, user root, delegate, daemon identity, certificate, binding, daemon. */

import { b64, unb64 } from './bytes';
import type { ClientGenesisConfig } from './client';
import { Daemon } from './daemon';
import {
  daemonIdentityFromSeed,
  identityCommitment,
  type KemKeyPair,
  kemKeygen,
  mlDsaKeygen,
  requestCommitment,
  rootKeyCommitment,
} from './identity';
import { randomBytes } from './primitives';
import {
  type DaemonBindingPayload,
  DELEGATION_LIFETIME_MS,
  DELEGATION_SCOPES,
  issueCapability,
  signDaemonBinding,
  signDelegationCertificate,
} from './records';

export const T0 = 1_800_000_000_000;

/** A JSON value as `JSON.parse` returns it. */
export type Json = string | number | boolean | null | Json[] | JsonFields;
export interface JsonFields {
  [key: string]: Json;
}

/** A signaling message's fields, to change one before re-serializing it. */
export function jsonFields(text: string): JsonFields {
  // SAFETY: every caller passes a signaling message, and each is one JSON object.
  return JSON.parse(text) as JsonFields;
}

/** The message with one field replaced, key order kept. */
export function put(text: string, key: string, value: Json): string {
  return JSON.stringify({ ...jsonFields(text), [key]: value });
}

/** Flips one bit of byte `byte` of a base64url field. */
export function flipBits(field: Json | undefined, byte = 0): string {
  const bytes = unb64(String(field), 1, 1 << 23);
  bytes[byte] = (bytes[byte] ?? 0) ^ 1;
  return b64(bytes);
}

/** The message with one bit of a base64url field flipped. */
export function flip(text: string, key: string, byte = 0): string {
  return put(text, key, flipBits(jsonFields(text)[key], byte));
}

/** The message with one field of its delegation certificate replaced. */
export function putCertificateField(text: string, key: string, value: Json): string {
  const certificate = jsonFields(text).delegation_certificate;
  if (!(certificate instanceof Object) || Array.isArray(certificate)) {
    throw new Error('no certificate');
  }
  return put(text, 'delegation_certificate', { ...certificate, [key]: value });
}

export function makeWorld(ids: { readonly browserNodeId?: string } = {}) {
  const clock = { now: T0 };
  const server = mlDsaKeygen(randomBytes(32));
  const root = mlDsaKeygen(randomBytes(32));
  const delegateSeed = randomBytes(32);
  const delegate = mlDsaKeygen(delegateSeed);
  const identity = daemonIdentityFromSeed(randomBytes(32));
  const userId = 'user-1';
  const delegationId = 'delegation-1';
  const browserNodeId = ids.browserNodeId ?? 'browser-1';
  const daemonId = 'daemon-1';
  const sessionId = 'session-1';
  const serverOrigin = 'https://app.example';
  const rootEpoch = 3;
  const issuedAt = T0 - 60_000;
  const certificate = signDelegationCertificate(
    {
      userId,
      rootKeyCommitment: b64(rootKeyCommitment(root.publicKey)),
      delegationId,
      delegatePublicKey: b64(delegate.publicKey),
      scopes: [...DELEGATION_SCOPES],
      serverOrigin,
      rootEpoch,
      issuedAt,
      expiresAt: issuedAt + DELEGATION_LIFETIME_MS,
    },
    root.secretKey,
    randomBytes(32),
  );
  const k = identityCommitment(identity.mldsa.publicKey, identity.p256Public);
  const binding: DaemonBindingPayload = {
    userId,
    rootKeyCommitment: b64(rootKeyCommitment(root.publicKey)),
    daemonId,
    daemonIdentityKeyCommitment: b64(k),
    serverOrigin,
    linkClaimId: 'link-claim-1',
    issuedAt,
  };
  const bindingSignature = signDaemonBinding(binding, root, randomBytes(32));
  const daemon = new Daemon({
    daemonId,
    identity,
    serverPublicKey: server.publicKey,
    enrollment: {
      userId,
      rootPublicKey: root.publicKey,
      serverOrigin,
      rootEpoch,
      revokedDelegations: new Set(),
    },
    now: () => clock.now,
    nextExpectedInputSeq: () => 7,
  });

  /** The server's issuance: a token over `q`, and the offer to the daemon. */
  function issue(
    q: Uint8Array,
    overrides: { readonly e?: number; readonly b?: string; readonly s?: string } = {},
  ): string {
    return issueCapability(
      {
        u: userId,
        g: delegationId,
        b: overrides.b ?? browserNodeId,
        d: daemonId,
        s: overrides.s ?? sessionId,
        k: b64(k),
        q: b64(q),
        iat: clock.now,
        e: overrides.e ?? clock.now + 60_000,
      },
      server.secretKey,
      randomBytes(32),
    );
  }

  function genesisRequest(
    kem: KemKeyPair = kemKeygen(randomBytes(64)),
    clientNonce: Uint8Array = randomBytes(32),
  ): ClientGenesisConfig {
    const token = issue(requestCommitment(clientNonce, kem.ek));
    daemon.receiveOffer(browserNodeId, {
      userId,
      delegationId,
      sessionId,
      clientNonce,
      ek: kem.ek,
    });
    return {
      token,
      sessionId,
      browserNodeId,
      daemonId,
      daemonMldsaPublic: identity.mldsa.publicKey,
      daemonP256Public: identity.p256Public,
      binding,
      bindingSignature,
      rootPublicKey: root.publicKey,
      clientNonce,
      kem,
      certificate,
      delegateSecretKey: delegate.secretKey,
      delegatePublicKey: delegate.publicKey,
    };
  }

  return {
    clock,
    server,
    root,
    delegate,
    delegateSeed,
    identity,
    certificate,
    binding,
    bindingSignature,
    daemon,
    issue,
    genesisRequest,
    ids: { userId, delegationId, browserNodeId, daemonId, sessionId },
  };
}
