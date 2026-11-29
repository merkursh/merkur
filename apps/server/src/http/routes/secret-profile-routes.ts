import { SECRET_PROFILE_ID_PATTERN } from '@merkur/shared/api-schema';
import { Effect } from 'effect';
import { Elysia, status, t } from 'elysia';

import type { Logger } from '../../logger';
import type { runServerProgram } from '../../runtime';
import type { AuthenticatedBrowser } from '../../services/auth-service';
import {
  SecretBoxNotFoundError,
  SecretDeliveryConflictError,
  SecretDeliveryUnauthorizedError,
} from '../../services/secret-deliveries';
import {
  SecretProfileConflictError,
  SecretProfileLimitError,
  SecretProfileNotFoundError,
  SecretProfileServiceTag,
} from '../../services/secret-profile-service';
import { ApiModels } from '../api-models';
import { authenticatedApiPlugin } from '../authenticated-api';
import { runRouteEffect } from '../effect-route';

const STATUS_NO_CONTENT = 204;
const STATUS_FORBIDDEN = 403;
const STATUS_NOT_FOUND = 404;
const STATUS_CONFLICT = 409;

interface SecretProfileRoutesOptions {
  readonly runServerProgram: typeof runServerProgram;
  readonly authorizeRequest: (request: Request) => Promise<AuthenticatedBrowser | null>;
  readonly logger: Logger;
}

const ProfileParams = t.Object({ id: t.String({ pattern: SECRET_PROFILE_ID_PATTERN }) });
const WriteResponses = {
  204: ApiModels.EmptyResponse,
  401: ApiModels.ErrorResponse,
  403: ApiModels.ErrorResponse,
  404: ApiModels.ErrorResponse,
  409: ApiModels.ErrorResponse,
};

/**
 * An account's secret profiles, as ciphertext, and the deliveries sealed to its
 * boxes. Every write that changes what a box holds carries that box's delivery,
 * sealed in the browser, and lands whole or not at all.
 */
export function secretProfileRoutesPlugin({
  runServerProgram,
  authorizeRequest,
  logger,
}: SecretProfileRoutesOptions) {
  const options = (request: Request, eventName: string) => ({
    logger,
    eventName,
    request,
    signal: request.signal,
    mapError: mapSecretProfileError,
  });

  return new Elysia({ name: 'secret-profile-routes', normalize: false }).group('/api', (api) =>
    api
      .use(authenticatedApiPlugin({ authorizeRequest }))
      .get(
        '/secret-profiles',
        { response: { 200: ApiModels.SecretProfileListResponse, 401: ApiModels.ErrorResponse } },
        async ({ request, userId, delegationId }) =>
          runRouteEffect(
            runServerProgram,
            Effect.gen(function* () {
              const profiles = yield* SecretProfileServiceTag;
              return yield* profiles.list({ userId, delegationId });
            }),
            options(request, 'secret_profile_list_failed'),
          ),
      )
      .post(
        '/secret-profiles',
        {
          body: ApiModels.SecretProfileCreateBody,
          response: {
            204: ApiModels.EmptyResponse,
            401: ApiModels.ErrorResponse,
            409: ApiModels.ErrorResponse,
          },
        },
        async ({ body, request, userId, delegationId }) =>
          runRouteEffect(
            runServerProgram,
            Effect.gen(function* () {
              const profiles = yield* SecretProfileServiceTag;
              const { id, index, ...profile } = body;
              yield* profiles.create({ userId, delegationId }, id, profile, index);
              return status(STATUS_NO_CONTENT, undefined);
            }),
            options(request, 'secret_profile_create_failed'),
          ),
      )
      .put(
        '/secret-profiles',
        { body: ApiModels.SecretProfileWriteBody, response: WriteResponses },
        async ({ body, delegationId, request, userId }) =>
          runRouteEffect(
            runServerProgram,
            Effect.gen(function* () {
              const profiles = yield* SecretProfileServiceTag;
              yield* profiles.write(
                { userId, delegationId },
                body.profiles,
                body.index,
                body.deliveries,
              );
              return status(STATUS_NO_CONTENT, undefined);
            }),
            options(request, 'secret_profile_write_failed'),
          ),
      )
      .delete(
        '/secret-profiles/:id',
        {
          params: ProfileParams,
          body: ApiModels.SecretProfileDeleteBody,
          response: WriteResponses,
        },
        async ({ body, delegationId, params, request, userId }) =>
          runRouteEffect(
            runServerProgram,
            Effect.gen(function* () {
              const profiles = yield* SecretProfileServiceTag;
              yield* profiles.remove(
                { userId, delegationId },
                params.id,
                body.index,
                body.deliveries,
              );
              return status(STATUS_NO_CONTENT, undefined);
            }),
            options(request, 'secret_profile_delete_failed'),
          ),
      ),
  );
}

function mapSecretProfileError(cause: unknown) {
  if (cause instanceof SecretProfileNotFoundError) {
    return status(STATUS_NOT_FOUND, { error: 'secret_profile_not_found' });
  }
  if (cause instanceof SecretBoxNotFoundError) {
    return status(STATUS_NOT_FOUND, { error: 'box_not_found' });
  }
  if (cause instanceof SecretDeliveryUnauthorizedError) {
    return status(STATUS_FORBIDDEN, { error: 'secret_delivery_unauthorized' });
  }
  if (cause instanceof SecretProfileLimitError) {
    return status(STATUS_CONFLICT, { error: 'secret_profile_limit' });
  }
  if (cause instanceof SecretProfileConflictError || cause instanceof SecretDeliveryConflictError) {
    return status(STATUS_CONFLICT, { error: 'secret_profile_stale' });
  }
  return null;
}
