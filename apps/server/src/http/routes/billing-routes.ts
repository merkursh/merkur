import { Effect } from 'effect';
import { Elysia, status } from 'elysia';

import { DatabaseService } from '../../db/client';
import { errorLogContext, type Logger, logWithLoggerEffect } from '../../logger';
import type { runServerProgram } from '../../runtime';
import type { AuthenticatedBrowser } from '../../services/auth-service';
import {
  BillingError,
  type BillingService,
  BillingServiceTag,
} from '../../services/billing-service';
import type { InfrastructureError } from '../../services/errors';
import { PaddleError } from '../../services/paddle-client';
import { readPaddleNotification } from '../../services/paddle-webhook';
import {
  enforceRateLimit,
  RateLimitedError,
  RateLimitServiceTag,
} from '../../services/rate-limit-service';
import {
  type RoomWaitlistService,
  RoomWaitlistServiceTag,
  WaitlistError,
} from '../../services/room-waitlist';
import { RybbitReporterTag, reportPurchase } from '../../services/rybbit-reporter';
import { ApiModels } from '../api-models';
import { authenticatedApiPlugin } from '../authenticated-api';
import { resolveClientIp, resolveRateLimitSource, resolveVisitor } from '../client-ip';
import { runRouteEffect } from '../effect-route';

const STATUS_NO_CONTENT = 204;
const STATUS_BAD_REQUEST = 400;
const STATUS_UNAUTHORIZED = 401;
const STATUS_NOT_FOUND = 404;
const STATUS_CONFLICT = 409;
const STATUS_TOO_MANY_REQUESTS = 429;
const STATUS_SERVICE_UNAVAILABLE = 503;
/**
 * Billing changes one account may ask for in ten minutes. Each costs several
 * Paddle calls, against a budget Paddle sets per seller, not per account.
 */
const CHANGE_LIMIT = 20;
const CHANGE_WINDOW_MS = 600_000;
/**
 * Offer lookups one address may make in ten minutes: a page view makes one.
 * Each is a Paddle call against the seller's budget, which no visitor may
 * spend, and a capacity read of every open box host.
 */
const OFFER_LIMIT = 30;
/**
 * Offer lookups every visitor together may make in a minute. Paddle answers a
 * server address 1,000 price previews and 240 other calls a minute, and shuts
 * one that asks for more out for a minute, checkouts included; this keeps the
 * lookups under both. A visitor turned away sees the page as built.
 */
const OFFER_TOTAL_LIMIT = 200;
const OFFER_TOTAL_WINDOW_MS = 60_000;

interface BillingRoutesOptions {
  readonly runServerProgram: typeof runServerProgram;
  readonly authorizeRequest: (request: Request) => Promise<AuthenticatedBrowser | null>;
  readonly logger: Logger;
  readonly trustedProxyHops: number;
}

type BillingFailure =
  | BillingError
  | PaddleError
  | InfrastructureError
  | RateLimitedError
  | WaitlistError;

/**
 * Maps a refused billing change to its answer. Paddle refusing the change
 * itself (a payment that failed, items it will not take) is a conflict the
 * account can act on; Paddle unreachable, or refusing the server's own key, is
 * the deployment's failure.
 */
function mapBillingError(error: BillingFailure) {
  if (error instanceof RateLimitedError) {
    return status(STATUS_TOO_MANY_REQUESTS, { error: 'rate_limited' as const });
  }
  if (error instanceof PaddleError) {
    return error.status === STATUS_BAD_REQUEST || error.status === 422
      ? status(STATUS_CONFLICT, { error: 'billing_refused' as const })
      : status(STATUS_SERVICE_UNAVAILABLE, { error: 'billing_unavailable' as const });
  }
  if (error instanceof WaitlistError) {
    return error.code === 'waitlist_unavailable'
      ? status(STATUS_SERVICE_UNAVAILABLE, { error: error.code })
      : status(STATUS_CONFLICT, { error: error.code });
  }
  if (error instanceof BillingError) {
    switch (error.code) {
      case 'billing_unavailable':
        return status(STATUS_SERVICE_UNAVAILABLE, { error: error.code });
      case 'no_subscription':
        return status(STATUS_NOT_FOUND, { error: error.code });
      default:
        return status(STATUS_CONFLICT, { error: error.code });
    }
  }
  return null;
}

/**
 * Plans, bought and changed through Paddle; `billing-service.ts` holds the
 * model. The account's own routes are authenticated like every other; the
 * webhook is Paddle's, authenticated by its signature; the client token is
 * public, for the website's checkout page.
 */
