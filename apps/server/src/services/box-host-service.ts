import { createHmac, X509Certificate } from 'node:crypto';

import {
  type BoxSize,
  BoxSize as BoxSizeSchema,
  type ConnectionProvider,
  type ConnectorJobKind,
  ConnectorJobMessagesResponse,
  ConnectorJobStartedResponse,
} from '@merkur/shared/api-schema';
import { compileCheck } from '@merkur/shared/schema-check';
import { Context, Data, Effect, Layer } from 'effect';
import { t } from 'elysia';
import type { Kysely } from 'kysely';

import { ServerConfigService } from '../config';
import { DatabaseService } from '../db/client';
import type { DatabaseSchema } from '../db/types';
import { type InfrastructureError, infrastructureError } from './errors';

/**
 * Client for the box host's lifecycle service.
 *
 * Deliberately thin: the box host owns every policy decision (image, limits,
 * capacity), so this forwards the size the account asked for and normalizes the
 * answer, and nothing else.
 *
 * A box runs its own Merkur daemon and appears as its own device, so there is
 * no per-box command channel here — only lifecycle: create, start, stop, delete.
 */

export class BoxHostError extends Data.TaggedError('BoxHostError')<{
  readonly operation: string;
  readonly message: string;
  readonly status?: number;
  /** The two figures of a `snapshot_too_large` refusal, when the host sent them. */
  readonly tooLarge?: { readonly bytes: number; readonly allowedBytes: number };
}> {}

/** Set when no host can be asked: box hosting has no token key, or no host takes the box. */
export class BoxHostUnconfiguredError extends Data.TaggedError('BoxHostUnconfiguredError')<{
  readonly operation: string;
  readonly hostId: string | null;
}> {}

/** A snapshot as the box host keeps it. */
export interface HostSnapshot {
  readonly id: string;
  readonly size: BoxSize;
  readonly bytes: number;
  /**
   * The ZFS GUID of the base image its stored disk is incremental from, or null
   * until the host has copied it off itself whole: base, disk and config.
   */
  readonly base: string | null;
}

/** Where an export of a snapshot's disk stands on its host. */
export type HostExportState =
  | { readonly state: 'preparing' }
  | { readonly state: 'ready'; readonly bytes: number }
  | { readonly state: 'failed'; readonly detail: string }
  | { readonly state: 'absent' };

/** The shape the box host answers a snapshot with, checked before it is believed. */
/** The figures a host sends with `snapshot_too_large`. */
const isSnapshotTooLarge = compileCheck(
  t.Object({
    error: t.Literal('snapshot_too_large'),
    bytes: t.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    allowedBytes: t.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  }),
);

/** The part of a host's `/capacity` answer placement reads: guaranteed vCPUs. */
const isHostCapacity = compileCheck(
  t.Object({
    threads: t.Object({
      total: t.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
      reserved: t.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    }),
  }),
);

/** A base's ZFS GUID as the host prints it. */
const BASE_GUID = '^\\d{1,20}$';

const isHostSnapshot = compileCheck(
  t.Object({
    id: t.String(),
    size: BoxSizeSchema,
    bytes: t.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    base: t.Union([t.String({ pattern: BASE_GUID }), t.Null()]),
  }),
);

const isHostExportState = compileCheck(
  t.Union([
    t.Object({ state: t.Literal('preparing') }),
    t.Object({
      state: t.Literal('ready'),
      bytes: t.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    }),
    t.Object({ state: t.Literal('failed'), detail: t.String() }),
    t.Object({ state: t.Literal('absent') }),
  ]),
);

/**
 * A restore can bring a base image and a disk down from the store. The host
 * answers once the snapshot is back, so the call waits that long.
 */
const RESTORE_TIMEOUT_MS = 30 * 60 * 1_000;

/** A poll's answer, held to the schema the browser holds it to before it is relayed. */
const isConnectorMessages = compileCheck(ConnectorJobMessagesResponse);

/** A started job's answer: its id, and the host's nonce exactly as the browser will check it. */
const isConnectorJobStarted = compileCheck(
  t.Object({ jobId: t.String(), hostNonce: ConnectorJobStartedResponse.properties.hostNonce }),
);

