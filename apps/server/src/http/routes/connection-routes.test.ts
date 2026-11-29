import { describe, expect, test } from 'bun:test';
import { Effect, Layer } from 'effect';
import { Elysia } from 'elysia';

import { createLogger } from '../../logger';
import type { runServerProgram } from '../../runtime';
import { BoxHostError } from '../../services/box-host-service';
import {
  ConnectionConflictError,
  ConnectionLimitError,
  ConnectionNotFoundError,
  ConnectionRenewingError,
  ConnectionsNeedBoxesError,
  type ConnectionsService,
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
import { apiErrorPlugin } from '../api-errors';
import { connectionRoutesPlugin } from './connection-routes';

const CONNECTION = 'c'.repeat(32);
const JOB = 'd'.repeat(32);
const RECORD = {
  id: CONNECTION,
  provider: 'codex',
  label: 'Codex',
  nonce: 'A'.repeat(16),
  ciphertext: 'B'.repeat(40),
  renewAt: 1_000,
  expiresAt: 2_000,
} as const;
const DELIVERY = {
  deviceId: 'box-1',
  revision: 2,
  challenge: Buffer.alloc(32, 2).toString('base64url'),
  epoch: 3,
  sealed: 'A'.repeat(Math.ceil((1_600 * 4) / 3)),
  certificate: '{"delegationId":"d-1"}',
  signature: Buffer.alloc(4_627, 1).toString('base64url'),
};
const KEM_CIPHERTEXT = Buffer.alloc(1_568, 7).toString('base64url');
const HOST_NONCE = Buffer.alloc(32, 3).toString('base64url');
/** The authenticated browser a write names, as the routes pass it on. */
const BROWSER = { userId: 'user-1', delegationId: 'd-1' };
/** A signed secrets index, as the browser writes it; the service checks the signature. */
const INDEX = {
  version: 3,
  nonce: 'A'.repeat(16),
  ciphertext: 'C'.repeat(40),
  certificate: '{"delegationId":"d-1"}',
  signature: Buffer.alloc(4_627, 2).toString('base64url'),
};

function makeApp(connections: Partial<ConnectionsService>, signedIn = true) {
  const unexpected = () => Effect.die(new Error('unexpected connections call'));
  const service: ConnectionsService = {
    list: unexpected,
    create: unexpected,
    update: unexpected,
    lease: unexpected,
    remove: unexpected,
    reserveJob: unexpected,
    startJob: unexpected,
    sendJobMessage: unexpected,
    pollJob: unexpected,
    cancelJob: unexpected,
    ...connections,
  };
  const layer = Layer.succeed(ConnectionsServiceTag, service);
  // SAFETY: the routes need only the connections service, which `layer` provides.
  const run = ((program) =>
    Effect.runPromise(
      // SAFETY: as above, `layer` provides every service these routes ask for.
      Effect.provide(program as Effect.Effect<unknown, unknown, never>, layer),
    )) as typeof runServerProgram;
  return new Elysia({ normalize: false }).use(apiErrorPlugin).use(
    connectionRoutesPlugin({
      runServerProgram: run,
      authorizeRequest: async () =>
        signedIn
          ? { userId: 'user-1', delegationId: 'd-1', delegationExpiresAt: Date.now() + 60_000 }
          : null,
      logger: createLogger('connection-routes-test'),
    }),
  );
}

const HEADERS = { 'content-type': 'application/json', authorization: 'Bearer token' };

/** A JSON request body, as a browser would send it. */
type JsonValue = string | number | boolean | null | readonly JsonValue[] | JsonBody;
interface JsonBody {
  readonly [key: string]: JsonValue;
}

function request(method: string, path: string, body?: JsonBody): Request {
  const init: RequestInit = { method, headers: HEADERS };
  if (body !== undefined) init.body = JSON.stringify(body);
  return new Request(`http://merkur.test${path}`, init);
}

/** Every error a connections route maps to an answer. */
type Refusal =
  | ConnectionsNeedBoxesError
  | ConnectionNotFoundError
  | ConnectionConflictError
  | SecretDeliveryConflictError
  | ConnectionLimitError
  | ConnectionRenewingError
  | SecretBoxNotFoundError
  | SecretDeliveryUnauthorizedError
  | ConnectorJobNotFoundError
  | ConnectorJobRunningError
  | ConnectorJobsLimitError
  | ConnectorHostsBusyError
  | BoxHostError;

describe('connection routes', () => {
  test('writes reach the service with what the browser sealed', async () => {
    const calls: unknown[] = [];
    const app = makeApp({
      create: (...args) => Effect.sync(() => void calls.push(['create', ...args])),
      update: (...args) => Effect.sync(() => void calls.push(['update', ...args])),
      remove: (...args) => Effect.sync(() => void calls.push(['remove', ...args])),
      lease: (...args) =>
        Effect.sync(() => {
          calls.push(['lease', ...args]);
          return 9_000;
        }),
    });
    const update = { version: 2, nonce: RECORD.nonce, ciphertext: RECORD.ciphertext };
    const times = { renewAt: 3_000, expiresAt: 4_000 };
    const answers = [
      await app.handle(
        request('POST', '/api/connections', { ...RECORD, index: INDEX, deliveries: [DELIVERY] }),
      ),
      await app.handle(
        request('PUT', `/api/connections/${CONNECTION}`, {
          ...update,
          ...times,
          index: INDEX,
          deliveries: [DELIVERY],
        }),
      ),
      await app.handle(request('POST', `/api/connections/${CONNECTION}/lease`, { version: 2 })),
      await app.handle(
        request('DELETE', `/api/connections/${CONNECTION}`, {
          index: INDEX,
          deliveries: [DELIVERY],
        }),
      ),
    ];
    expect(answers.map((answer) => answer.status)).toEqual([204, 204, 200, 204]);
    expect(await answers[2]?.json()).toEqual({ renewingUntil: 9_000 });
    expect(calls).toEqual([
      ['create', BROWSER, RECORD, INDEX, [DELIVERY]],
      ['update', BROWSER, CONNECTION, { ...update, ...times }, INDEX, [DELIVERY]],
      ['lease', 'user-1', CONNECTION, 2],
      ['remove', BROWSER, CONNECTION, INDEX, [DELIVERY]],
    ]);
  });

  test('a job is reserved, started, relayed and cancelled for the signed-in account', async () => {
    const calls: unknown[] = [];
    const messages = { messages: [{ index: 0, sealed: 'A'.repeat(40) }], done: false };
    const app = makeApp({
      reserveJob: (...args) =>
        Effect.sync(() => {
          calls.push(['reserve', ...args]);
          return { jobId: JOB, hostId: 'host-a' };
        }),
      startJob: (...args) =>
        Effect.sync(() => {
          calls.push(['start', ...args]);
          return { hostNonce: HOST_NONCE };
        }),
      sendJobMessage: (...args) => Effect.sync(() => void calls.push(['send', ...args])),
      pollJob: (...args) =>
        Effect.sync(() => {
          calls.push(['poll', ...args]);
          return messages;
        }),
      cancelJob: (...args) => Effect.sync(() => void calls.push(['cancel', ...args])),
    });
    const reserved = await app.handle(
      request('POST', '/api/connections/jobs/reserve', { provider: 'claude', kind: 'sign-in' }),
    );
    expect(await reserved.json()).toEqual({ jobId: JOB, hostId: 'host-a' });
    const base = `/api/connections/jobs/${JOB}`;
    const started = await app.handle(
      request('POST', `${base}/start`, { ciphertext: KEM_CIPHERTEXT }),
    );
    expect([started.status, await started.json()]).toEqual([200, { hostNonce: HOST_NONCE }]);
    const statuses = [
      (await app.handle(request('POST', `${base}/messages`, { sealed: 'S'.repeat(40) }))).status,
    ];
    const polled = await app.handle(request('GET', `${base}/messages?after=0&wait=5`));
    expect(await polled.json()).toEqual(messages);
    await app.handle(request('GET', `${base}/messages`));
    statuses.push((await app.handle(request('DELETE', base))).status);
    expect(statuses).toEqual([204, 204]);
    expect(calls).toEqual([
      ['reserve', 'user-1', 'claude', 'sign-in'],
      ['start', 'user-1', JOB, KEM_CIPHERTEXT],
      ['send', 'user-1', JOB, 'S'.repeat(40)],
      ['poll', 'user-1', JOB, 0, 5],
      // Unasked, a poll starts before the first message and waits the longest.
      ['poll', 'user-1', JOB, -1, 25],
      ['cancel', 'user-1', JOB],
    ]);
  });

  test('each refusal has its own answer', async () => {
    const answer = async (error: Refusal) => {
      // SAFETY: every connections route maps errors through one mapper, so the
      // reserve route stands in for whichever route raises `error`; the
      // service's narrower signature for reserve is not what is under test.
      const app = makeApp({ reserveJob: () => Effect.fail(error as never) });
      const response = await app.handle(
        request('POST', '/api/connections/jobs/reserve', { provider: 'codex', kind: 'renew' }),
      );
      return [response.status, await response.json()];
    };
    const cases: [Refusal, number, string][] = [
      [new ConnectionsNeedBoxesError(), 403, 'connections_need_boxes'],
      [new ConnectionNotFoundError({ connectionId: CONNECTION }), 404, 'connection_not_found'],
      [new ConnectionConflictError({ reason: 'version' }), 409, 'connection_stale'],
      [new ConnectionConflictError({ reason: 'exists' }), 409, 'connection_exists'],
      [new SecretDeliveryConflictError(), 409, 'connection_stale'],
      [new ConnectionLimitError({ limit: 16 }), 409, 'connection_limit'],
      [new ConnectionRenewingError({ renewingUntil: 1 }), 409, 'connection_renewing'],
      [new SecretBoxNotFoundError({ deviceId: 'box-1' }), 404, 'box_not_found'],
      [
        new SecretDeliveryUnauthorizedError({ deviceId: 'box-1' }),
        403,
        'secret_delivery_unauthorized',
      ],
      [new ConnectorJobNotFoundError({ jobId: JOB }), 404, 'connection_job_not_found'],
      [new ConnectorJobRunningError(), 409, 'connection_job_running'],
      [new ConnectorJobsLimitError({ limit: 20 }), 429, 'connection_jobs_limit'],
      [new ConnectorHostsBusyError(), 503, 'connection_hosts_busy'],
      [
        new BoxHostError({ operation: 'pollConnectorMessages', message: 'gone', status: 404 }),
        404,
        'connection_job_not_found',
      ],
      [
        new BoxHostError({ operation: 'startConnectorJob', message: 'down' }),
        503,
        'box_host_unavailable',
      ],
    ];
    for (const [error, status, code] of cases) {
      expect(await answer(error)).toEqual([status, { error: code }]);
    }
  });

  test('malformed ids, providers, sizes and polls are refused before the service runs', async () => {
    const app = makeApp({});
    for (const body of [
      { ...RECORD, id: 'not-hex', index: INDEX, deliveries: [] },
      { ...RECORD, provider: 'gemini', index: INDEX, deliveries: [] },
      { ...RECORD, nonce: 'short', index: INDEX, deliveries: [] },
      { ...RECORD, label: '', index: INDEX, deliveries: [] },
      { ...RECORD, index: INDEX, deliveries: [{ ...DELIVERY, sealed: 'AAAA' }] },
      { ...RECORD, index: INDEX, deliveries: [{ ...DELIVERY, epoch: 0 }] },
      { ...RECORD, index: { ...INDEX, version: 0 }, deliveries: [] },
      // A connection written without the index that names it.
      { ...RECORD, deliveries: [] },
      { ...RECORD },
    ]) {
      expect((await app.handle(request('POST', '/api/connections', body))).status).toBe(400);
    }
    expect(
      (await app.handle(request('POST', `/api/connections/${CONNECTION}/lease`, { version: 0 })))
        .status,
    ).toBe(400);
    expect(
      (
        await app.handle(
          request('POST', '/api/connections/jobs/reserve', { provider: 'codex', kind: 'login' }),
        )
      ).status,
    ).toBe(400);
    const base = `/api/connections/jobs/${JOB}`;
    for (const [method, path, body] of [
      ['POST', `${base}/start`, { ciphertext: 'AAAA' }],
      ['POST', `${base}/messages`, { sealed: '' }],
      ['POST', '/api/connections/jobs/NOT-A-JOB/messages', { sealed: 'S'.repeat(40) }],
      ['GET', `${base}/messages?wait=26`, undefined],
      ['GET', `${base}/messages?after=-2`, undefined],
    ] as const) {
      expect((await app.handle(request(method, path, body))).status).toBe(400);
    }
  });

  test('a request without a session is refused', async () => {
    const app = makeApp({}, false);
    for (const [method, path] of [
      ['GET', '/api/connections'],
      ['DELETE', `/api/connections/jobs/${JOB}`],
    ] as const) {
      expect((await app.handle(request(method, path))).status).toBe(401);
    }
  });
});
