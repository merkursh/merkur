import {
  assembleSessionAuthorizationToken,
  createSessionAuthorizationPayloadSegment,
  deriveDaemonIdentityKeyCommitment,
  deriveSessionRequestCommitment,
  type SessionAuthorizationClaims,
} from '@merkur/auth';
import { MAX_STUN_SERVERS, type SessionPurpose } from '@merkur/daemon-control-protocol';
import { normalizeEdgeWebTransportUrl, spanAttributes } from '@merkur/shared';
import { type DaemonBinding, parseDaemonBinding } from '@merkur/shared/user-authorization';
import { Clock, Context, Data, Effect, Fiber, Layer, Predicate } from 'effect';

import { ServerConfigService } from '../config';
import { createLogger, logWithLoggerEffect } from '../logger';
import type { AuthenticatedBrowser } from './auth-service';
import { type DaemonControlDeliveryError, DaemonControlServiceTag } from './daemon-control-service';
import { DeviceServiceTag } from './device-service';
import { createEdgeAttachTicketIssuer } from './edge-attach-ticket';
import { EdgeRegistryServiceTag } from './edge-registry-service';
import { selectEdge } from './edge-selection';
import { type InfrastructureError, infrastructureError } from './errors';
import { KeyServiceTag } from './key-service';
import { RealtimeCoordinationServiceTag } from './realtime-coordination-service';
import type { RedisError } from './redis-service';
import type { SessionIssuanceStateError } from './session-issuance-contract';
import { SessionIssuanceConflictError } from './session-issuance-contract';
import { type SessionIssuanceError, SessionIssuanceServiceTag } from './session-issuance-service';
import { retireCancelledSession, retireSupersededSession } from './session-retirement';
import { createStunTicketIssuer, deriveStunObservationKey } from './stun-ticket-service';

export class DaemonNotConnectedError extends Data.TaggedError('DaemonNotConnectedError') {}
/**
 * The account may not use the service now: its trial ended without a plan, or
 * it links more machines than its plan allows (`accessSql`).
 */
export class AccessEndedError extends Data.TaggedError('AccessEndedError') {}
export class DelegationMismatchError extends Data.TaggedError('DelegationMismatchError') {}
/** No committed issuance of the caller's delegation bound the session named. */
export class SessionNotIssuedError extends Data.TaggedError('SessionNotIssuedError') {}
export class EdgeTemporarilyUnavailableError extends Data.TaggedError(
  'EdgeTemporarilyUnavailableError',
) {}
export class SessionIdentityStateError extends Data.TaggedError('SessionIdentityStateError')<{
  readonly daemonId: string;
  readonly cause: unknown;
}> {}

interface SessionRequestInput {
  readonly purpose: SessionPurpose;
  readonly daemonId: string;
  readonly browserNodeId: string;
  readonly delegationId: string;
  readonly clientNonce: string;
  readonly encapsulationKey: string;
  readonly issuanceId: string;
  readonly supersedesIssuanceId?: string;
}

/**
 * A returning browser's request: a fresh issuance's fields, its renewal's, and
 * the issuance whose session it may still rebind. The daemon decides which.
 */
interface SessionResumeInput extends Omit<SessionRequestInput, 'supersedesIssuanceId'> {
  readonly resumesIssuanceId: string;
  /** The renewal's request commitment, signed into the capability if held. */
  readonly commitment: string;
  /** The edge the held session's attachments dial. */
  readonly edgeWtUrl: string;
}

/** A live session, named by the issuance that bound it. */
interface SessionLineageInput {
  readonly daemonId: string;
  readonly browserNodeId: string;
  readonly delegationId: string;
  readonly sessionId: string;
  readonly issuanceId: string;
}

interface SessionRenewalInput extends SessionLineageInput {
  readonly commitment: string;
  /** The edge the session's attachments dial, whose hashes the answer states. */
  readonly edgeWtUrl: string;
}

interface SessionStunInput extends SessionLineageInput {
  readonly rebindCounter: number;
  readonly generation: number;
}

export interface SessionStunCredential {
  readonly ticket: string;
  readonly secret: string;
  readonly servers: string[];
  readonly lifetimeMs: number;
}

interface SessionResponse {
  readonly daemonId: string;
  readonly daemonIdentityPublicKey: string;
  readonly daemonIdentityP256PublicKey: string;
  readonly daemonBinding: DaemonBinding;
  readonly sessionToken: string;
  readonly sessionTokenExpiresAtMs: number;
  readonly sessionTokenExpiresInMs: number;
  readonly sessionId: string;
  readonly edgeWtUrl: string;
  readonly edgeCertHashes: string[];
  readonly edgeAttachTicket: string;
}