export interface CreatedBox {
  readonly boxId: string;
  /** The host that made it, whose link request the sealed code answers. */
  readonly hostId: string;
  /**
   * The code the box's daemon emitted, sealed by the box host to the browser's
   * link request. Only that browser opens it and approves it with the account
   * password; the server holds no key to it.
   */
  readonly sealedLinkCode: string;
}

/** The host's 32-byte nonce, 1 to 256 bytes of code and a 16-byte tag, as unpadded base64url. */
const SEALED_LINK_CODE = /^[A-Za-z0-9_-]{66,406}$/u;

/**
 * The box hosts, each a row of `box_hosts` addressed by its id. A box and its
 * snapshots live on one host, recorded with them, and every call names it;
 * the host's origin is read from its row on each call, so a host an operator
 * adds is used from its insert on.
 */
export interface BoxHostService {
  /** The hosts a new box may go to, in the order they were added: every host not closed. */
  openHostIds(): Effect.Effect<readonly string[], InfrastructureError>;
  /** Threads the host can still guarantee a new box, as it reports them now. */
  freeThreads(
    hostId: string,
  ): Effect.Effect<number, BoxHostError | BoxHostUnconfiguredError | InfrastructureError>;
  createLinked(
    hostId: string,
    boxId: string,
    size: BoxSize,
    linkToken: string,
    /** The browser's link request to this host's certified key. */
    linkKeyCiphertext: string,
    /** The snapshot the box starts from, or null for the clean base image. */
    snapshotId: string | null,
  ): Effect.Effect<CreatedBox, BoxHostError | BoxHostUnconfiguredError | InfrastructureError>;
  /**
   * Saves a box as snapshot `snapshotId` if its stored stream fits in
   * `allowedBytes`, the room the account has left. A snapshot that does not
   * fit answers `snapshot_too_large` and leaves nothing behind.
   */
  saveSnapshot(
    hostId: string,
    boxId: string,
    snapshotId: string,
    allowedBytes: number,
  ): Effect.Effect<HostSnapshot, BoxHostError | BoxHostUnconfiguredError | InfrastructureError>;
  /** Every snapshot the host keeps, with whether each is copied off it yet. */
  snapshots(
    hostId: string,
  ): Effect.Effect<
    readonly HostSnapshot[],
    BoxHostError | BoxHostUnconfiguredError | InfrastructureError
  >;
  /**
   * Deletes a snapshot off the host and, if it is still there, on it; one that
   * has left the host needs only its id. An exact 404 means it is already gone.
   */
  removeSnapshot(
    hostId: string,
    snapshotId: string,
  ): Effect.Effect<void, BoxHostError | BoxHostUnconfiguredError | InfrastructureError>;
  /**
   * Removes a wholly stored snapshot from the host, freeing its disk; the
   * store keeps it. An exact 404 means it has left already.
   */
  archiveSnapshot(
    hostId: string,
    snapshotId: string,
  ): Effect.Effect<void, BoxHostError | BoxHostUnconfiguredError | InfrastructureError>;
  /** Brings an archived snapshot back onto the host, stopped, against its base. */
  restoreSnapshot(
    hostId: string,
    snapshotId: string,
    base: string,
  ): Effect.Effect<HostSnapshot, BoxHostError | BoxHostUnconfiguredError | InfrastructureError>;
  /** Starts writing a snapshot's disk as a compressed image, and answers where it stands. */
  startExport(
    hostId: string,
    exportId: string,
    snapshotId: string,
    base: string,
  ): Effect.Effect<HostExportState, BoxHostError | BoxHostUnconfiguredError | InfrastructureError>;
  exportState(
    hostId: string,
    exportId: string,
  ): Effect.Effect<HostExportState, BoxHostError | BoxHostUnconfiguredError | InfrastructureError>;
  /**
   * The prepared export's bytes, whole or the one range asked for, as the
   * host's own response: status, length, range and body pass through.
   */
  downloadExport(
    hostId: string,
    exportId: string,
    range: string | null,
  ): Effect.Effect<Response, BoxHostError | BoxHostUnconfiguredError | InfrastructureError>;
  /** Deletes a prepared export; an exact 404 means it is already gone. */
  removeExport(
    hostId: string,
    exportId: string,
  ): Effect.Effect<void, BoxHostError | BoxHostUnconfiguredError | InfrastructureError>;
  /**
   * Deletes a base image from the host's store. The host refuses with
   * `base_in_use` (409) while a snapshot there is stored, or being stored,
   * against it.
   */
  removeBase(
    hostId: string,
    base: string,
  ): Effect.Effect<void, BoxHostError | BoxHostUnconfiguredError | InfrastructureError>;
  /**
   * Starts a stopped box. A stopped box keeps its share of the host, so the
   * host never refuses this for capacity.
   */
  start(
    hostId: string,
    boxId: string,
  ): Effect.Effect<void, BoxHostError | BoxHostUnconfiguredError | InfrastructureError>;
  /** Stops a running box, keeping its disk and its share of the host; stopped already is done. */
  stop(
    hostId: string,
    boxId: string,
  ): Effect.Effect<void, BoxHostError | BoxHostUnconfiguredError | InfrastructureError>;
  /**
   * Destroys a box. A box the host does not have is already removed: its
   * exact 404 is the proof, and any other refusal is an error the caller must
   * not read as absence.
   */
  remove(
    hostId: string,
    boxId: string,
  ): Effect.Effect<void, BoxHostError | BoxHostUnconfiguredError | InfrastructureError>;
  /**
   * Starts a connector job: the host launches its throwaway container and
   * accepts the browser's channel to its certified link key, answering the
   * fresh nonce it adds to the channel (base64url), which the browser binds to.
   * The host refuses `connector_capacity` when it runs as many jobs as it takes.
   */
  startConnectorJob(
    hostId: string,
    job: ConnectorJobStart,
  ): Effect.Effect<string, BoxHostError | BoxHostUnconfiguredError | InfrastructureError>;
  /** Hands the job one message the browser sealed; the server cannot read it. */
  sendConnectorMessage(
    hostId: string,
    jobId: string,
    sealed: string,
  ): Effect.Effect<void, BoxHostError | BoxHostUnconfiguredError | InfrastructureError>;
  /** The job's sealed messages after index `after`, waiting up to `waitSeconds` for one. */
  pollConnectorMessages(
    hostId: string,
    jobId: string,
    after: number,
    waitSeconds: number,
  ): Effect.Effect<
    ConnectorJobMessagesResponse,
    BoxHostError | BoxHostUnconfiguredError | InfrastructureError
  >;
  /** Aborts the job and destroys its container; an exact 404 means it is already gone. */
  cancelConnectorJob(
    hostId: string,
    jobId: string,
  ): Effect.Effect<void, BoxHostError | BoxHostUnconfiguredError | InfrastructureError>;
}