export function billingRoutesPlugin({
  runServerProgram,
  authorizeRequest,
  logger,
  trustedProxyHops,
}: BillingRoutesOptions) {
  const run = <A>(
    request: Request,
    eventName: string,
    program: Effect.Effect<
      A,
      BillingFailure,
      BillingServiceTag | RateLimitServiceTag | RoomWaitlistServiceTag | RybbitReporterTag
    >,
  ) =>
    runRouteEffect(runServerProgram, program, {
      logger,
      eventName,
      request,
      signal: request.signal,
      mapError: mapBillingError,
    });

  /** A change, within the account's budget, answered with the account's billing as it now is. */
  const change = (
    userId: string,
    apply: (billing: BillingService) => Effect.Effect<void, BillingFailure>,
  ) =>
    Effect.gen(function* () {
      yield* enforceRateLimit(yield* RateLimitServiceTag, [
        { key: `billing:change:${userId}`, limit: CHANGE_LIMIT, windowMs: CHANGE_WINDOW_MS },
      ]);
      const billing = yield* BillingServiceTag;
      yield* apply(billing);
      return yield* billing.read(userId);
    });

  /** A place on the box room waitlist taken or left, answered with the account's billing. */
  const waitlist = (
    userId: string,
    apply: (list: RoomWaitlistService) => Effect.Effect<void, WaitlistError | InfrastructureError>,
  ) =>
    Effect.gen(function* () {
      yield* enforceRateLimit(yield* RateLimitServiceTag, [
        { key: `billing:change:${userId}`, limit: CHANGE_LIMIT, windowMs: CHANGE_WINDOW_MS },
      ]);
      yield* apply(yield* RoomWaitlistServiceTag);
      return yield* (yield* BillingServiceTag).read(userId);
    });

  const errors = {
    401: ApiModels.ErrorResponse,
    404: ApiModels.ErrorResponse,
    409: ApiModels.ErrorResponse,
    429: ApiModels.ErrorResponse,
    503: ApiModels.ErrorResponse,
  };

  return new Elysia({ name: 'billing-routes', normalize: false })
    .get(
      '/api/billing/paddle',
      { response: { 200: ApiModels.PaddleClientResponse, 404: ApiModels.ErrorResponse } },
      async ({ request }) => {
        const clientToken = await runRouteEffect(
          runServerProgram,
          Effect.gen(function* () {
            return (yield* BillingServiceTag).clientToken;
          }),
          { logger, eventName: 'billing_client_token_failed', request, signal: request.signal },
        );
        return clientToken === null
          ? status(STATUS_NOT_FOUND, { error: 'billing_unavailable' as const })
          : { clientToken };
      },
    )
    .get(
      '/api/billing/offer',
      { response: { 200: ApiModels.BillingOfferResponse, ...errors } },
      async ({ request, server }) =>
        run(
          request,
          'billing_offer_failed',
          Effect.gen(function* () {
            yield* enforceRateLimit(yield* RateLimitServiceTag, [
              {
                key: `billing:offer:${resolveRateLimitSource(request, server, trustedProxyHops)}`,
                limit: OFFER_LIMIT,
                windowMs: CHANGE_WINDOW_MS,
              },
              {
                key: 'billing:offer',
                limit: OFFER_TOTAL_LIMIT,
                windowMs: OFFER_TOTAL_WINDOW_MS,
              },
            ]);
            const { locale, room } = yield* (yield* BillingServiceTag).offer(
              resolveClientIp(request, server, trustedProxyHops),
            );
            return { ...(locale ?? { country: null, currency: null }), room };
          }),
        ),
    )
    .post(
      '/api/paddle/webhook',
      {
        // The signature is over the exact bytes Paddle sent.
        parse: 'none',
        response: {
          204: ApiModels.EmptyResponse,
          400: ApiModels.ErrorResponse,
          401: ApiModels.ErrorResponse,
          503: ApiModels.ErrorResponse,
        },
      },
      async ({ request }) => {
        const body = await request.text();
        const answer = await runRouteEffect(
          runServerProgram,
          Effect.gen(function* () {
            const billing = yield* BillingServiceTag;
            if (!billing.verify(request.headers.get('paddle-signature'), body)) {
              return status(STATUS_UNAUTHORIZED, { error: 'signature_invalid' as const });
            }
            const notification = readPaddleNotification(body);
            if (notification === null) {
              return status(STATUS_BAD_REQUEST, { error: 'notification_invalid' as const });
            }
            // A failure is answered 503, and Paddle sends the notification again.
            const purchase = yield* billing.notify(notification);
            // Analytics never fail the notification: Paddle would send it again.
            if (purchase !== null) {
              yield* reportPurchase(
                yield* DatabaseService,
                yield* RybbitReporterTag,
                purchase,
              ).pipe(
                Effect.catch((error) =>
                  logWithLoggerEffect(logger, 'warn', 'rybbit_purchase_failed', {
                    ...errorLogContext(error),
                  }),
                ),
              );
            }
            return null;
          }),
          {
            logger,
            eventName: 'paddle_webhook_failed',
            request,
            signal: request.signal,
            mapError: () =>
              status(STATUS_SERVICE_UNAVAILABLE, { error: 'billing_unavailable' as const }),
          },
        );
        return answer ?? status(STATUS_NO_CONTENT, undefined);
      },
    )
    .group('/api/billing', (api) =>
      api
        .use(authenticatedApiPlugin({ authorizeRequest }))
        .get(
          '',
          { response: { 200: ApiModels.BillingResponse, 401: ApiModels.ErrorResponse } },
          async ({ request, userId }) =>
            runRouteEffect(
              runServerProgram,
              Effect.gen(function* () {
                return yield* (yield* BillingServiceTag).read(userId);
              }),
              { logger, eventName: 'billing_read_failed', request, signal: request.signal },
            ),
        )
        .post(
          '/checkout',
          {
            body: ApiModels.BillingCheckoutBody,
            response: { 200: ApiModels.BillingUrlResponse, ...errors },
          },
          async ({ body, request, server, userId }) =>
            run(
              request,
              'billing_checkout_failed',
              Effect.gen(function* () {
                yield* enforceRateLimit(yield* RateLimitServiceTag, [
                  {
                    key: `billing:change:${userId}`,
                    limit: CHANGE_LIMIT,
                    windowMs: CHANGE_WINDOW_MS,
                  },
                ]);
                const url = yield* (yield* BillingServiceTag).checkout(userId, body.plan, {
                  place: 'checkout',
                  missing: body.missing,
                  userAgent: request.headers.get('user-agent'),
                });
                yield* (yield* RybbitReporterTag).step(
                  'checkout_started',
                  userId,
                  resolveVisitor(request, server, trustedProxyHops),
                  { plan: body.plan },
                );
                return { url };
              }),
            ),
        )
        .put(
          '/plan',
          {
            body: ApiModels.BillingPlanBody,
            response: { 200: ApiModels.BillingResponse, ...errors },
          },
          async ({ body, request, userId }) =>
            run(
              request,
              'billing_plan_failed',
              change(userId, (billing) => billing.changePlan(userId, body.plan)),
            ),
        )
        .put(
          '/pools',
          {
            body: ApiModels.BillingPoolsBody,
            response: { 200: ApiModels.BillingResponse, ...errors },
          },
          async ({ body, request, userId }) =>
            run(
              request,
              'billing_pools_failed',
              change(userId, (billing) => billing.setExtraQuarters(userId, body.extraQuarters)),
            ),
        )
        .put(
          '/machines',
          {
            body: ApiModels.BillingMachinesBody,
            response: { 200: ApiModels.BillingResponse, ...errors },
          },
          async ({ body, request, userId }) =>
            run(
              request,
              'billing_machines_failed',
              change(userId, (billing) => billing.setExtraMachines(userId, body.extraMachines)),
            ),
        )
        .post(
          '/portal',
          { response: { 200: ApiModels.BillingUrlResponse, ...errors } },
          async ({ request, userId }) =>
            run(
              request,
              'billing_portal_failed',
              Effect.gen(function* () {
                return { url: yield* (yield* BillingServiceTag).portal(userId) };
              }),
            ),
        )
        .post(
          '/waitlist',
          {
            body: ApiModels.BillingWaitlistBody,
            response: { 200: ApiModels.BillingResponse, ...errors },
          },
          async ({ body, request, userId }) =>
            run(
              request,
              'billing_waitlist_failed',
              waitlist(userId, (list) => list.join(userId, body.quarters)),
            ),
        )
        .delete(
          '/waitlist',
          { response: { 200: ApiModels.BillingResponse, ...errors } },
          async ({ request, userId }) =>
            run(
              request,
              'billing_waitlist_failed',
              waitlist(userId, (list) => list.leave(userId)),
            ),
        )
        .post(
          '/refund',
          { response: { 200: ApiModels.BillingResponse, ...errors } },
          async ({ request, userId }) =>
            run(
              request,
              'billing_refund_failed',
              change(userId, (billing) => billing.refund(userId)),
            ),
        ),
    );
}