type SessionPrincipal = Pick<AuthenticatedBrowser, 'userId' | 'delegationId'>;

interface SessionRenewalResponse {
  readonly sessionToken: string;
  readonly sessionTokenExpiresInMs: number;
  /**
   * The named edge's certificate hashes as its registration states them
   * now, or null while the registry holds no live registration for it.
   */
  readonly edgeCertHashes: string[] | null;
}

export type SessionResumeResponse =
  | ({ readonly kind: 'held' } & SessionRenewalResponse)
  | ({ readonly kind: 'issued' } & SessionResponse);

export type SessionRenewalError =
  | InfrastructureError
  | AccessEndedError
  | SessionIdentityStateError
  | DaemonNotConnectedError
  | DelegationMismatchError
  | SessionNotIssuedError
  | SessionIssuanceStateError
  | RedisError;

export type SessionRequestError =
  | SessionRenewalError
  | SessionIssuanceError
  | DaemonControlDeliveryError
  | EdgeTemporarilyUnavailableError;

export type SessionStunError = SessionRenewalError | DaemonControlDeliveryError;

export type SessionCancellationError =
  | RedisError
  | SessionIssuanceStateError
  | DaemonControlDeliveryError;

export interface SessionService {
  stun(
    principal: SessionPrincipal,
    input: SessionStunInput,
  ): Effect.Effect<SessionStunCredential, SessionStunError>;
  request(
    principal: SessionPrincipal,
    input: SessionRequestInput,
    browserIp: string | null,
    diagnostics: SessionRequestDiagnostics,
  ): Effect.Effect<SessionResponse, SessionRequestError>;
  renew(
    principal: SessionPrincipal,
    input: SessionRenewalInput,
  ): Effect.Effect<SessionRenewalResponse, SessionRenewalError>;
  /**
   * The daemon still holds the lineage: a renewal of it, which the browser
   * rebinds under. Otherwise a fresh issuance, and the lineage's issuance is
   * retired.
   */
  resume(
    principal: SessionPrincipal,
    input: SessionResumeInput,
    browserIp: string | null,
    diagnostics: SessionRequestDiagnostics,
  ): Effect.Effect<SessionResumeResponse, SessionRequestError>;
  /** Cancels an issuance the caller's delegation made; any other is left alone. */
  cancel(
    principal: SessionPrincipal,
    issuanceId: string,
  ): Effect.Effect<void, SessionCancellationError>;
  revokeAll(userId: string): Effect.Effect<void, RedisError>;
}

export class SessionServiceTag extends Context.Service<SessionServiceTag, SessionService>()(
  'SessionService',
) {}

export interface SessionRequestDiagnostics {
  sameUserPresenceEstablished?: boolean;
  requestSucceeded?: boolean;
  presenceMs?: number;
  edgeLookupMs?: number;
  prepareMs?: number;
  deliveryMs?: number;
  issuanceMs?: number;
}

function measureEffect<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  record: (elapsedMs: number) => void,
): Effect.Effect<A, E, R> {
  return Effect.suspend(() => {
    const startedAt = performance.now();
    return effect.pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          record(performance.now() - startedAt);
        }),
      ),
    );
  });
}

