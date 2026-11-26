import { Effect } from 'effect';
import { Elysia, status, t } from 'elysia';

import type { Logger } from '../../logger';
import type { runServerProgram } from '../../runtime';
import type { AuthenticatedBrowser } from '../../services/auth-service';
import { BoxHostError, BoxHostUnconfiguredError } from '../../services/box-host-service';
import {
  BoxSnapshotServiceTag,
  SnapshotCountError,
  SnapshotNameTakenError,
  SnapshotNotFoundError,
  SnapshotSourceError,
  SnapshotTooLargeError,
} from '../../services/box-snapshot-service';
import { ApiModels } from '../api-models';
import { authenticatedApiPlugin } from '../authenticated-api';
import { runRouteEffect } from '../effect-route';

const STATUS_CREATED = 201;
const STATUS_NO_CONTENT = 204;
const STATUS_NOT_FOUND = 404;
const STATUS_CONFLICT = 409;
const STATUS_SERVICE_UNAVAILABLE = 503;

interface SnapshotRoutesOptions {
  readonly runServerProgram: typeof runServerProgram;
  readonly authorizeRequest: (request: Request) => Promise<AuthenticatedBrowser | null>;
  readonly logger: Logger;
}

const SnapshotParams = t.Object({ id: t.String({ minLength: 1, maxLength: 64 }) });
const DeviceParams = t.Object({ id: t.String({ minLength: 1, maxLength: 128 }) });
const SnapshotNameBody = t.Object({ name: ApiModels.SnapshotName });

/**
 * An account's box snapshots: list them with the allowance they count
 * against, save a box as one, rename one, delete one.
 */
export function snapshotRoutesPlugin({
  runServerProgram,
  authorizeRequest,
  logger,
}: SnapshotRoutesOptions) {
  const options = (request: Request, eventName: string) => ({
    logger,
    eventName,
    request,
    signal: request.signal,
    mapError: mapSnapshotError,
  });

  return new Elysia({ name: 'snapshot-routes', normalize: false }).group('/api', (api) =>
    api
      .use(authenticatedApiPlugin({ authorizeRequest }))
      .get(
        '/snapshots',
        { response: { 200: ApiModels.SnapshotListResponse, 401: ApiModels.ErrorResponse } },
        async ({ request, userId }) =>
          runRouteEffect(
            runServerProgram,
            Effect.gen(function* () {
              const snapshots = yield* BoxSnapshotServiceTag;
              return yield* snapshots.list(userId);
            }),
            options(request, 'snapshot_list_failed'),
          ),
      )
      .post(
        '/devices/:id/snapshots',
        {
          params: DeviceParams,
          body: SnapshotNameBody,
          response: {
            201: ApiModels.BoxSnapshot,
            401: ApiModels.ErrorResponse,
            404: ApiModels.ErrorResponse,
            409: t.Union([ApiModels.SnapshotTooLargeResponse, ApiModels.ErrorResponse]),
            503: ApiModels.ErrorResponse,
          },
        },
        async ({ body, params, request, userId }) =>
          runRouteEffect(
            runServerProgram,
            Effect.gen(function* () {
              const snapshots = yield* BoxSnapshotServiceTag;
              const saved = yield* snapshots.save(userId, params.id, body.name);
              return status(STATUS_CREATED, saved);
            }),
            options(request, 'snapshot_save_failed'),
          ),
      )
      .patch(
        '/snapshots/:id',
        {
          params: SnapshotParams,
          body: SnapshotNameBody,
          response: {
            204: ApiModels.EmptyResponse,
            401: ApiModels.ErrorResponse,
            404: ApiModels.ErrorResponse,
            409: ApiModels.ErrorResponse,
          },
        },
        async ({ body, params, request, userId }) =>
          runRouteEffect(
            runServerProgram,
            Effect.gen(function* () {
              const snapshots = yield* BoxSnapshotServiceTag;
              yield* snapshots.rename(userId, params.id, body.name);
              return status(STATUS_NO_CONTENT, undefined);
            }),
            options(request, 'snapshot_rename_failed'),
          ),
      )
      .delete(
        '/snapshots/:id',
        {
          params: SnapshotParams,
          response: {
            204: ApiModels.EmptyResponse,
            401: ApiModels.ErrorResponse,
            404: ApiModels.ErrorResponse,
          },
        },
        async ({ params, request, userId }) =>
          runRouteEffect(
            runServerProgram,
            Effect.gen(function* () {
              const snapshots = yield* BoxSnapshotServiceTag;
              yield* snapshots.remove(userId, params.id);
              return status(STATUS_NO_CONTENT, undefined);
            }),
            options(request, 'snapshot_delete_failed'),
          ),
      ),
  );
}

function mapSnapshotError(cause: unknown) {
  if (cause instanceof SnapshotTooLargeError) {
    return status(STATUS_CONFLICT, {
      error: 'snapshot_too_large' as const,
      bytes: cause.bytes,
      allowedBytes: cause.allowedBytes,
    });
  }
  if (cause instanceof SnapshotNameTakenError) {
    return status(STATUS_CONFLICT, { error: 'snapshot_name_taken' });
  }
  if (cause instanceof SnapshotCountError) {
    return status(STATUS_CONFLICT, { error: 'snapshot_limit' });
  }
  if (cause instanceof SnapshotNotFoundError) {
    return status(STATUS_NOT_FOUND, { error: 'snapshot_not_found' });
  }
  if (cause instanceof SnapshotSourceError) {
    return status(STATUS_NOT_FOUND, { error: 'box_not_found' });
  }
  if (cause instanceof BoxHostError || cause instanceof BoxHostUnconfiguredError) {
    return status(STATUS_SERVICE_UNAVAILABLE, { error: 'box_host_unavailable' });
  }
  return null;
}
