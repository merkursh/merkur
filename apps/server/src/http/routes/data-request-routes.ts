import { Effect } from 'effect';
import { Elysia, status, t } from 'elysia';

import type { Logger } from '../../logger';
import type { runServerProgram } from '../../runtime';
import type { AuthenticatedBrowser } from '../../services/auth-service';
import { BoxHostError, BoxHostUnconfiguredError } from '../../services/box-host-service';
import {
  DataExportNotFoundError,
  DataRequestError,
  type DataRequestErrorCode,
  type DataRequestService,
  DataRequestServiceTag,
} from '../../services/data-request-service';
import type { InfrastructureError } from '../../services/errors';
import { ApiModels } from '../api-models';
import { authenticatedApiPlugin } from '../authenticated-api';
import { runRouteEffect } from '../effect-route';

interface DataRequestRoutesOptions {
  readonly runServerProgram: typeof runServerProgram;
  readonly authorizeRequest: (request: Request) => Promise<AuthenticatedBrowser | null>;
  readonly logger: Logger;
}

const STATUS_BAD_REQUEST = 400;
const STATUS_NOT_FOUND = 404;
const STATUS_CONFLICT = 409;
const STATUS_UNAVAILABLE = 503;

const EXPORT_ID = t.String({ pattern: '^[a-z0-9]{8,40}$' });

/** What a refused transfer change answers. */
const REQUEST_STATUS: Readonly<
  Record<
    DataRequestErrorCode,
    typeof STATUS_BAD_REQUEST | typeof STATUS_NOT_FOUND | typeof STATUS_CONFLICT
  >
> = {
  no_plan: STATUS_CONFLICT,
  not_requested: STATUS_NOT_FOUND,
  already_requested: STATUS_CONFLICT,
  extension_used: STATUS_CONFLICT,
  extension_invalid: STATUS_BAD_REQUEST,
  transition_over: STATUS_CONFLICT,
};

/** Every failure a transfer route's program can end in. */
type DataRequestRouteError =
  | DataRequestError
  | DataExportNotFoundError
  | BoxHostError
  | BoxHostUnconfiguredError
  | InfrastructureError;

function mapDataRequestError(error: DataRequestRouteError) {
  if (error instanceof DataRequestError) {
    return status(REQUEST_STATUS[error.code], { error: error.code });
  }
  if (error instanceof DataExportNotFoundError) {
    return status(STATUS_NOT_FOUND, { error: 'data_export_not_found' });
  }
  if (error instanceof BoxHostError || error instanceof BoxHostUnconfiguredError) {
    return status(STATUS_UNAVAILABLE, { error: 'box_host_unavailable' });
  }
  return null;
}

/** Runs `use` with the data request service, as one route's program. */
const withService = <A, E extends DataRequestRouteError>(
  use: (service: DataRequestService) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    return yield* use(yield* DataRequestServiceTag);
  });

/**
 * Taking the account's data elsewhere (`data-request-service.ts`): the
 * request, its one extension, the owner's confirmation that the switch is
 * done or that the data should be erased, the account document, and a ticket
 * for each prepared disk image.
 */
export function dataRequestRoutesPlugin({
  runServerProgram,
  authorizeRequest,
  logger,
}: DataRequestRoutesOptions) {
  const run = <A, E extends DataRequestRouteError>(
    request: Request,
    eventName: string,
    program: Effect.Effect<A, E, DataRequestServiceTag>,
  ) =>
    runRouteEffect(runServerProgram, program, {
      logger,
      eventName,
      request,
      signal: request.signal,
      mapError: mapDataRequestError,
    });
  const errors = {
    400: ApiModels.ErrorResponse,
    401: ApiModels.ErrorResponse,
    404: ApiModels.ErrorResponse,
    409: ApiModels.ErrorResponse,
    503: ApiModels.ErrorResponse,
  };
  const statusResponse = { response: { 200: ApiModels.DataRequestStatus, ...errors } };

  return new Elysia({ name: 'data-request-routes', normalize: false }).group('/api', (api) =>
    api
      .use(authenticatedApiPlugin({ authorizeRequest }))
      .get('/account/data-request', statusResponse, ({ request, userId }) =>
        run(
          request,
          'data_request_status_failed',
          withService((service) => service.status(userId)),
        ),
      )
      .post('/account/data-request', statusResponse, ({ request, userId }) =>
        run(
          request,
          'data_request_failed',
          withService((service) => service.request(userId)),
        ),
      )
      .post(
        '/account/data-request/extension',
        { body: ApiModels.DataRequestExtendBody, ...statusResponse },
        ({ body, request, userId }) =>
          run(
            request,
            'data_request_extend_failed',
            withService((service) => service.extend(userId, body.until)),
          ),
      )
      .post('/account/data-request/completion', statusResponse, ({ request, userId }) =>
        run(
          request,
          'data_request_complete_failed',
          withService((service) =>
            service.complete(userId).pipe(Effect.andThen(service.status(userId))),
          ),
        ),
      )
      .get(
        '/account/data-export.json',
        { response: { 200: ApiModels.AccountExport, ...errors } },
        ({ request, userId }) =>
          run(
            request,
            'account_export_failed',
            withService((service) => service.accountExport(userId)),
          ),
      )
      .post(
        '/account/data-exports/:id/ticket',
        {
          params: t.Object({ id: EXPORT_ID }),
          response: { 200: ApiModels.DataExportTicketResponse, ...errors },
        },
        ({ params, request, userId }) =>
          run(
            request,
            'data_export_ticket_failed',
            withService((service) =>
              service.ticket(userId, params.id).pipe(
                Effect.map((ticket) => ({
                  url: `/api/data-exports/${params.id}?ticket=${encodeURIComponent(ticket)}`,
                })),
              ),
            ),
          ),
      ),
  );
}

/**
 * The download of one prepared disk image, opened by its ticket alone, so a
 * plain link saves it: a browser following a link sends no bearer token. The
 * host's ranged response passes through, so a broken download resumes from
 * where it stopped with a fresh ticket.
 */
export function dataExportDownloadPlugin({
  runServerProgram,
  logger,
}: Omit<DataRequestRoutesOptions, 'authorizeRequest'>) {
  return new Elysia({ name: 'data-export-download', normalize: false }).get(
    '/api/data-exports/:id',
    {
      params: t.Object({ id: EXPORT_ID }),
      query: t.Object({ ticket: t.String({ maxLength: 400 }) }),
    },
    ({ params, query, request }) =>
      runRouteEffect(
        runServerProgram,
        withService((service) =>
          service.download(params.id, query.ticket, request.headers.get('range')).pipe(
            Effect.map(({ response, name }) => {
              const headers = new Headers({
                'content-type': 'application/zstd',
                // The snapshot's own name, kept to characters every file system takes.
                'content-disposition': `attachment; filename="${name.replace(/[^\w.-]+/g, '_')}.img.zst"`,
                'cache-control': 'no-store',
              });
              for (const header of ['content-length', 'content-range', 'accept-ranges']) {
                const value = response.headers.get(header);
                if (value !== null) headers.set(header, value);
              }
              return new Response(response.body, { status: response.status, headers });
            }),
          ),
        ),
        {
          logger,
          eventName: 'data_export_download_failed',
          request,
          signal: request.signal,
          mapError: mapDataRequestError,
        },
      ),
  );
}