/** What the box host is told to start a connector job with. */
export interface ConnectorJobStart {
  readonly jobId: string;
  readonly provider: ConnectionProvider;
  readonly kind: ConnectorJobKind;
  /** The browser's ML-KEM-1024 encapsulation to the host's certified link key. */
  readonly ciphertext: string;
}

export class BoxHostServiceTag extends Context.Service<BoxHostServiceTag, BoxHostService>()(
  'BoxHostService',
) {}

export const BoxHostServiceLive = Layer.effect(
  BoxHostServiceTag,
  Effect.gen(function* () {
    const config = yield* ServerConfigService;
    return createBoxHostService({
      db: yield* DatabaseService,
      tokenKey: config.boxHostTokenKey,
      timeoutMs: config.boxHostTimeoutMs,
      serverOrigin: config.publicOrigin,
    });
  }),
);

export interface BoxHostOptions {
  readonly db: Kysely<DatabaseSchema>;
  /** `BOX_HOST_TOKEN_KEY`; `undefined` turns box hosting off. */
  readonly tokenKey: Uint8Array | undefined;
  readonly timeoutMs: number;
  readonly serverOrigin: string;
}

/** What a `box_hosts` row says about a host: everything its calls are sent on. */
export interface BoxHostIdentity {
  readonly id: string;
  readonly origin: string;
  /** The host's self-signed TLS certificate, PEM: the only one accepted from it. */
  readonly certificate: string;
}

/**
 * The bearer token a box host accepts (its `BOXD_API_TOKEN`): HMAC-SHA-512
 * under the deployment's box host key, domain-separated, over the host's id,
 * origin and certificate (as DER), in unpadded base64url. It commits to every
 * field the server sends a call on, so a row changed to point a host's calls
 * at another address or certificate derives a token no host accepts, and one
 * host's token opens no other. Throws on a certificate that does not parse.
 */
