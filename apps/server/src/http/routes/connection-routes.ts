import {
  CONNECTION_ID_PATTERN,
  CONNECTOR_JOB_ID_PATTERN,
  CONNECTOR_POLL_WAIT_MAX_SECONDS,
} from '@merkur/shared/api-schema';
import { Effect } from 'effect';
import { Elysia, status, t } from 'elysia';

import type { Logger } from '../../logger';
import type { runServerProgram } from '../../runtime';
import type { AuthenticatedBrowser } from '../../services/auth-service';
import { BoxHostError, BoxHostUnconfiguredError } from '../../services/box-host-service';
import {
  ConnectionConflictError,
  ConnectionLimitError,
  ConnectionNotFoundError,
  ConnectionRenewingError,
  ConnectionsNeedBoxesError,
  ConnectionsServiceTag,
  ConnectorHostsBusyError,
  ConnectorJobNotFoundError,
  ConnectorJobRunningError,
  ConnectorJobsLimitError,
} from '../../services/connections-service';
import {
  SecretBoxNotFoundError,
  SecretDeliveryConflictError,
  SecretDeliveryUnauthorizedError,
} from '../../services/secret-deliveries';
import { ApiModels } from '../api-models';
import { authenticatedApiPlugin } from '../authenticated-api';
import { runRouteEffect } from '../effect-route';

const STATUS_NO_CONTENT = 204;
const STATUS_FORBIDDEN = 403;
const STATUS_NOT_FOUND = 404;
const STATUS_CONFLICT = 409;
const STATUS_TOO_MANY_REQUESTS = 429;
const STATUS_SERVICE_UNAVAILABLE = 503;
/** Seconds a long poll's socket may idle past the wait it asked the host for. */
const POLL_IDLE_MARGIN_SECONDS = 15;

interface ConnectionRoutesOptions {
  readonly runServerProgram: typeof runServerProgram;
  readonly authorizeRequest: (request: Request) => Promise<AuthenticatedBrowser | null>;
  readonly logger: Logger;
}

const ConnectionParams = t.Object({ id: t.String({ pattern: CONNECTION_ID_PATTERN }) });
const JobParams = t.Object({ jobId: t.String({ pattern: CONNECTOR_JOB_ID_PATTERN }) });
/**
 * `after` is the last index the browser holds, -1 for none; `wait` the seconds
 * the host may hold the poll open for a message, at most 25.
 */
const PollQuery = t.Object({
  after: t.Optional(t.String({ pattern: '^(?:-1|0|[1-9][0-9]{0,5})$' })),
  wait: t.Optional(t.String({ pattern: '^(?:[0-9]|1[0-9]|2[0-5])$' })),
});

const WriteResponses = {
  204: ApiModels.EmptyResponse,
  401: ApiModels.ErrorResponse,
  403: ApiModels.ErrorResponse,
  404: ApiModels.ErrorResponse,
  409: ApiModels.ErrorResponse,
};

const JobResponses = {
  401: ApiModels.ErrorResponse,
  404: ApiModels.ErrorResponse,
  409: ApiModels.ErrorResponse,
  503: ApiModels.ErrorResponse,
};

/**
 * An account's AI subscription connections, as ciphertext, and the connector
 * jobs that sign in to them and renew them. A connection write carries the
 * deliveries that bring it to the account's boxes and lands whole or not at
 * all; a job's messages are relayed between the browser and its box host,
 * sealed to keys the server does not hold.
 */
