import { MAX_STUN_SERVERS } from '@merkur/daemon-control-protocol';
import { isIpAddress } from '@merkur/shared';
import { Effect, Match } from 'effect';
import { Elysia, status, t } from 'elysia';
import type { Logger } from '../../logger';
import type { runServerProgram, ServerRuntimeContext } from '../../runtime';
import type { AuthenticatedBrowser } from '../../services/auth-service';
import {
  type SessionCancellationError,
  type SessionRenewalError,
  type SessionRequestDiagnostics,
  type SessionRequestError,
  type SessionService,
  SessionServiceTag,
  type SessionStunError,
} from '../../services/session-service';
import { authenticatedApiPlugin } from '../authenticated-api';
import { type RequestIpSource, resolveClientIp } from '../client-ip';
import { runRouteEffect } from '../effect-route';

const STATUS_BAD_REQUEST = 400;
const STATUS_UNAUTHORIZED = 401;
const STATUS_PAYMENT_REQUIRED = 402;
const STATUS_CONFLICT = 409;
const STATUS_SERVICE_UNAVAILABLE = 503;
const SERVER_TIMING_HEADER = 'server-timing';

const SessionIdentityFields = {
  daemonId: t.String({ minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9_-]+$' }),
  browserNodeId: t.String({ minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9_-]+$' }),
  sessionId: t.String({ minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9_-]+$' }),
  delegationId: t.String({ minLength: 1, maxLength: 128 }),
  /** The committed issuance that bound the session, checked against it. */
  issuanceId: t.String({ minLength: 1, maxLength: 128 }),
};

const SessionCapabilityErrorResponses = {
  400: t.Object({ error: t.String() }),
  401: t.Object({ error: t.String() }),
  402: t.Object({ error: t.Literal('plan_required') }),
  409: t.Object({ error: t.String() }),
  503: t.Object({ error: t.String() }),
};

/** An issuance route can also be refused for a conflicting session. */
const SessionIssuanceErrorResponses = {
  ...SessionCapabilityErrorResponses,
  409: t.Object({ error: t.String() }),
};

const SessionBootstrapFields = {
  purpose: t.Union([t.Literal('terminal'), t.Literal('tunnel')]),
  daemonId: t.String({ minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9_-]+$' }),
  browserNodeId: t.String({ minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9_-]+$' }),
  delegationId: t.String({ minLength: 1, maxLength: 128 }),
  clientNonce: t.String({
    minLength: 43,
    maxLength: 43,
    pattern: '^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$',
  }),
  encapsulationKey: t.String({
    minLength: 2_091,
    maxLength: 2_091,
    pattern: '^[A-Za-z0-9_-]{2090}[AEIMQUYcgkosw048]$',
  }),
  issuanceId: t.String({ minLength: 1, maxLength: 128 }),
};

const SessionRequestBody = t.Object({
  ...SessionBootstrapFields,
  supersedesIssuanceId: t.Optional(t.String({ minLength: 1, maxLength: 128 })),
});

const SessionRenewalCommitment = t.String({
  minLength: 86,
  maxLength: 86,
  pattern: '^[A-Za-z0-9_-]{85}[AQgw]$',
});

const SessionRenewedFields = {
  sessionToken: t.String({ minLength: 1 }),
  sessionTokenExpiresInMs: t.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  edgeCertHashes: t.Union([
    t.Array(t.String({ minLength: 1 }), { minItems: 1, maxItems: 2 }),
    t.Null(),
  ]),
};

/**
 * A returning browser's bootstrap and renewal fields, and the issuance whose
 * session it may still rebind.
 */
const SessionResumeBody = t.Object({
  ...SessionBootstrapFields,
  resumesIssuanceId: t.String({ minLength: 1, maxLength: 128 }),
  commitment: SessionRenewalCommitment,
  edgeWtUrl: t.String({ minLength: 1, maxLength: 2_048 }),
});

const SessionRequestCancelBody = t.Object({
  issuanceId: t.String({ minLength: 1, maxLength: 128 }),
});

// The /sessions/request 200 body carries the exact edge relay coordinates;
// daemonId is the Noise prologue identity label.
const SessionIssuedFields = {
  daemonId: t.String({ minLength: 1 }),
  daemonIdentityPublicKey: t.String({
    minLength: 3_456,
    maxLength: 3_456,
    pattern: '^[A-Za-z0-9_-]{3456}$',
  }),
  daemonIdentityP256PublicKey: t.String({
    minLength: 87,
    maxLength: 87,
    pattern: '^[A-Za-z0-9_-]+$',
  }),
  daemonBinding: t.Any(),
  sessionToken: t.String({ minLength: 1 }),
  sessionTokenExpiresAtMs: t.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  sessionTokenExpiresInMs: t.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  sessionId: t.String({ minLength: 1 }),
  edgeWtUrl: t.String({ minLength: 1 }),
  edgeCertHashes: t.Array(t.String({ minLength: 1 }), { minItems: 1, maxItems: 2 }),
  edgeAttachTicket: t.String({ minLength: 56, maxLength: 56, pattern: '^[A-Za-z0-9_-]+$' }),
};

const SessionRequestWithEdgeResponse = t.Object(SessionIssuedFields);

const SessionResumeResponse = t.Union([
  t.Object({ kind: t.Literal('held'), ...SessionRenewedFields }),
  t.Object({ kind: t.Literal('issued'), ...SessionIssuedFields }),
]);

interface SessionRoutesOptions {
  readonly runServerProgram: typeof runServerProgram;
  readonly authorizeRequest: (request: Request) => Promise<AuthenticatedBrowser | null>;
  readonly logger: Logger;
  readonly trustedProxyHops: number;
}

function formatSessionRequestServerTiming(
  totalMs: number,
  timings: SessionRequestDiagnostics,
): string {
  const metrics = [`session;dur=${formatDuration(totalMs)}`];
  const append = (name: string, duration: number | undefined): void => {
    if (duration !== undefined) metrics.push(`${name};dur=${formatDuration(duration)}`);
  };
  append('issuance', timings.issuanceMs);
  append('prepare', timings.prepareMs);
  append('presence', timings.presenceMs);
  append('edge', timings.edgeLookupMs);
  append('delivery', timings.deliveryMs);
  return metrics.join(', ');
}

function formatDuration(durationMs: number): string {
  return Math.max(0, durationMs).toFixed(2);
}

/**
 * The browser's address as edge selection reads it: the same trusted-proxy
 * resolution as the rate-limit keys rather than the client-controlled end of
 * `X-Forwarded-For`.
 */
/** The authenticated account and delegation a session request runs for. */
function principal(context: { readonly userId: string; readonly delegationId: string }) {
  return { userId: context.userId, delegationId: context.delegationId };
}

function extractBrowserIp(
  request: Request,
  server: RequestIpSource | null,
  trustedProxyHops: number,
): string | null {
  const resolved = resolveClientIp(request, server, trustedProxyHops);
  return isIpAddress(resolved) ? resolved : null;
}

export function sessionRoutesPlugin({
  runServerProgram,
  authorizeRequest,
  logger,
  trustedProxyHops,
}: SessionRoutesOptions) {
  /**
   * An issuance route's answer. Its `server-timing` header reports the stages
   * only for a request that reached success or same-user presence.
   */
  const timedIssuance = async <A>(
    context: {
      readonly request: Request;
      readonly server: RequestIpSource | null;
      readonly set: { headers: Record<string, string | number | string[]> };
    },
    eventName: string,
    program: (
      sessions: SessionService,
      browserIp: string | null,
      timings: SessionRequestDiagnostics,
    ) => Effect.Effect<A, SessionRequestError, ServerRuntimeContext>,
  ) => {
    const { request, server, set } = context;
    const startedAt = performance.now();
    const timings: SessionRequestDiagnostics = {};
    const browserIp = extractBrowserIp(request, server, trustedProxyHops);
    const result = await runRouteEffect(
      runServerProgram,
      Effect.flatMap(SessionServiceTag, (sessions) => program(sessions, browserIp, timings)),
      { logger, eventName, request, signal: request.signal, mapError: mapSessionRequestError },
    );
    set.headers[SERVER_TIMING_HEADER] = formatSessionRequestServerTiming(
      performance.now() - startedAt,
      timings.requestSucceeded || timings.sameUserPresenceEstablished ? timings : {},
    );
    return result;
  };
  return new Elysia({ name: 'session-routes' }).group('/api', (api) =>
    api
      .use(authenticatedApiPlugin({ authorizeRequest }))
      .post(
        '/sessions/stun',
        {
          body: t.Object({
            ...SessionIdentityFields,
            rebindCounter: t.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
            generation: t.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
          }),
          response: {
            200: t.Object({
              ticket: t.String({ minLength: 55, maxLength: 55 }),
              secret: t.String({ minLength: 43, maxLength: 43 }),
              servers: t.Array(t.String({ minLength: 1 }), {
                minItems: 1,
                maxItems: MAX_STUN_SERVERS,
              }),
              lifetimeMs: t.Integer({ minimum: 0, maximum: 90_000 }),
            }),
            ...SessionCapabilityErrorResponses,
          },
        },
        async ({ body, userId, delegationId, request }) => {
          const program = Effect.flatMap(SessionServiceTag, (sessions) =>
            sessions.stun({ userId, delegationId }, body),
          );
          return runRouteEffect(runServerProgram, program, {
            logger,
            eventName: 'session_stun_credential_failed',
            request,
            signal: request.signal,
            mapError: mapSessionStunError,
          });
        },
      )
      .post(
        '/sessions/renew',
        {
          body: t.Object({
            ...SessionIdentityFields,
            commitment: SessionRenewalCommitment,
            edgeWtUrl: t.String({ minLength: 1, maxLength: 2_048 }),
          }),
          response: {
            200: t.Object(SessionRenewedFields),
            ...SessionCapabilityErrorResponses,
          },
        },
        async ({ body, userId, delegationId, request }) => {
          // This capability grants no session by itself: the daemon also verifies
          // the live lineage MAC and the browser's delegated signature. No
          // issuance, session_start, cancellation, or edge allocation happens
          // here; the named edge's registration is only read for its hashes.
          const program = Effect.flatMap(SessionServiceTag, (sessions) =>
            sessions.renew({ userId, delegationId }, body),
          );
          return runRouteEffect(runServerProgram, program, {
            logger,
            eventName: 'session_renewal_failed',
            request,
            signal: request.signal,
            mapError: mapSessionRenewalError,
          });
        },
      )
      .post(
        '/sessions/request',
        {
          body: SessionRequestBody,
          response: { 200: SessionRequestWithEdgeResponse, ...SessionIssuanceErrorResponses },
        },
        (context) =>
          timedIssuance(context, 'session_request_failed', (sessions, browserIp, timings) =>
            sessions.request(principal(context), context.body, browserIp, timings),
          ),
      )
      .post(
        '/sessions/resume',
        {
          body: SessionResumeBody,
          response: { 200: SessionResumeResponse, ...SessionIssuanceErrorResponses },
        },
        // The daemon decides: while it holds the lineage it installs nothing
        // and this answers with that lineage's renewal; otherwise a fresh
        // issuance, and the lineage's own issuance is retired.
        (context) =>
          timedIssuance(context, 'session_resume_failed', (sessions, browserIp, timings) =>
            sessions.resume(principal(context), context.body, browserIp, timings),
          ),
      )
      .post(
        '/sessions/request/cancel',
        {
          body: SessionRequestCancelBody,
          response: {
            200: t.Object({ ok: t.Boolean() }),
            409: t.Object({ error: t.String() }),
            503: t.Object({ error: t.String() }),
          },
        },
        async ({ body, request, userId, delegationId }) => {
          const program = Effect.flatMap(SessionServiceTag, (sessions) =>
            sessions
              .cancel({ userId, delegationId }, body.issuanceId)
              .pipe(Effect.as({ ok: true as const })),
          );

          return runRouteEffect(runServerProgram, program, {
            logger,
            eventName: 'session_request_cancel_failed',
            request,
            signal: request.signal,
            mapError: mapSessionCancelError,
          });
        },
      )
      .post(
        '/sessions/revoke-all',
        {
          response: {
            200: t.Object({ ok: t.Boolean() }),
          },
        },
        async ({ request, userId }) => {
          const program = Effect.flatMap(SessionServiceTag, (sessions) =>
            sessions.revokeAll(userId).pipe(Effect.as({ ok: true as const })),
          );

          // No mapper: every failure here is unexpected, so it is logged and
          // rethrown for `apiErrorPlugin` to answer as a 500.
          return runRouteEffect(runServerProgram, program, {
            logger,
            eventName: 'session_revoke_all_failed',
            request,
            signal: request.signal,
          });
        },
      ),
  );
}

function mapSessionStunError(error: SessionStunError) {
  return Match.value(error).pipe(
    Match.tag(
      'DaemonUnavailable',
      'StaleDaemonPresence',
      'ControlDeliveryTimeout',
      'ControlBackpressure',
      'ControlCommandRejected',
      mapSessionCancelError,
    ),
    Match.orElse(mapSessionRenewalError),
  );
}

function mapSessionRenewalError(error: SessionRenewalError) {
  switch (error._tag) {
    case 'DelegationMismatchError':
      return status(STATUS_UNAUTHORIZED, { error: 'delegation_mismatch' as const });
    case 'SessionNotIssuedError':
      return status(STATUS_CONFLICT, { error: 'session_not_issued' as const });
    case 'DaemonNotConnectedError':
      return status(STATUS_BAD_REQUEST, { error: 'daemon not connected' as const });
    case 'AccessEndedError':
      return status(STATUS_PAYMENT_REQUIRED, { error: 'plan_required' as const });
    case 'RedisError':
    case 'SessionIssuanceStateError':
      return mapSessionCancelError(error);
    case 'InfrastructureError':
    case 'SessionIdentityStateError':
      return null;
    default:
      return assertUnreachable(error);
  }
}

function mapSessionRequestError(error: SessionRequestError) {
  switch (error._tag) {
    case 'DelegationMismatchError':
    case 'SessionNotIssuedError':
    case 'DaemonNotConnectedError':
    case 'AccessEndedError':
    case 'InfrastructureError':
    case 'SessionIdentityStateError':
      return mapSessionRenewalError(error);
    case 'EdgeTemporarilyUnavailableError':
      return status(STATUS_SERVICE_UNAVAILABLE, { error: 'edge temporarily unavailable' as const });
    case 'SessionIssuanceConflictError':
      return status(STATUS_CONFLICT, { error: 'session_issuance_conflict' as const });
    case 'SessionIssuanceCancelledError':
      return status(STATUS_CONFLICT, { error: 'session_issuance_cancelled' as const });
    case 'SessionIssuanceExpiredError':
      return status(STATUS_CONFLICT, { error: 'session_issuance_expired' as const });
    case 'DaemonUnavailable':
    case 'StaleDaemonPresence':
    case 'ControlDeliveryTimeout':
    case 'ControlBackpressure':
    case 'ControlCommandRejected':
    case 'RedisError':
    case 'SessionIssuanceStateError':
      return mapSessionCancelError(error);
    default:
      return assertUnreachable(error);
  }
}

function mapSessionCancelError(error: SessionCancellationError) {
  switch (error._tag) {
    case 'DaemonUnavailable':
    case 'StaleDaemonPresence':
    case 'ControlDeliveryTimeout':
    case 'ControlBackpressure':
    case 'ControlCommandRejected':
      return status(STATUS_SERVICE_UNAVAILABLE, {
        error: 'failed to deliver session to daemon' as const,
      });
    case 'RedisError':
      return status(STATUS_SERVICE_UNAVAILABLE, {
        error: 'session coordination unavailable' as const,
      });
    case 'SessionIssuanceStateError':
      return null;
    default:
      return assertUnreachable(error);
  }
}

function assertUnreachable(error: never): never {
  throw error;
}
