import { WAITLIST_ROOM_QUARTERS } from '@merkur/shared/api-schema';
import { Data, Effect } from 'effect';
import { Elysia, status } from 'elysia';

import type { Logger } from '../../logger';
import type { runServerProgram } from '../../runtime';
import { normalizeAccountIdentifier } from '../../services/account-identifier';
import type { InfrastructureError } from '../../services/errors';
import {
  enforceRateLimitFailClosed,
  RateLimitedError,
  RateLimitServiceTag,
} from '../../services/rate-limit-service';
import type { RedisError } from '../../services/redis-service';
import { RoomWaitlistServiceTag, WaitlistError } from '../../services/room-waitlist';
import { ApiModels } from '../api-models';
import { resolveRateLimitSource } from '../client-ip';
import { runRouteEffect } from '../effect-route';

const STATUS_NO_CONTENT = 204;
const STATUS_BAD_REQUEST = 400;
const STATUS_CONFLICT = 409;
const STATUS_TOO_MANY_REQUESTS = 429;
const STATUS_SERVICE_UNAVAILABLE = 503;

const WINDOW_MS = 600_000;
/** Codes one source may have mailed in ten minutes: a visitor asks once, or again after a typo. */
const CODE_SOURCE_LIMIT = 5;
/** Codes one address may be mailed in ten minutes, whoever asks: nobody fills a stranger's inbox. */
const CODE_ADDRESS_LIMIT = 3;
/** Codes every visitor together may have mailed in a minute, under the mail budget. */
const CODE_TOTAL_LIMIT = 60;
const CODE_TOTAL_WINDOW_MS = 60_000;
/**
 * Confirmations one source may try in ten minutes. A code itself takes five
 * guesses (`WAITLIST_CODE_MAX_ATTEMPTS`); this bounds one source across codes.
 */
const CONFIRM_SOURCE_LIMIT = 20;

interface WaitlistRoutesOptions {
  readonly runServerProgram: typeof runServerProgram;
  readonly logger: Logger;
  readonly trustedProxyHops: number;
}

type WaitlistFailure = WaitlistError | RateLimitedError | RedisError | InfrastructureError;

/** An address no mail reaches, refused before anything is counted or sent. */
class AddressInvalid extends Data.TaggedError('AddressInvalid') {}

function mapWaitlistError(error: WaitlistFailure | AddressInvalid) {
  if (error instanceof AddressInvalid) {
    return status(STATUS_BAD_REQUEST, { error: 'address_invalid' as const });
  }
  if (error instanceof RateLimitedError) {
    return status(STATUS_TOO_MANY_REQUESTS, { error: 'rate_limited' as const });
  }
  if (error instanceof WaitlistError) {
    return error.code === 'waitlist_unavailable'
      ? status(STATUS_SERVICE_UNAVAILABLE, { error: error.code })
      : status(STATUS_CONFLICT, { error: error.code });
  }
  return null;
}

/**
 * The website's waitlist for box room the hosts have sold out
 * (`room-waitlist.ts`): a visitor's address, then the code mailed to it. Both
 * are CORS simple requests, a form posted without credentials
 * (`website-cors.ts`), and answer nothing about whether the address is on the
 * list. An account joins from its Billing tab instead (`billing-routes.ts`).
 */
export function waitlistRoutesPlugin({
  runServerProgram,
  logger,
  trustedProxyHops,
}: WaitlistRoutesOptions) {
  const errors = {
    400: ApiModels.ErrorResponse,
    409: ApiModels.ErrorResponse,
    429: ApiModels.ErrorResponse,
    503: ApiModels.ErrorResponse,
  };

  /** The address as an account would spell it, or a refusal for one no mail reaches. */
  const normalized = (address: string) => {
    const spelled = normalizeAccountIdentifier('email', address);
    return spelled === null ? Effect.fail(new AddressInvalid()) : Effect.succeed(spelled);
  };

  /** Runs a post's program and answers 204 once it is done, or the refusal it failed with. */
  const answered = async (
    request: Request,
    eventName: string,
    program: Effect.Effect<
      void,
      WaitlistFailure | AddressInvalid,
      RateLimitServiceTag | RoomWaitlistServiceTag
    >,
  ) => {
    const answer = await runRouteEffect(runServerProgram, Effect.as(program, null), {
      logger,
      eventName,
      request,
      signal: request.signal,
      mapError: mapWaitlistError,
    });
    return answer ?? status(STATUS_NO_CONTENT, undefined);
  };

  return new Elysia({ name: 'waitlist-routes', normalize: false })
    .post(
      '/api/waitlist',
      {
        body: ApiModels.WaitlistJoinBody,
        response: { 204: ApiModels.EmptyResponse, ...errors },
      },
      ({ body, request, server }) =>
        answered(
          request,
          'waitlist_code_failed',
          Effect.gen(function* () {
            const address = yield* normalized(body.address);
            yield* enforceRateLimitFailClosed(yield* RateLimitServiceTag, [
              {
                key: `waitlist:code:${resolveRateLimitSource(request, server, trustedProxyHops)}`,
                limit: CODE_SOURCE_LIMIT,
                windowMs: WINDOW_MS,
              },
              {
                key: `waitlist:code:addr:${address}`,
                limit: CODE_ADDRESS_LIMIT,
                windowMs: WINDOW_MS,
              },
              { key: 'waitlist:code', limit: CODE_TOTAL_LIMIT, windowMs: CODE_TOTAL_WINDOW_MS },
            ]);
            yield* (yield* RoomWaitlistServiceTag).requestCode(
              address,
              WAITLIST_ROOM_QUARTERS[body.room],
            );
          }),
        ),
    )
    .post(
      '/api/waitlist/confirm',
      {
        body: ApiModels.WaitlistConfirmBody,
        response: { 204: ApiModels.EmptyResponse, ...errors },
      },
      ({ body, request, server }) =>
        answered(
          request,
          'waitlist_confirm_failed',
          Effect.gen(function* () {
            const address = yield* normalized(body.address);
            yield* enforceRateLimitFailClosed(yield* RateLimitServiceTag, [
              {
                key: `waitlist:confirm:${resolveRateLimitSource(request, server, trustedProxyHops)}`,
                limit: CONFIRM_SOURCE_LIMIT,
                windowMs: WINDOW_MS,
              },
            ]);
            yield* (yield* RoomWaitlistServiceTag).confirm(address, body.code);
          }),
        ),
    );
}