export function connectionRoutesPlugin({
  runServerProgram,
  authorizeRequest,
  logger,
}: ConnectionRoutesOptions) {
  const options = (request: Request, eventName: string) => ({
    logger,
    eventName,
    request,
    signal: request.signal,
    mapError: mapConnectionError,
  });

  return new Elysia({ name: 'connection-routes', normalize: false }).group('/api', (api) =>
    api
      .use(authenticatedApiPlugin({ authorizeRequest }))
      .get(
        '/connections',
        {
          response: {
            200: ApiModels.ConnectionsResponse,
            401: ApiModels.ErrorResponse,
            403: ApiModels.ErrorResponse,
          },
        },
        async ({ request, userId }) =>
          runRouteEffect(
            runServerProgram,
            Effect.gen(function* () {
              return yield* (yield* ConnectionsServiceTag).list(userId);
            }),
            options(request, 'connection_list_failed'),
          ),
      )
      .post(
        '/connections',
        { body: ApiModels.ConnectionCreateBody, response: WriteResponses },
        async ({ body, delegationId, request, userId }) =>
          runRouteEffect(
            runServerProgram,
            Effect.gen(function* () {
              const { deliveries, index, ...connection } = body;
              yield* (yield* ConnectionsServiceTag).create(
                { userId, delegationId },
                connection,
                index,
                deliveries,
              );
              return status(STATUS_NO_CONTENT, undefined);
            }),
            options(request, 'connection_create_failed'),
          ),
      )
      .put(
        '/connections/:id',
        {
          params: ConnectionParams,
          body: ApiModels.ConnectionUpdateBody,
          response: WriteResponses,
        },
        async ({ body, delegationId, params, request, userId }) =>
          runRouteEffect(
            runServerProgram,
            Effect.gen(function* () {
              const { deliveries, index, ...connection } = body;
              yield* (yield* ConnectionsServiceTag).update(
                { userId, delegationId },
                params.id,
                connection,
                index,
                deliveries,
              );
              return status(STATUS_NO_CONTENT, undefined);
            }),
            options(request, 'connection_update_failed'),
          ),
      )
      .post(
        '/connections/:id/lease',
        {
          params: ConnectionParams,
          body: ApiModels.ConnectionLeaseBody,
          response: {
            200: ApiModels.ConnectionLeaseResponse,
            401: ApiModels.ErrorResponse,
            403: ApiModels.ErrorResponse,
            404: ApiModels.ErrorResponse,
            409: ApiModels.ErrorResponse,
          },
        },
        async ({ body, params, request, userId }) =>
          runRouteEffect(
            runServerProgram,
            Effect.gen(function* () {
              const connections = yield* ConnectionsServiceTag;
              return {
                renewingUntil: yield* connections.lease(userId, params.id, body.version),
              };
            }),
            options(request, 'connection_lease_failed'),
          ),
      )
      .delete(
        '/connections/:id',
        {
          params: ConnectionParams,
          body: ApiModels.ConnectionDeleteBody,
          response: WriteResponses,
        },
        async ({ body, delegationId, params, request, userId }) =>
          runRouteEffect(
            runServerProgram,
            Effect.gen(function* () {
              yield* (yield* ConnectionsServiceTag).remove(
                { userId, delegationId },
                params.id,
                body.index,
                body.deliveries,
              );
              return status(STATUS_NO_CONTENT, undefined);
            }),
            options(request, 'connection_delete_failed'),
          ),
      )
      .post(
        '/connections/jobs/reserve',
        {
          body: ApiModels.ConnectorJobReserveBody,
          response: {
            200: ApiModels.ConnectorJobReservedResponse,
            401: ApiModels.ErrorResponse,
            403: ApiModels.ErrorResponse,
            409: ApiModels.ErrorResponse,
            429: ApiModels.ErrorResponse,
            503: ApiModels.ErrorResponse,
          },
        },
        async ({ body, request, userId }) =>
          runRouteEffect(
            runServerProgram,
            Effect.gen(function* () {
              const connections = yield* ConnectionsServiceTag;
              return yield* connections.reserveJob(userId, body.provider, body.kind);
            }),
            options(request, 'connector_job_reserve_failed'),
          ),
      )
      .post(
        '/connections/jobs/:jobId/start',
        {
          params: JobParams,
          body: ApiModels.ConnectorJobStartBody,
          response: { 200: ApiModels.ConnectorJobStartedResponse, ...JobResponses },
        },
        async ({ body, params, request, userId }) =>
          runRouteEffect(
            runServerProgram,
            Effect.gen(function* () {
              const connections = yield* ConnectionsServiceTag;
              return yield* connections.startJob(userId, params.jobId, body.ciphertext);
            }),
            options(request, 'connector_job_start_failed'),
          ),
      )
      .post(
        '/connections/jobs/:jobId/messages',
        {
          params: JobParams,
          body: ApiModels.ConnectorJobMessageBody,
          response: { 204: ApiModels.EmptyResponse, ...JobResponses },
        },
        async ({ body, params, request, userId }) =>
          runRouteEffect(
            runServerProgram,
            Effect.gen(function* () {
              const connections = yield* ConnectionsServiceTag;
              yield* connections.sendJobMessage(userId, params.jobId, body.sealed);
              return status(STATUS_NO_CONTENT, undefined);
            }),
            options(request, 'connector_job_message_failed'),
          ),
      )
      .get(
        '/connections/jobs/:jobId/messages',
        {
          params: JobParams,
          query: PollQuery,
          response: { 200: ApiModels.ConnectorJobMessagesResponse, ...JobResponses },
        },
        async ({ params, query, request, server, userId }) => {
          const wait =
            query.wait === undefined ? CONNECTOR_POLL_WAIT_MAX_SECONDS : Number(query.wait);
          // The host holds the poll open; the socket must outlast it.
          server?.timeout(request, wait + POLL_IDLE_MARGIN_SECONDS);
          return runRouteEffect(
            runServerProgram,
            Effect.gen(function* () {
              const connections = yield* ConnectionsServiceTag;
              const after = query.after === undefined ? -1 : Number(query.after);
              return yield* connections.pollJob(userId, params.jobId, after, wait);
            }),
            options(request, 'connector_job_poll_failed'),
          );
        },
      )
      .delete(
        '/connections/jobs/:jobId',
        { params: JobParams, response: { 204: ApiModels.EmptyResponse, ...JobResponses } },
        async ({ params, request, userId }) =>
          runRouteEffect(
            runServerProgram,
            Effect.gen(function* () {
              yield* (yield* ConnectionsServiceTag).cancelJob(userId, params.jobId);
              return status(STATUS_NO_CONTENT, undefined);
            }),
            options(request, 'connector_job_cancel_failed'),
          ),
      ),
  );
}

