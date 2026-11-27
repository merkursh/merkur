import { spanAttributes } from '@merkur/shared';
import { Effect, Result, type Scope } from 'effect';
import { type Logger, logWithLoggerEffect } from '../logger';
import type { DaemonControlService } from './daemon-control-service';
import type { RealtimeCoordinationService } from './realtime-coordination-service';
import type { SessionIssuanceCancellation } from './session-issuance-contract';

/** What a retirement reads of a cancelled issuance. */
type CancelledSession = Pick<
  Extract<SessionIssuanceCancellation, { _tag: 'Cancelled' }>,
  'sessionId' | 'daemonId' | 'browserNodeId'
>;

export const retireCancelledSession = Effect.fnUntraced(function* (
  cancellation: CancelledSession,
  userId: string,
  coordination: Pick<RealtimeCoordinationService, 'removeSessionForUser'>,
  daemonControl: Pick<DaemonControlService, 'cancelSession'>,
) {
  const claimRemoval = yield* Effect.result(
    coordination.removeSessionForUser({
      sessionId: cancellation.sessionId,
      userId,
    }),
  );
  // Try both retirements even if claim removal fails. The durable tuple makes
  // retries idempotent; explicit cancellation waits for daemon acknowledgement.
  yield* daemonControl.cancelSession({
    daemonId: cancellation.daemonId,
    userId,
    sessionId: cancellation.sessionId,
    browserNodeId: cancellation.browserNodeId,
  });
  if (Result.isFailure(claimRemoval)) return yield* Effect.fail(claimRemoval.failure);
});

/**
 * Retire a predecessor without holding the successor's issuance behind it.
 *
 * The explicit `/cancel` route still awaits the daemon acknowledgement — there
 * the retirement IS the request. On the supersede path it is not: measured at
 * p50 66 ms and p90 122 ms, with a five-second command timeout behind it, all
 * of it in front of a reconnect the user is waiting on. The daemon's own
 * `session_start` already installs the replacement dial owner and supersedes
 * the predecessor, so nothing about the new session depends on the cancellation
 * having landed first.
 *
 * Failures are logged rather than propagated for the same reason they are
 * survivable: the cancelled tuple is durable and replayable by issuance id, and
 * daemon retirement is idempotent.
 *
 * The retirement runs in `scope`, the session service's own, never as a child
 * of the request: a child ends with the request that forked it, which
 * abandoned the delivery after its command had left (the daemon's
 * acknowledgement then matched nothing) or before it had. It outlives the
 * request's trace for the same reason, so it roots its own: a span begun under
 * a root that has already ended is never flushed.
 */
export function retireSupersededSession(
  cancellation: CancelledSession,
  userId: string,
  coordination: Pick<RealtimeCoordinationService, 'removeSessionForUser'>,
  daemonControl: Pick<DaemonControlService, 'cancelSession'>,
  logger: Logger,
  scope: Scope.Scope,
): Effect.Effect<void> {
  return retireCancelledSession(cancellation, userId, coordination, daemonControl).pipe(
    Effect.catch((error) =>
      logWithLoggerEffect(logger, 'warn', 'superseded_session_retirement_failed', {
        sessionId: cancellation.sessionId,
        error: String(error),
      }),
    ),
    Effect.withSpan('session.retirement', {
      root: true,
      attributes: spanAttributes({
        'merkur.session.id': cancellation.sessionId,
        'merkur.daemon.id': cancellation.daemonId,
      }),
    }),
    Effect.forkIn(scope, { startImmediately: true }),
    Effect.asVoid,
  );
}