export function boxHostToken(key: Uint8Array, host: BoxHostIdentity): string {
  const der = new X509Certificate(host.certificate).raw;
  return createHmac('sha512', key)
    .update(`merkur-box-host-token\0${host.id}\0${host.origin}\0`)
    .update(der)
    .digest('base64url');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function createBoxHostService(options: BoxHostOptions): BoxHostService {
  const { db, tokenKey } = options;

  /** The host's row and the token its calls carry. */
  const hostOf = Effect.fnUntraced(function* (hostId: string, operation: string) {
    if (tokenKey === undefined) return yield* new BoxHostUnconfiguredError({ operation, hostId });
    const row = yield* Effect.tryPromise({
      try: () =>
        db
          .selectFrom('box_hosts')
          .select(['id', 'origin', 'certificate'])
          .where('id', '=', hostId)
          .executeTakeFirst(),
      catch: infrastructureError('box-host', 'read-host'),
    });
    if (row === undefined) return yield* new BoxHostUnconfiguredError({ operation, hostId });
    const token = yield* Effect.try({
      try: () => boxHostToken(tokenKey, row),
      catch: () => new BoxHostError({ operation, message: 'box host certificate unreadable' }),
    });
    return { row, token };
  });

  /**
   * A download from the host, its response handed on unread: the body is a
   * disk image of up to hundreds of gigabytes, streamed to the browser as it
   * arrives. Only the headers are waited for.
   */
  const stream = Effect.fnUntraced(function* (
    hostId: string,
    operation: string,
    path: string,
    range: string | null,
  ) {
    const { row, token } = yield* hostOf(hostId, operation);
    const headers = new Headers({ authorization: `Bearer ${token}` });
    // A resumed download asks for the bytes it is missing.
    if (range !== null) headers.set('range', range);
    const response = yield* Effect.tryPromise({
      try: () =>
        fetch(new URL(path, row.origin), {
          tls: { ca: row.certificate },
          method: 'GET',
          headers,
        }),
      catch: (cause) =>
        new BoxHostError({
          operation,
          message: cause instanceof Error ? cause.message : String(cause),
        }),
    }).pipe(
      Effect.timeoutOrElse({
        duration: options.timeoutMs,
        orElse: () => new BoxHostError({ operation, message: 'box host request timed out' }),
      }),
    );
    if (!response.ok && response.status !== 416) {
      const text = yield* Effect.promise(() => response.text().catch(() => ''));
      return yield* new BoxHostError({
        operation,
        message: text.slice(0, 200),
        status: response.status,
      });
    }
    return response;
  });

  const request = Effect.fnUntraced(function* (
    hostId: string,
    operation: string,
    path: string,
    init: { method: string; body?: unknown; timeoutMs?: number },
  ) {
    const { row, token } = yield* hostOf(hostId, operation);
    return yield* Effect.tryPromise({
      try: async (signal) => {
        const response = await fetch(new URL(path, row.origin), {
          // The host's own certificate is the only trust anchor: no public CA
          // and no DNS name can stand in for it.
          tls: { ca: row.certificate },
          method: init.method,
          headers: {
            authorization: `Bearer ${token}`,
            ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          body: init.body === undefined ? undefined : JSON.stringify(init.body),
          signal,
        });
        const text = await response.text();

        if (!response.ok) {
          // The box host returns a stable machine code; surface it rather than the body,
          // so the route can map "at capacity" differently from "host is down".
          let reason = text.slice(0, 200);
          let tooLarge: { readonly bytes: number; readonly allowedBytes: number } | undefined;
          try {
            const parsed: unknown = JSON.parse(text);
            if (isRecord(parsed) && typeof parsed.error === 'string') reason = parsed.error;
            if (isSnapshotTooLarge(parsed)) {
              tooLarge = { bytes: parsed.bytes, allowedBytes: parsed.allowedBytes };
            }
          } catch {
            // Non-JSON body; the truncated text is the best available detail.
          }
          throw new BoxHostError({ operation, message: reason, status: response.status, tooLarge });
        }

        try {
          const body: unknown = JSON.parse(text);
          return body;
        } catch {
          return null;
        }
      },
      catch: (cause) =>
        cause instanceof BoxHostError
          ? cause
          : new BoxHostError({
              operation,
              message: cause instanceof Error ? cause.message : String(cause),
            }),
    }).pipe(
      Effect.timeoutOrElse({
        duration: init.timeoutMs ?? options.timeoutMs,
        orElse: () => new BoxHostError({ operation, message: 'box host request timed out' }),
      }),
    );
  });

  /** A delete the host may already have done: its exact 404 is the same answer as done. */
  const removeGone = (hostId: string, operation: string, path: string) =>
    request(hostId, operation, path, { method: 'DELETE' }).pipe(
      Effect.asVoid,
      Effect.catchTag('BoxHostError', (error) =>
        error.status === 404 ? Effect.void : Effect.fail(error),
      ),
    );

  return {
    openHostIds() {
      if (tokenKey === undefined) return Effect.succeed([]);
      return Effect.tryPromise({
        try: () =>
          db
            .selectFrom('box_hosts')
            .select('id')
            .where('closed_at', 'is', null)
            .orderBy('added_at')
            .orderBy('id')
            .execute(),
        catch: infrastructureError('box-host', 'list-open'),
      }).pipe(Effect.map((rows) => rows.map((row) => row.id)));
    },

    createLinked(hostId, boxId, size, linkToken, linkKeyCiphertext, snapshotId) {
      return request(hostId, 'createLinked', '/boxes/linked', {
        method: 'POST',
        body: {
          name: boxId,
          size,
          snapshotId,
          serverOrigin: options.serverOrigin,
          linkToken,
          linkKeyCiphertext,
        },
      }).pipe(
        Effect.flatMap((body) => {
          const sealedLinkCode =
            isRecord(body) && typeof body.sealedLinkCode === 'string' ? body.sealedLinkCode : '';
          if (!SEALED_LINK_CODE.test(sealedLinkCode)) {
            return new BoxHostError({
              operation: 'createLinked',
              message: 'box host returned no sealed link code',
            });
          }
          return Effect.succeed({ boxId, hostId, sealedLinkCode });
        }),
      );
    },

    freeThreads(hostId) {
      return request(hostId, 'capacity', '/capacity', { method: 'GET' }).pipe(
        Effect.flatMap((body) =>
          isHostCapacity(body)
            ? Effect.succeed(Math.max(0, body.threads.total - body.threads.reserved))
            : new BoxHostError({ operation: 'capacity', message: 'box host returned no capacity' }),
        ),
      );
    },

    saveSnapshot(hostId, boxId, snapshotId, allowedBytes) {
      return request(hostId, 'saveSnapshot', `/boxes/${encodeURIComponent(boxId)}/snapshots`, {
        method: 'POST',
        body: { snapshotId, allowedBytes },
      }).pipe(
        Effect.flatMap((body) => {
          return isHostSnapshot(body) && body.id === snapshotId
            ? Effect.succeed(body)
            : new BoxHostError({
                operation: 'saveSnapshot',
                message: 'box host returned no snapshot',
              });
        }),
      );
    },

    snapshots(hostId) {
      return request(hostId, 'snapshots', '/snapshots', { method: 'GET' }).pipe(
        Effect.flatMap((body) => {
          return Array.isArray(body) && body.every(isHostSnapshot)
            ? Effect.succeed(body)
            : new BoxHostError({ operation: 'snapshots', message: 'box host returned no list' });
        }),
      );
    },

    removeSnapshot(hostId, snapshotId) {
      return removeGone(hostId, 'removeSnapshot', `/snapshots/${encodeURIComponent(snapshotId)}`);
    },

    archiveSnapshot(hostId, snapshotId) {
      return request(
        hostId,
        'archiveSnapshot',
        `/snapshots/${encodeURIComponent(snapshotId)}/archive`,
        { method: 'POST' },
      ).pipe(
        Effect.asVoid,
        // Gone from the host already: archived by a pass whose answer was lost.
        Effect.catchTag('BoxHostError', (error) =>
          error.status === 404 ? Effect.void : Effect.fail(error),
        ),
      );
    },

    restoreSnapshot(hostId, snapshotId, base) {
      return request(
        hostId,
        'restoreSnapshot',
        `/snapshots/${encodeURIComponent(snapshotId)}/restore`,
        { method: 'POST', body: { base }, timeoutMs: RESTORE_TIMEOUT_MS },
      ).pipe(
        Effect.flatMap((body) =>
          isHostSnapshot(body) && body.id === snapshotId
            ? Effect.succeed(body)
            : new BoxHostError({
                operation: 'restoreSnapshot',
                message: 'box host returned no snapshot',
              }),
        ),
      );
    },

    startExport(hostId, exportId, snapshotId, base) {
      return request(hostId, 'startExport', `/exports/${encodeURIComponent(exportId)}`, {
        method: 'POST',
        body: { snapshotId, base },
      }).pipe(
        Effect.flatMap((body) =>
          isHostExportState(body)
            ? Effect.succeed(body)
            : new BoxHostError({ operation: 'startExport', message: 'box host returned no state' }),
        ),
      );
    },

    exportState(hostId, exportId) {
      return request(hostId, 'exportState', `/exports/${encodeURIComponent(exportId)}/state`, {
        method: 'GET',
      }).pipe(
        Effect.flatMap((body) =>
          isHostExportState(body)
            ? Effect.succeed(body)
            : new BoxHostError({ operation: 'exportState', message: 'box host returned no state' }),
        ),
      );
    },

    downloadExport(hostId, exportId, range) {
      return stream(hostId, 'downloadExport', `/exports/${encodeURIComponent(exportId)}`, range);
    },

    removeExport(hostId, exportId) {
      return removeGone(hostId, 'removeExport', `/exports/${encodeURIComponent(exportId)}`);
    },

    removeBase(hostId, base) {
      return request(hostId, 'removeBase', `/bases/${encodeURIComponent(base)}`, {
        method: 'DELETE',
      }).pipe(Effect.asVoid);
    },

    start(hostId, boxId) {
      return request(hostId, 'start', `/boxes/${encodeURIComponent(boxId)}/start`, {
        method: 'POST',
      }).pipe(Effect.asVoid);
    },

    stop(hostId, boxId) {
      return request(hostId, 'stop', `/boxes/${encodeURIComponent(boxId)}/stop`, {
        method: 'POST',
      }).pipe(Effect.asVoid);
    },

    remove(hostId, boxId) {
      return removeGone(hostId, 'remove', `/boxes/${encodeURIComponent(boxId)}`);
    },

    startConnectorJob(hostId, job) {
      return request(hostId, 'startConnectorJob', '/connector-jobs', {
        method: 'POST',
        body: {
          jobId: job.jobId,
          provider: job.provider,
          kind: job.kind,
          origin: options.serverOrigin,
          ciphertext: job.ciphertext,
        },
      }).pipe(
        Effect.flatMap((body) =>
          isConnectorJobStarted(body) && body.jobId === job.jobId
            ? Effect.succeed(body.hostNonce)
            : new BoxHostError({
                operation: 'startConnectorJob',
                message: 'box host returned no connector job',
              }),
        ),
      );
    },

    sendConnectorMessage(hostId, jobId, sealed) {
      return request(
        hostId,
        'sendConnectorMessage',
        `/connector-jobs/${encodeURIComponent(jobId)}/messages`,
        { method: 'POST', body: { sealed } },
      ).pipe(Effect.asVoid);
    },

    pollConnectorMessages(hostId, jobId, after, waitSeconds) {
      const query = new URLSearchParams({ after: String(after), wait: String(waitSeconds) });
      return request(
        hostId,
        'pollConnectorMessages',
        `/connector-jobs/${encodeURIComponent(jobId)}/messages?${query}`,
        // The host holds the request open up to `waitSeconds` before it answers.
        { method: 'GET', timeoutMs: waitSeconds * 1_000 + options.timeoutMs },
      ).pipe(
        Effect.flatMap((body) =>
          isConnectorMessages(body) && body.messages.every((message) => message.index > after)
            ? Effect.succeed(body)
            : new BoxHostError({
                operation: 'pollConnectorMessages',
                message: 'box host returned no connector messages',
              }),
        ),
      );
    },

    cancelConnectorJob(hostId, jobId) {
      return removeGone(
        hostId,
        'cancelConnectorJob',
        `/connector-jobs/${encodeURIComponent(jobId)}`,
      );
    },
  };
}