export const SessionServiceLive = Layer.effect(
  SessionServiceTag,
  Effect.gen(function* () {
    const config = yield* ServerConfigService;
    const coordination = yield* RealtimeCoordinationServiceTag;
    const daemonControl = yield* DaemonControlServiceTag;
    const deviceService = yield* DeviceServiceTag;
    const edgeRegistry = yield* EdgeRegistryServiceTag;
    const sessionIssuance = yield* SessionIssuanceServiceTag;
    const keys = yield* KeyServiceTag;
    const logger = createLogger('session-service');
    // Owns the retirements a request starts and does not wait for.
    const retirementScope = yield* Effect.scope;
    // keyd signs the capability; a refusal or an unreachable keyd is this
    // server failing, not the browser's request.
    const signCapability = (claims: SessionAuthorizationClaims) => {
      const payloadSegment = createSessionAuthorizationPayloadSegment(claims);
      return keys.signCapability(payloadSegment).pipe(
        Effect.map((signature) => assembleSessionAuthorizationToken(payloadSegment, signature)),
        Effect.mapError(infrastructureError('keyd', 'sign-capability')),
      );
    };
    const edgeAttachTickets = createEdgeAttachTicketIssuer(config.edgeAttachTicketKey);
    const stunTickets = createStunTicketIssuer(
      config.stunTicketKey,
      config.stunServers,
      config.boxHostStunObservers,
    );

    const resolveIdentity = Effect.fnUntraced(function* (userId: string, daemonId: string) {
      const now = yield* Clock.currentTimeMillis;
      const identity = yield* deviceService.getDaemonSessionIdentity(userId, daemonId, now);
      if (identity === null) return yield* new DaemonNotConnectedError();
      // Every request, resume, renewal and STUN ticket passes here, so an
      // account without a trial or plan gets nothing of the service, whichever
      // client asks.
      if (!identity.access) return yield* new AccessEndedError();
      return yield* Effect.try({
        try: () => {
          const binding = parseDaemonBinding(JSON.parse(identity.daemonBindingJson));
          const commitment = deriveDaemonIdentityKeyCommitment(
            Buffer.from(identity.daemonIdentityPublicKey, 'base64url'),
            Buffer.from(identity.daemonIdentityP256PublicKey, 'base64url'),
          );
          if (
            binding.userId !== userId ||
            binding.daemonId !== daemonId ||
            binding.daemonIdentityKeyCommitment !== commitment
          ) {
            throw new Error('Linked daemon identity does not match its binding');
          }
          return {
            daemonIdentityPublicKey: identity.daemonIdentityPublicKey,
            daemonIdentityP256PublicKey: identity.daemonIdentityP256PublicKey,
            binding,
            commitment,
          };
        },
        catch: (cause) => new SessionIdentityStateError({ daemonId, cause }),
      });
    });

    // A session-scoped grant names a session this delegation's own committed
    // issuance bound, for that daemon and browser.
    const requireIssued = Effect.fnUntraced(function* (
      principal: SessionPrincipal,
      input: SessionLineageInput,
    ) {
      if (input.delegationId !== principal.delegationId) {
        return yield* new DelegationMismatchError();
      }
      const lineage = yield* sessionIssuance.committed(principal.userId, input.issuanceId);
      if (
        lineage === null ||
        lineage.delegationId !== principal.delegationId ||
        lineage.daemonId !== input.daemonId ||
        lineage.browserNodeId !== input.browserNodeId ||
        lineage.sessionId !== input.sessionId
      ) {
        return yield* new SessionNotIssuedError();
      }
    });

    const stun = Effect.fnUntraced(function* (
      principal: SessionPrincipal,
      input: SessionStunInput,
    ) {
      yield* requireIssued(principal, input);
      yield* resolveIdentity(principal.userId, input.daemonId);
      const presence = yield* coordination.getDaemonPresence(input.daemonId);
      if (presence === null || presence.userId !== principal.userId) {
        return yield* new DaemonNotConnectedError();
      }
      const issuedAtMs = yield* Clock.currentTimeMillis;
      const credential = stunTickets.issue(issuedAtMs);
      yield* daemonControl.registerTraversal({
        presence,
        sessionId: input.sessionId,
        browserNodeId: input.browserNodeId,
        delegationId: principal.delegationId,
        rebindCounter: input.rebindCounter,
        generation: input.generation,
        ticket: credential.ticket,
        receiptKey: deriveStunObservationKey(config.stunTicketKey, credential.ticket).toString(
          'base64url',
        ),
        lifetimeMs: credential.lifetimeMs,
      });
      const answeredAtMs = yield* Clock.currentTimeMillis;
      return {
        ...credential,
        lifetimeMs: Math.max(0, credential.lifetimeMs - Math.max(0, answeredAtMs - issuedAtMs)),
        servers: stunTickets.serversFor(null).slice(0, MAX_STUN_SERVERS),
      };
    });

    const renew = Effect.fnUntraced(function* (
      principal: SessionPrincipal,
      input: SessionRenewalInput,
    ) {
      yield* requireIssued(principal, input);
      const identity = yield* resolveIdentity(principal.userId, input.daemonId);
      // The edge rotates its certificate under live sessions; each renewal
      // restates the one the session's attachments dial.
      const edgeWtUrl = normalizeEdgeWebTransportUrl(input.edgeWtUrl);
      const edge = (yield* edgeRegistry.listHealthyEdges()).find(
        (registration) => registration.edgeWtUrl === edgeWtUrl,
      );
      const issuedAtMs = yield* Clock.currentTimeMillis;
      return {
        edgeCertHashes: edge === undefined ? null : [...edge.certHashes],
        sessionTokenExpiresInMs: config.sessionTokenTtlMs,
        sessionToken: yield* signCapability({
          userId: principal.userId,
          delegationId: principal.delegationId,
          browserNodeId: input.browserNodeId,
          daemonId: input.daemonId,
          sessionId: input.sessionId,
          daemonIdentityKeyCommitment: identity.commitment,
          sessionRequestCommitment: input.commitment,
          issuedAtMs,
          expiresAtMs: issuedAtMs + config.sessionTokenTtlMs,
        }),
      };
    });
    const issueSession = Effect.fnUntraced(function* (
      principal: SessionPrincipal,
      input: SessionRequestInput,
      browserIp: string | null,
      diagnostics: SessionRequestDiagnostics,
      resumesSessionId: string,
    ) {
      if (input.delegationId !== principal.delegationId) {
        return yield* Effect.fail(new DelegationMismatchError());
      }

      const clientNonce = Buffer.from(input.clientNonce, 'base64url');
      const encapsulationKey = Buffer.from(input.encapsulationKey, 'base64url');
      const sessionRequestCommitment = deriveSessionRequestCommitment(
        clientNonce,
        encapsulationKey,
      );

      if (input.supersedesIssuanceId === input.issuanceId) {
        return yield* new SessionIssuanceConflictError({
          issuanceId: input.issuanceId,
        });
      }

      // Resolve and commit the currently linked identity before touching
      // a predecessor. An invalid or unowned successor must not cancel a
      // valid in-flight session.
      const daemonIdentity = yield* resolveIdentity(principal.userId, input.daemonId);
      const daemonIdentityPublicKey = daemonIdentity.daemonIdentityPublicKey;
      const daemonIdentityP256PublicKey = daemonIdentity.daemonIdentityP256PublicKey;
      const daemonBinding = daemonIdentity.binding;
      const daemonIdentityKeyCommitment = daemonIdentity.commitment;

      if (input.supersedesIssuanceId !== undefined) {
        const superseded = yield* sessionIssuance.supersede({
          userId: principal.userId,
          delegationId: principal.delegationId,
          predecessorIssuanceId: input.supersedesIssuanceId,
          successorIssuanceId: input.issuanceId,
          daemonId: input.daemonId,
          browserNodeId: input.browserNodeId,
          daemonIdentityKeyCommitment,
          sessionRequestCommitment,
        });
        if (superseded._tag === 'Cancelled') {
          yield* retireSupersededSession(
            superseded,
            principal.userId,
            coordination,
            daemonControl,
            logger,
            retirementScope,
          );
        }
      }

      const response = yield* measureEffect(
        sessionIssuance.issue(
          {
            issuanceId: input.issuanceId,
            userId: principal.userId,
            delegationId: principal.delegationId,
            daemonId: input.daemonId,
            browserNodeId: input.browserNodeId,
            daemonIdentityKeyCommitment,
            sessionRequestCommitment,
          },
          {
            prepare: (sessionId) =>
              measureEffect(
                Effect.scoped(
                  Effect.gen(function* () {
                    const measuredHealthyEdges = measureEffect(
                      edgeRegistry.listHealthyEdges(),
                      (elapsedMs) => {
                        diagnostics.edgeLookupMs = elapsedMs;
                      },
                    );
                    const healthyEdgesFiber = yield* measuredHealthyEdges.pipe(Effect.forkScoped);

                    const issuedAtMs = yield* Clock.currentTimeMillis;
                    const expiresAtMs = issuedAtMs + config.sessionTokenTtlMs;
                    // keyd signs while the presence claim and the edge lookup run.
                    const sessionTokenFiber = yield* signCapability({
                      userId: principal.userId,
                      delegationId: principal.delegationId,
                      browserNodeId: input.browserNodeId,
                      daemonId: input.daemonId,
                      sessionId,
                      daemonIdentityKeyCommitment,
                      sessionRequestCommitment,
                      issuedAtMs,
                      expiresAtMs,
                    }).pipe(Effect.forkScoped);
                    const presence = yield* measureEffect(
                      coordination.createSessionForDaemonPresence({
                        sessionId,
                        userId: principal.userId,
                        daemonId: input.daemonId,
                        browserNodeId: input.browserNodeId,
                      }),
                      (elapsedMs) => {
                        diagnostics.presenceMs = elapsedMs;
                      },
                    );
                    if (presence === null) {
                      return yield* Effect.fail(new DaemonNotConnectedError());
                    }
                    diagnostics.sameUserPresenceEstablished = true;

                    const registrations = yield* Fiber.join(healthyEdgesFiber);
                    // Anchored on the daemon, not the session: the
                    // browser can then dial the edge it will be given
                    // while this request is still in flight.
                    const edge = selectEdge(
                      registrations,
                      input.daemonId,
                      presence.zone,
                      browserIp,
                    );
                    if (edge === null) {
                      return yield* Effect.fail(new EdgeTemporarilyUnavailableError());
                    }
                    const sessionToken = yield* Fiber.join(sessionTokenFiber);

                    return {
                      expiresAtMs,
                      response: {
                        daemonId: input.daemonId,
                        daemonIdentityPublicKey,
                        daemonIdentityP256PublicKey,
                        daemonBinding,
                        controlPresence: presence,
                        sessionToken,
                        sessionTokenExpiresAtMs: expiresAtMs,
                        sessionId,
                        edgeWtUrl: edge.edgeWtUrl,
                        edgeCertHashes: [...edge.certHashes],
                        // Admits this session's browser lanes at any edge,
                        // paired only with a live ticket of this daemon, and
                        // charged to this account's share of the edge.
                        edgeAttachTicket: edgeAttachTickets.forBrowser(
                          principal.userId,
                          input.daemonId,
                          sessionId,
                        ),
                        clientNonce: input.clientNonce,
                        encapsulationKey: input.encapsulationKey,
                      },
                    };
                  }),
                ),
                (elapsedMs) => {
                  diagnostics.prepareMs = elapsedMs;
                },
              ),
            deliver: (prepared) =>
              measureEffect(
                daemonControl.startSession({
                  presence: prepared.controlPresence,
                  sessionId: prepared.sessionId,
                  browserNodeId: input.browserNodeId,
                  offer: {
                    userId: principal.userId,
                    purpose: input.purpose,
                    delegationId: principal.delegationId,
                    edgeWtUrl: prepared.edgeWtUrl,
                    edgeCertHashes: prepared.edgeCertHashes,
                    clientNonce: prepared.clientNonce,
                    encapsulationKey: prepared.encapsulationKey,
                    resumesSessionId,
                  },
                }),
                (elapsedMs) => {
                  diagnostics.deliveryMs = elapsedMs;
                },
              ),
            compensate: (sessionId) =>
              coordination.removeSessionForUser({ sessionId, userId: principal.userId }).pipe(
                Effect.catch((error) =>
                  logWithLoggerEffect(logger, 'error', 'session_claim_cleanup_failed', {
                    error: String(error),
                  }),
                ),
              ),
          },
        ),
        (elapsedMs) => {
          diagnostics.issuanceMs = elapsedMs;
        },
      );
      diagnostics.requestSucceeded = true;
      // Same attribute names the edge puts on `edge.session.splice`, so a
      // session can be followed from issuance here to the splice there.
      // The two run in different processes with no shared trace context,
      // so this attribute is what joins them.
      yield* Effect.annotateCurrentSpan(
        spanAttributes({
          'merkur.session.id': response.sessionId,
          'merkur.daemon.id': response.daemonId,
        }),
      );
      const responseTimeMs = yield* Clock.currentTimeMillis;
      return {
        daemonId: response.daemonId,
        daemonIdentityPublicKey: response.daemonIdentityPublicKey,
        daemonIdentityP256PublicKey: response.daemonIdentityP256PublicKey,
        daemonBinding: response.daemonBinding,
        sessionToken: response.sessionToken,
        sessionTokenExpiresAtMs: response.sessionTokenExpiresAtMs,
        sessionTokenExpiresInMs: Math.max(0, response.sessionTokenExpiresAtMs - responseTimeMs),
        sessionId: response.sessionId,
        edgeWtUrl: response.edgeWtUrl,
        edgeCertHashes: response.edgeCertHashes,
        edgeAttachTicket: response.edgeAttachTicket,
      };
    });
    const request = (
      principal: SessionPrincipal,
      input: SessionRequestInput,
      browserIp: string | null,
      diagnostics: SessionRequestDiagnostics,
    ) => issueSession(principal, input, browserIp, diagnostics, '');
    const cancel = Effect.fnUntraced(function* (principal: SessionPrincipal, issuanceId: string) {
      const cancellation = yield* sessionIssuance.cancel(
        principal.userId,
        principal.delegationId,
        issuanceId,
      );
      if (cancellation._tag === 'Cancelled') {
        yield* retireCancelledSession(cancellation, principal.userId, coordination, daemonControl);
      }
    });
    const resume = Effect.fnUntraced(function* (
      principal: SessionPrincipal,
      input: SessionResumeInput,
      browserIp: string | null,
      diagnostics: SessionRequestDiagnostics,
    ) {
      if (input.delegationId !== principal.delegationId) {
        return yield* Effect.fail(new DelegationMismatchError());
      }
      // The lineage is the predecessor's own record's, never the browser's
      // word: only this delegation's issuance for this daemon and browser.
      const predecessor = yield* sessionIssuance.committed(
        principal.userId,
        input.resumesIssuanceId,
      );
      const lineage =
        predecessor !== null &&
        predecessor.delegationId === principal.delegationId &&
        predecessor.daemonId === input.daemonId &&
        predecessor.browserNodeId === input.browserNodeId
          ? predecessor.sessionId
          : '';
      // The daemon holds the lineage and installed nothing: the prepared
      // successor is retired with the refusal, without the renewal waiting on
      // the daemon's acknowledgement, and the browser renews and rebinds. Only a
      // start that named a lineage can be refused for holding it.
      const retireRefused = Effect.uninterruptible(
        Effect.gen(function* () {
          const refused = yield* sessionIssuance.cancel(
            principal.userId,
            principal.delegationId,
            input.issuanceId,
          );
          if (Predicate.isTagged(refused, 'Cancelled')) {
            yield* retireSupersededSession(
              refused,
              principal.userId,
              coordination,
              daemonControl,
              logger,
              retirementScope,
            );
          }
          return null;
        }),
      );
      // One successor at a time is delivered for a lineage: a second resume
      // of it conflicts while the first is issued, so no committed successor
      // is left behind the one the daemon kept.
      if (
        lineage !== '' &&
        !(yield* sessionIssuance.claimResume(
          principal.userId,
          input.resumesIssuanceId,
          input.issuanceId,
        ))
      ) {
        return yield* new SessionIssuanceConflictError({ issuanceId: input.issuanceId });
      }
      // The issued successor retires the lineage's issuance before the claim
      // is released, so no later resume finds that lineage committed again.
      const retirePredecessor = Effect.gen(function* () {
        if (lineage === '') return;
        const retired = yield* sessionIssuance.cancel(
          principal.userId,
          principal.delegationId,
          input.resumesIssuanceId,
        );
        if (Predicate.isTagged(retired, 'Cancelled')) {
          yield* retireSupersededSession(
            retired,
            principal.userId,
            coordination,
            daemonControl,
            logger,
            retirementScope,
          );
        }
      });
      const issued = yield* issueSession(principal, input, browserIp, diagnostics, lineage).pipe(
        Effect.map((response) => ({ kind: 'issued' as const, ...response })),
        Effect.tap(() => retirePredecessor),
        Effect.catchTag('ControlCommandRejected', (rejected) =>
          Effect.gen(function* () {
            if (rejected.reason !== 'lineage_held' || lineage === '') {
              return yield* Effect.fail(rejected);
            }
            return yield* retireRefused;
          }),
        ),
        Effect.ensuring(
          lineage === ''
            ? Effect.void
            : sessionIssuance
                .releaseResume(principal.userId, input.resumesIssuanceId, input.issuanceId)
                .pipe(
                  // A claim left behind is settled by the next resume from
                  // its claimant's own record; the failure is only reported.
                  Effect.catch((error) =>
                    logWithLoggerEffect(logger, 'warn', 'session_resume_claim_release_failed', {
                      error: String(error),
                    }),
                  ),
                ),
        ),
      );
      if (issued === null) {
        const renewal = yield* renew(principal, {
          daemonId: input.daemonId,
          browserNodeId: input.browserNodeId,
          delegationId: input.delegationId,
          sessionId: lineage,
          issuanceId: input.resumesIssuanceId,
          commitment: input.commitment,
          edgeWtUrl: input.edgeWtUrl,
        });
        return { kind: 'held' as const, ...renewal };
      }
      return issued;
    });
    const revokeAll = Effect.fnUntraced(function* (userId: string) {
      const generation = yield* coordination.incrementRevocationGeneration(userId);
      yield* daemonControl.pushRevocationGeneration(userId, generation);
    });
    return { request, resume, renew, cancel, revokeAll, stun } satisfies SessionService;
  }),
);
