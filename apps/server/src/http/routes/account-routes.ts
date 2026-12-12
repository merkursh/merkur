import { Effect } from 'effect';
import { Elysia, status } from 'elysia';

import { DatabaseService } from '../../db/client';
import type { Logger } from '../../logger';
import type { runServerProgram } from '../../runtime';
import { AccountTelemetryServiceTag } from '../../services/account-telemetry-service';
import { type AuthenticatedBrowser, AuthServiceTag } from '../../services/auth-service';
import { recordBrowserNotice } from '../../services/browser-notices';
import { DaemonControlServiceTag } from '../../services/daemon-control-service';
import type { InfrastructureError } from '../../services/errors';
import {
  enforceRateLimit,
  RateLimitedError,
  RateLimitServiceTag,
} from '../../services/rate-limit-service';
import { ApiModels } from '../api-models';
import { authenticatedApiPlugin } from '../authenticated-api';
import { runRouteEffect } from '../effect-route';

const STATUS_NO_CONTENT = 204;
const STATUS_TOO_MANY_REQUESTS = 429;
/**
 * Notices one account may record in ten minutes. The app sends each at most
 * once a page load, so only a caller writing rows for their own sake meets it.
 */
const NOTICE_LIMIT = 30;
const NOTICE_WINDOW_MS = 600_000;

interface AccountRoutesOptions {
  readonly runServerProgram: typeof runServerProgram;
  readonly authorizeRequest: (request: Request) => Promise<AuthenticatedBrowser | null>;
  readonly logger: Logger;
}

/**
 * Erasing an account, on the account holder's own authority.
 *
 * No operator stands in the way: the request carries a statement signed by the
 * user root key, which only the password unwraps, so an access token — stolen
 * or otherwise — is not enough to destroy an account.
 *
 * It is a POST rather than a DELETE because nothing is deleted here. The
 * account goes dormant and the purge falls due after a grace period, so what
 * this creates is a cancellable request; signing in during the grace period
 * calls it off.
 */
export function accountRoutesPlugin({
  runServerProgram,
  authorizeRequest,
  logger,
}: AccountRoutesOptions) {
  return new Elysia({ name: 'account-routes', normalize: false }).group('/api', (api) =>
    api
      .use(authenticatedApiPlugin({ authorizeRequest }))
      .put(
        '/account/telemetry',
        {
          body: ApiModels.AccountTelemetry,
          response: {
            200: ApiModels.AccountTelemetry,
            401: ApiModels.ErrorResponse,
            503: ApiModels.ErrorResponse,
          },
        },
        async ({ body, request, userId }) => {
          const enabled = await runRouteEffect(
            runServerProgram,
            Effect.gen(function* () {
              const telemetry = yield* AccountTelemetryServiceTag;
              return yield* telemetry.write(userId, body.enabled);
            }),
            {
              logger,
              eventName: 'account_telemetry_write_failed',
              request,
              signal: request.signal,
            },
          );
          return { enabled };
        },
      )
      // The record that this browser was told it cannot open sessions; see
      // `recordBrowserNotice`. A checkout records its own notice.
      .post(
        '/account/browser-notices',
        {
          body: ApiModels.BrowserNoticeBody,
          response: {
            204: ApiModels.EmptyResponse,
            401: ApiModels.ErrorResponse,
            429: ApiModels.ErrorResponse,
            503: ApiModels.ErrorResponse,
          },
        },
        async ({ body, request, userId }) =>
          runRouteEffect(
            runServerProgram,
            Effect.gen(function* () {
              yield* enforceRateLimit(yield* RateLimitServiceTag, [
                {
                  key: `browser-notice:${userId}`,
                  limit: NOTICE_LIMIT,
                  windowMs: NOTICE_WINDOW_MS,
                },
              ]);
              yield* recordBrowserNotice(
                yield* DatabaseService,
                userId,
                {
                  place: body.place,
                  missing: body.missing,
                  userAgent: request.headers.get('user-agent'),
                },
                null,
              );
              return status(STATUS_NO_CONTENT, undefined);
            }),
            {
              logger,
              eventName: 'browser_notice_record_failed',
              request,
              signal: request.signal,
              mapError: (error: RateLimitedError | InfrastructureError) =>
                error instanceof RateLimitedError
                  ? status(STATUS_TOO_MANY_REQUESTS, { error: 'rate_limited' as const })
                  : null,
            },
          ),
      )
      .post(
        '/account/deletion',
        {
          body: ApiModels.AccountDeletionBody,
          response: {
            200: ApiModels.AccountDeletionResponse,
            400: ApiModels.ErrorResponse,
            401: ApiModels.ErrorResponse,
            503: ApiModels.ErrorResponse,
          },
        },
        async ({ body, request, userId, delegationId, delegationExpiresAt }) =>
          runRouteEffect(
            runServerProgram,
            Effect.gen(function* () {
              const service = yield* AuthServiceTag;
              const scheduledFor = yield* service.scheduleAccountDeletion(
                { userId, delegationId, delegationExpiresAt },
                body.statement,
                { actorCertificate: body.actorCertificate, revocation: body.revocation },
              );
              // Scheduling recorded a signed revocation of every delegation. Tell
              // the daemons now, so they stop serving this account for the whole
              // grace period rather than until a capability happens to expire.
              const control = yield* DaemonControlServiceTag;
              yield* control.flushUserDelegationRevocations(userId);
              return { scheduledFor };
            }),
            { logger, eventName: 'account_deletion_failed', request, signal: request.signal },
          ),
      ),
  );
}