function mapConnectionError(cause: unknown) {
  if (cause instanceof ConnectionsNeedBoxesError) {
    return status(STATUS_FORBIDDEN, { error: 'connections_need_boxes' });
  }
  if (cause instanceof ConnectionNotFoundError) {
    return status(STATUS_NOT_FOUND, { error: 'connection_not_found' });
  }
  if (cause instanceof ConnectionConflictError) {
    return status(STATUS_CONFLICT, {
      error: cause.reason === 'exists' ? 'connection_exists' : 'connection_stale',
    });
  }
  if (cause instanceof SecretDeliveryConflictError) {
    return status(STATUS_CONFLICT, { error: 'connection_stale' });
  }
  if (cause instanceof ConnectionLimitError) {
    return status(STATUS_CONFLICT, { error: 'connection_limit' });
  }
  if (cause instanceof ConnectionRenewingError) {
    return status(STATUS_CONFLICT, { error: 'connection_renewing' });
  }
  if (cause instanceof SecretBoxNotFoundError) {
    return status(STATUS_NOT_FOUND, { error: 'box_not_found' });
  }
  if (cause instanceof SecretDeliveryUnauthorizedError) {
    return status(STATUS_FORBIDDEN, { error: 'secret_delivery_unauthorized' });
  }
  if (cause instanceof ConnectorJobNotFoundError) {
    return status(STATUS_NOT_FOUND, { error: 'connection_job_not_found' });
  }
  if (cause instanceof ConnectorJobRunningError) {
    return status(STATUS_CONFLICT, { error: 'connection_job_running' });
  }
  if (cause instanceof ConnectorJobsLimitError) {
    return status(STATUS_TOO_MANY_REQUESTS, { error: 'connection_jobs_limit' });
  }
  if (cause instanceof ConnectorHostsBusyError) {
    return status(STATUS_SERVICE_UNAVAILABLE, { error: 'connection_hosts_busy' });
  }
  if (cause instanceof BoxHostError) {
    // The host has forgotten the job: it ended, was cancelled, or outlived its limit.
    if (cause.status === STATUS_NOT_FOUND) {
      return status(STATUS_NOT_FOUND, { error: 'connection_job_not_found' });
    }
    if (cause.message === 'connector_job_exists') {
      return status(STATUS_CONFLICT, { error: 'connection_job_started' });
    }
    return status(STATUS_SERVICE_UNAVAILABLE, { error: 'box_host_unavailable' });
  }
  if (cause instanceof BoxHostUnconfiguredError) {
    return status(STATUS_SERVICE_UNAVAILABLE, { error: 'box_host_unavailable' });
  }
  return null;
}
