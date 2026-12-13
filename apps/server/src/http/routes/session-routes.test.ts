import { describe, expect, test } from 'bun:test';
import { verifySessionAuthorizationToken } from '@merkur/auth';
import { Deferred, Effect, Layer } from 'effect';

import { type ServerConfig, ServerConfigService } from '../../config';
import { createLogger } from '../../logger';
import type { runServerProgram } from '../../runtime';
import {
  type DaemonControlService,
  DaemonControlServiceTag,
} from '../../services/daemon-control-service';
import { type DeviceService, DeviceServiceTag } from '../../services/device-service';
import {
  type EdgeRegistration,
  type EdgeRegistryService,
  EdgeRegistryServiceTag,
} from '../../services/edge-registry-service';
import { KeyServiceTag } from '../../services/key-service';
import {
  type DaemonPresence,
  type RealtimeCoordinationService,
  RealtimeCoordinationServiceTag,
} from '../../services/realtime-coordination-service';
import type { RedisError } from '../../services/redis-service';
import { SessionIssuanceConflictError } from '../../services/session-issuance-contract';
import {
  type SessionIssuanceService,
  SessionIssuanceServiceTag,
} from '../../services/session-issuance-service';
import { SessionServiceLive, type SessionStunCredential } from '../../services/session-service';
import {
  CLIENT_NONCE,
  createFakeConfig,
  createFakeControl,
  createFakeCoordination,
  createFakeDeviceService,
  createFakeEdgeRegistry,
  createFakeSessionIssuanceService,
  DAEMON_IDENTITY_KEY_COMMITMENT,
  DAEMON_IDENTITY_PUBLIC_KEY,
  DEFAULT_DAEMON_PRESENCE,
  ENCAPSULATION_KEY,
  PREVIOUS_SESSION_REQUEST_COMMITMENT,
  SESSION_REQUEST_COMMITMENT,
  type SentDaemonMessage,
  sessionKeys,
  TEST_DELEGATION_ID,
  TEST_USER_ID,
  useSessionKeyd,
  VALID_CERT_HASH,
  verifyKey,
} from '../../services/session-test-fixture';
import { sessionRoutesPlugin } from './session-routes';

useSessionKeyd();

// A test runServerProgram that provides exactly the services the session routes
// use, mirroring the real signature so the plugin type-checks.
function makeRunServerProgram(
  config: ServerConfig,
  coordination: RealtimeCoordinationService,
  edgeRegistry: EdgeRegistryService,
  control: DaemonControlService,
  issuance: SessionIssuanceService,
  deviceService: DeviceService,
): typeof runServerProgram {
  const dependencies = Layer.mergeAll(
    Layer.succeed(ServerConfigService, config),
    Layer.succeed(KeyServiceTag, sessionKeys()),
    Layer.succeed(RealtimeCoordinationServiceTag, coordination),
    Layer.succeed(EdgeRegistryServiceTag, edgeRegistry),
    Layer.succeed(DaemonControlServiceTag, control),
    Layer.succeed(DeviceServiceTag, deviceService),
    Layer.succeed(SessionIssuanceServiceTag, issuance),
  );
  const layer = SessionServiceLive.pipe(Layer.provideMerge(dependencies));
  return ((program) =>
    Effect.runPromise(
      Effect.provide(program as Effect.Effect<unknown, unknown, never>, layer),
    )) as typeof runServerProgram;
}

/** Issuances whose `native-issuance` bound the native client's `session-1`. */
const nativeSessionIssuance: SessionIssuanceService = {
  ...createFakeSessionIssuanceService(),
  committed: (_userId, issuanceId) =>
    Effect.succeed(
      issuanceId === 'native-issuance'
        ? {
            sessionId: 'session-1',
            delegationId: TEST_DELEGATION_ID,
            daemonId: 'daemon-1',
            browserNodeId: 'native-1',
          }
        : null,
    ),
};

function buildApp(input: {
  readonly config: ServerConfig;
  readonly coordination: RealtimeCoordinationService;
  readonly sentDaemonMessages?: SentDaemonMessage[];
  readonly edgeRegistrations?: readonly EdgeRegistration[];
  readonly edgeRegistryFailure?: boolean;
  readonly listHealthyEdges?: () => Effect.Effect<EdgeRegistration[], RedisError>;
  readonly deliveryFailure?: boolean;
  readonly control?: DaemonControlService;
  readonly sessionIssuance?: SessionIssuanceService;
  readonly daemonIdentityPublicKey?: string | null;
  /** Whether the account may use the service now (`accessSql`). */
  readonly access?: boolean;
}) {
  return sessionRoutesPlugin({
    runServerProgram: makeRunServerProgram(
      input.config,
      input.coordination,
      createFakeEdgeRegistry(input),
      input.control ??
        createFakeControl(
          input.sentDaemonMessages ?? [],
          input.deliveryFailure ?? false,
          input.coordination,
        ),
      input.sessionIssuance ?? nativeSessionIssuance,
      createFakeDeviceService(
        input.daemonIdentityPublicKey === undefined
          ? DAEMON_IDENTITY_PUBLIC_KEY
          : input.daemonIdentityPublicKey,
        undefined,
        input.access ?? true,
      ),
    ),
    authorizeRequest: () =>
      Promise.resolve({
        userId: TEST_USER_ID,
        delegationId: TEST_DELEGATION_ID,
        delegationExpiresAt: Date.now() + 60_000,
      }),
    logger: createLogger('test'),
    trustedProxyHops: 1,
  });
}

function requestSession(
  app: ReturnType<typeof buildApp>,
  body: {
    readonly purpose?: 'terminal' | 'tunnel' | undefined;
    readonly daemonId: string;
    readonly browserNodeId: string;
    readonly delegationId?: string;
    readonly issuanceId: string;
    readonly supersedesIssuanceId?: string;
  } = {
    daemonId: 'daemon-1',
    browserNodeId: 'browser-1',
    issuanceId: 'issuance-1',
  },
  headers: Readonly<Record<string, string>> = {},
): Promise<Response> {
  return app.handle(
    new Request('https://merkur.example/api/sessions/request', {
      method: 'POST',
      headers: {
        authorization: 'Bearer test',
        'content-type': 'application/json',
        ...headers,
      },
      body: JSON.stringify({
        purpose: 'terminal',
        delegationId: body.delegationId ?? TEST_DELEGATION_ID,
        clientNonce: CLIENT_NONCE,
        encapsulationKey: ENCAPSULATION_KEY,
        ...body,
      }),
    }),
  );
}

describe('session-routes /sessions/request edge fields', () => {
  test('returns exact current edge coordinates', async () => {
    const app = buildApp({
      config: createFakeConfig(),
      coordination: createFakeCoordination({}),
    });

    const response = await requestSession(app);
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;

    expect(body.daemonId).toBe('daemon-1');
    expect(body.daemonIdentityPublicKey).toBe(DAEMON_IDENTITY_PUBLIC_KEY);
    expect(body.sessionTokenExpiresInMs).toBeGreaterThan(0);
    expect(body.sessionTokenExpiresInMs).toBeLessThanOrEqual(60_000);
    expect(body.edgeWtUrl).toBe('https://edge.example:4433');
    expect(body.edgeCertHashes).toEqual([VALID_CERT_HASH]);
    // The browser's address reaches the daemon only as the edge validated it on
    // the signaling carrier; neither the response nor the capability names one.
    expect(Object.hasOwn(body, 'browserIp')).toBe(false);
    const [payloadSegment] = String(body.sessionToken).split('.');
    expect(
      Object.keys(JSON.parse(Buffer.from(payloadSegment ?? '', 'base64url').toString('utf8'))),
    ).toEqual(['u', 'g', 'b', 'd', 's', 'k', 'q', 'iat', 'e']);
    expect(response.headers.get('server-timing')).toMatch(
      /^session;dur=\d+\.\d{2}, issuance;dur=\d+\.\d{2}, prepare;dur=\d+\.\d{2}, presence;dur=\d+\.\d{2}, edge;dur=\d+\.\d{2}, delivery;dur=\d+\.\d{2}$/,
    );
  });

  test('pushes a session_start control message to the owning daemon', async () => {
    const sentDaemonMessages: SentDaemonMessage[] = [];
    const app = buildApp({
      config: createFakeConfig(),
      coordination: createFakeCoordination({}),
      sentDaemonMessages,
    });

    const response = await requestSession(app);
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;

    const sessionToken = body.sessionToken;
    const expiresAtMs = body.sessionTokenExpiresAtMs;
    expect(typeof sessionToken).toBe('string');
    expect(typeof expiresAtMs).toBe('number');
    expect(
      verifySessionAuthorizationToken(
        sessionToken as string,
        verifyKey(),
        (expiresAtMs as number) - 1,
      ),
    ).toMatchObject({
      u: TEST_USER_ID,
      b: 'browser-1',
      d: 'daemon-1',
      s: body.sessionId,
      k: DAEMON_IDENTITY_KEY_COMMITMENT,
      q: SESSION_REQUEST_COMMITMENT,
      e: expiresAtMs,
    });

    expect(sentDaemonMessages).toHaveLength(1);
    const pushed = sentDaemonMessages[0];
    expect(pushed?.connectionId).toBe('connection-1');
    const message = JSON.parse(pushed?.payload ?? '{}') as Record<string, unknown>;
    expect(message.type).toBe('session_start');
    expect(message.version).toBe(1);
    expect(message.commandId).toBe('command-1');
    expect(message.sessionId).toBe(body.sessionId);
    expect(message.browserNodeId).toBe('browser-1');
    expect(message.offer).toEqual({
      userId: TEST_USER_ID,
      purpose: 'terminal',
      delegationId: TEST_DELEGATION_ID,
      edgeWtUrl: 'https://edge.example:4433',
      edgeCertHashes: [VALID_CERT_HASH],
      clientNonce: CLIENT_NONCE,
      encapsulationKey: ENCAPSULATION_KEY,
      resumesSessionId: '',
    });
  });

  test('offers the daemon the purpose the client asked for, and refuses a request with none', async () => {
    const sentDaemonMessages: SentDaemonMessage[] = [];
    const app = buildApp({
      config: createFakeConfig(),
      coordination: createFakeCoordination({}),
      sentDaemonMessages,
    });

    const tunnel = await requestSession(app, {
      purpose: 'tunnel',
      daemonId: 'daemon-1',
      browserNodeId: 'browser-1',
      issuanceId: 'issuance-1',
    });
    expect(tunnel.status).toBe(200);
    const message: unknown = JSON.parse(sentDaemonMessages[0]?.payload ?? '{}');
    expect(message).toMatchObject({ offer: { purpose: 'tunnel' } });

    const unstated = await requestSession(app, {
      purpose: undefined,
      daemonId: 'daemon-1',
      browserNodeId: 'browser-1',
      issuanceId: 'issuance-2',
    });
    expect(unstated.status).toBe(422);
    expect(sentDaemonMessages).toHaveLength(1);
  });

  test('returns 503 when session_start cannot be delivered to the daemon', async () => {
    const removedSessionIds: string[] = [];
    const app = buildApp({
      config: createFakeConfig(),
      coordination: createFakeCoordination({ removedSessionIds }),
      deliveryFailure: true,
    });

    const response = await requestSession(app);

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'failed to deliver session to daemon' });
    expect(response.headers.get('server-timing')).toMatch(
      /^session;dur=\d+\.\d{2}, prepare;dur=\d+\.\d{2}, presence;dur=\d+\.\d{2}, edge;dur=\d+\.\d{2}$/,
    );
    // Delivery can have succeeded remotely even when its acknowledgement is
    // lost. The durable prepared issuance and its exact claim must survive so
    // the same issuance id can redeliver the same session on demand.
    expect(removedSessionIds).toHaveLength(0);
  });

  test('selects one healthy replica and pushes identical coordinates to the daemon', async () => {
    const iadHash = Buffer.alloc(32, 3).toString('base64');
    const oldIadHash = Buffer.alloc(32, 4).toString('base64');
    const fraHash = Buffer.alloc(32, 5).toString('base64');
    const sentDaemonMessages: SentDaemonMessage[] = [];
    const app = buildApp({
      config: createFakeConfig(),
      coordination: createFakeCoordination({}),
      edgeRegistrations: [
        {
          edgeId: 'iad-1',
          edgeRegion: 'iad',
          edgeWtUrl: 'https://iad-1.edge.example:4433',
          activeCertHash: iadHash,
          certHashes: [iadHash, oldIadHash],
          updatedAt: Date.now(),
        },
        {
          edgeId: 'fra-1',
          edgeRegion: 'fra',
          edgeWtUrl: 'https://fra-1.edge.example:4433',
          activeCertHash: fraHash,
          certHashes: [fraHash],
          updatedAt: Date.now(),
        },
      ],
      sentDaemonMessages,
    });

    const response = await requestSession(app);
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(typeof body.edgeWtUrl).toBe('string');
    const pushed = JSON.parse(sentDaemonMessages[0]?.payload ?? '{}') as Record<string, unknown>;
    expect(pushed.offer).toEqual({
      userId: TEST_USER_ID,
      purpose: 'terminal',
      delegationId: TEST_DELEGATION_ID,
      edgeWtUrl: body.edgeWtUrl,
      edgeCertHashes: body.edgeCertHashes,
      clientNonce: CLIENT_NONCE,
      encapsulationKey: ENCAPSULATION_KEY,
      resumesSessionId: '',
    });
    expect(['https://iad-1.edge.example:4433', 'https://fra-1.edge.example:4433']).toContain(
      String(body.edgeWtUrl),
    );
  });

  test('starts healthy-edge discovery while the authoritative presence claim is in flight', async () => {
    const edgeLookupStarted = Effect.runSync(Deferred.make<void>());
    const edge: EdgeRegistration = {
      edgeId: 'fra-1',
      edgeRegion: 'fra',
      edgeWtUrl: 'https://fra-1.edge.example:4433',
      activeCertHash: VALID_CERT_HASH,
      certHashes: [VALID_CERT_HASH],
      updatedAt: Date.now(),
    };
    const app = buildApp({
      config: createFakeConfig(),
      coordination: createFakeCoordination({
        createSession: () =>
          Deferred.await(edgeLookupStarted).pipe(Effect.as(DEFAULT_DAEMON_PRESENCE)),
      }),
      listHealthyEdges: () =>
        Deferred.succeed(edgeLookupStarted, undefined).pipe(Effect.as([edge])),
    });

    const response = await requestSession(app);

    expect(response.status).toBe(200);
    expect((await response.json()) as Record<string, unknown>).toMatchObject({
      edgeWtUrl: edge.edgeWtUrl,
      edgeCertHashes: edge.certHashes,
    });
    expect(response.headers.get('server-timing')).toContain('edge;dur=');
  });

  test('does not expose detailed timing before same-user presence is established', async () => {
    let edgeLookupCalls = 0;
    const app = buildApp({
      config: createFakeConfig(),
      coordination: createFakeCoordination({
        createSession: () => Effect.succeed(null),
      }),
      listHealthyEdges: () =>
        Effect.sync(() => {
          edgeLookupCalls++;
          return [];
        }),
    });

    const response = await requestSession(app);

    expect(response.status).toBe(400);
    expect(edgeLookupCalls).toBe(0);
    expect(response.headers.get('server-timing')).toMatch(/^session;dur=\d+\.\d{2}$/);
  });

  test('cancels an unfinished edge lookup when authoritative presence is absent', async () => {
    const edgeLookupStarted = Effect.runSync(Deferred.make<void>());
    const edgeLookupCancelled = Effect.runSync(Deferred.make<void>());
    const app = buildApp({
      config: createFakeConfig(),
      coordination: createFakeCoordination({
        createSession: () => Deferred.await(edgeLookupStarted).pipe(Effect.as(null)),
      }),
      listHealthyEdges: () =>
        Deferred.succeed(edgeLookupStarted, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.ensuring(Deferred.succeed(edgeLookupCancelled, undefined)),
        ),
    });

    const response = await requestSession(app);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'daemon not connected' });
    expect(response.headers.get('server-timing')).toMatch(/^session;dur=\d+\.\d{2}$/);
    await Effect.runPromise(Deferred.await(edgeLookupCancelled));
  });

  test('does not retire a predecessor for an unowned successor daemon identity', async () => {
    let supersedeCalls = 0;
    const sessionIssuance: SessionIssuanceService = {
      ...createFakeSessionIssuanceService(),
      supersede: () => {
        supersedeCalls += 1;
        return Effect.succeed({ _tag: 'Missing' as const });
      },
    };
    const app = buildApp({
      config: createFakeConfig(),
      coordination: createFakeCoordination({}),
      daemonIdentityPublicKey: null,
      sessionIssuance,
    });

    const response = await requestSession(app, {
      daemonId: 'daemon-1',
      browserNodeId: 'browser-1',
      issuanceId: 'issuance-new',
      supersedesIssuanceId: 'issuance-old',
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'daemon not connected' });
    expect(supersedeCalls).toBe(0);
  });

  test('refuses an account without a trial or plan before any edge or daemon is asked', async () => {
    const sentDaemonMessages: SentDaemonMessage[] = [];
    const app = buildApp({
      config: createFakeConfig(),
      coordination: createFakeCoordination({}),
      sentDaemonMessages,
      access: false,
    });

    const response = await requestSession(app);

    expect(response.status).toBe(402);
    expect(await response.json()).toEqual({ error: 'plan_required' });
    expect(sentDaemonMessages).toEqual([]);
  });

  test('returns 503 when no edge is registered', async () => {
    const removedSessionIds: string[] = [];
    const app = buildApp({
      config: createFakeConfig(),
      coordination: createFakeCoordination({ removedSessionIds }),
      edgeRegistrations: [],
    });

    const response = await requestSession(app);

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'edge temporarily unavailable' });
    expect(removedSessionIds).toHaveLength(1);
  });

  test('returns 503 when Redis session coordination is unavailable', async () => {
    const app = buildApp({
      config: createFakeConfig(),
      coordination: createFakeCoordination({}),
      edgeRegistryFailure: true,
    });

    const response = await requestSession(app);

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'session coordination unavailable' });
    expect(response.headers.get('server-timing')).toMatch(
      /^session;dur=\d+\.\d{2}, presence;dur=\d+\.\d{2}$/,
    );
  });

  test('cancels the exact durable issuance only after session_cancel delivery is acknowledged', async () => {
    const removedSessionIds: string[] = [];
    const sentDaemonMessages: SentDaemonMessage[] = [];
    const sessionIssuance: SessionIssuanceService = {
      ...createFakeSessionIssuanceService(),
      cancel: (userId, delegationId, issuanceId) => {
        expect(userId).toBe(TEST_USER_ID);
        expect(delegationId).toBe(TEST_DELEGATION_ID);
        expect(issuanceId).toBe('issuance-old');
        return Effect.succeed({
          _tag: 'Cancelled' as const,
          sessionId: 'session-old',
          daemonId: 'daemon-1',
          browserNodeId: 'browser-old',
          sessionRequestCommitment: PREVIOUS_SESSION_REQUEST_COMMITMENT,
        });
      },
    };
    const app = buildApp({
      config: createFakeConfig(),
      coordination: createFakeCoordination({
        removedSessionIds,
        presence: {
          daemonId: 'daemon-1',
          userId: TEST_USER_ID,
          connectionId: 'connection-1',
          ownerInstanceId: 'instance-test',
          presenceId: 'presence-1',
          claimSeq: 1,
          state: 'online',
          updatedAt: Date.now(),
          zone: null,
        },
      }),
      sentDaemonMessages,
      sessionIssuance,
    });

    const response = await app.handle(
      new Request('https://merkur.example/api/sessions/request/cancel', {
        method: 'POST',
        headers: {
          authorization: 'Bearer test',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ issuanceId: 'issuance-old' }),
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(removedSessionIds).toEqual(['session-old']);
    expect(sentDaemonMessages).toHaveLength(1);
    expect(JSON.parse(sentDaemonMessages[0]?.payload ?? '{}')).toEqual({
      type: 'session_cancel',
      version: 1,
      commandId: 'command-1',
      sessionId: 'session-old',
      browserNodeId: 'browser-old',
      // Empty because these tests run with no tracer, which is the honest
      // encoding of "the sender had no active span" — never an absent key,
      // which the daemon's exact-key validation would reject outright.
      traceparent: '',
    });
  });

  test('retains a cancellation while presence is absent and replays its exact tuple on recovery', async () => {
    const sentDaemonMessages: SentDaemonMessage[] = [];
    const coordinationState: { presence: DaemonPresence | null } = { presence: null };
    const sessionIssuance: SessionIssuanceService = {
      ...createFakeSessionIssuanceService(),
      cancel: () =>
        Effect.succeed({
          _tag: 'Cancelled' as const,
          sessionId: 'session-replay',
          daemonId: 'daemon-1',
          browserNodeId: 'browser-replay',
          sessionRequestCommitment: PREVIOUS_SESSION_REQUEST_COMMITMENT,
        }),
    };
    const app = buildApp({
      config: createFakeConfig(),
      coordination: createFakeCoordination(coordinationState),
      sentDaemonMessages,
      sessionIssuance,
    });
    const requestCancel = () =>
      app.handle(
        new Request('https://merkur.example/api/sessions/request/cancel', {
          method: 'POST',
          headers: {
            authorization: 'Bearer test',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ issuanceId: 'issuance-replay' }),
        }),
      );

    const unavailable = await requestCancel();
    expect(unavailable.status).toBe(503);
    expect(sentDaemonMessages).toHaveLength(0);

    coordinationState.presence = {
      daemonId: 'daemon-1',
      userId: TEST_USER_ID,
      connectionId: 'connection-1',
      ownerInstanceId: 'instance-test',
      presenceId: 'presence-1',
      claimSeq: 1,
      state: 'online',
      updatedAt: Date.now(),
      zone: null,
    };
    const recovered = await requestCancel();
    expect(recovered.status).toBe(200);
    expect(sentDaemonMessages).toHaveLength(1);
    expect(JSON.parse(sentDaemonMessages[0]?.payload ?? '{}')).toEqual({
      type: 'session_cancel',
      version: 1,
      commandId: 'command-1',
      sessionId: 'session-replay',
      browserNodeId: 'browser-replay',
      traceparent: '',
    });
  });

  test('durably cancels a predecessor before issuing its replacement', async () => {
    const events: string[] = [];
    const removedSessionIds: string[] = [];
    const sentDaemonMessages: SentDaemonMessage[] = [];
    const baseIssuance = createFakeSessionIssuanceService();
    const sessionIssuance: SessionIssuanceService = {
      ...baseIssuance,
      issue(input, callbacks) {
        events.push(`issue:${input.issuanceId}`);
        return baseIssuance.issue(input, callbacks);
      },
      supersede: (input) => {
        events.push(`supersede:${input.predecessorIssuanceId}`);
        return Effect.succeed({
          _tag: 'Cancelled' as const,
          sessionId: 'session-old',
          daemonId: 'daemon-1',
          browserNodeId: 'browser-new',
          sessionRequestCommitment: PREVIOUS_SESSION_REQUEST_COMMITMENT,
        });
      },
    };
    const retired = Effect.runSync(Deferred.make<void>());
    const coordination = createFakeCoordination({
      removedSessionIds,
      presence: {
        daemonId: 'daemon-1',
        userId: TEST_USER_ID,
        connectionId: 'connection-1',
        ownerInstanceId: 'instance-test',
        presenceId: 'presence-1',
        claimSeq: 1,
        state: 'online',
        updatedAt: Date.now(),
        zone: null,
      },
    });
    const control = createFakeControl(sentDaemonMessages, false, coordination);
    const app = buildApp({
      config: createFakeConfig(),
      coordination,
      control: {
        ...control,
        cancelSession: (input) =>
          control.cancelSession(input).pipe(Effect.tap(() => Deferred.succeed(retired, undefined))),
      },
      sessionIssuance,
    });

    const response = await requestSession(app, {
      daemonId: 'daemon-1',
      browserNodeId: 'browser-new',
      issuanceId: 'issuance-new',
      supersedesIssuanceId: 'issuance-old',
    });
    await Effect.runPromise(Deferred.await(retired));

    expect(response.status).toBe(200);
    expect(events).toEqual(['supersede:issuance-old', 'issue:issuance-new']);
    expect(removedSessionIds).toEqual(['session-old']);
    expect(
      sentDaemonMessages
        .map((message) => JSON.parse(message.payload) as { type?: string })
        .map((message) => message.type)
        .sort(),
    ).toEqual(['session_cancel', 'session_start']);
  });

  test('rejects capability refresh that reuses the predecessor browser bootstrap', async () => {
    let issueCalls = 0;
    const removedSessionIds: string[] = [];
    const sentDaemonMessages: SentDaemonMessage[] = [];
    const sessionIssuance: SessionIssuanceService = {
      ...createFakeSessionIssuanceService(),
      issue: () => {
        issueCalls += 1;
        return Effect.die(new Error('unsafe replacement must not be issued'));
      },
      supersede: (input) =>
        Effect.fail(new SessionIssuanceConflictError({ issuanceId: input.successorIssuanceId })),
    };
    const app = buildApp({
      config: createFakeConfig(),
      coordination: createFakeCoordination({ removedSessionIds }),
      sentDaemonMessages,
      sessionIssuance,
    });

    const response = await requestSession(app, {
      daemonId: 'daemon-1',
      browserNodeId: 'browser-1',
      issuanceId: 'issuance-new',
      supersedesIssuanceId: 'issuance-old',
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'session_issuance_conflict' });
    expect(issueCalls).toBe(0);
    expect(removedSessionIds).toEqual([]);
    expect(sentDaemonMessages).toEqual([]);
  });
});

describe('session authorization renewal', () => {
  test('signs for the existing identity and restates its edge, without issuance, edge allocation, or control commands', async () => {
    const sent: SentDaemonMessage[] = [];
    const config = createFakeConfig();
    let allocations = 0;
    const edge: EdgeRegistration = {
      edgeId: 'iad-1',
      edgeRegion: 'iad',
      edgeWtUrl: 'https://iad-1.edge.example:4433/',
      activeCertHash: VALID_CERT_HASH,
      certHashes: [VALID_CERT_HASH, Buffer.alloc(32, 92).toString('base64')],
      updatedAt: Date.now(),
    };
    const app = buildApp({
      config,
      sentDaemonMessages: sent,
      coordination: createFakeCoordination({
        createSession: () => {
          allocations += 1;
          return Effect.succeed(null);
        },
      }),
      edgeRegistrations: [edge],
      sessionIssuance: {
        ...createFakeSessionIssuanceService(),
        committed: (_userId, issuanceId) =>
          Effect.succeed(
            issuanceId === 'existing-issuance'
              ? {
                  sessionId: 'existing-session',
                  delegationId: TEST_DELEGATION_ID,
                  daemonId: 'daemon-1',
                  browserNodeId: 'browser-1',
                }
              : null,
          ),
      },
    });
    const commitment = Buffer.alloc(64, 91).toString('base64url');
    const request = (
      delegationId = TEST_DELEGATION_ID,
      edgeWtUrl = edge.edgeWtUrl,
      issuanceId = 'existing-issuance',
    ) =>
      app.handle(
        new Request('https://merkur.example/api/sessions/renew', {
          method: 'POST',
          headers: { authorization: 'Bearer test', 'content-type': 'application/json' },
          body: JSON.stringify({
            delegationId,
            daemonId: 'daemon-1',
            browserNodeId: 'browser-1',
            sessionId: 'existing-session',
            issuanceId,
            commitment,
            edgeWtUrl,
          }),
        }),
      );
    // A session no committed issuance of this delegation bound is refused.
    const unissued = await request(TEST_DELEGATION_ID, edge.edgeWtUrl, 'another-issuance');
    expect(unissued.status).toBe(409);
    expect(await unissued.json()).toEqual({ error: 'session_not_issued' });
    const response = await request();
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      sessionToken: string;
      sessionTokenExpiresInMs: number;
      edgeCertHashes: string[] | null;
    };
    expect(body.edgeCertHashes).toEqual([...edge.certHashes]);
    const unregistered = await request(TEST_DELEGATION_ID, 'https://gone.edge.example:4433/');
    expect(unregistered.status).toBe(200);
    expect(((await unregistered.json()) as { edgeCertHashes: unknown }).edgeCertHashes).toBeNull();
    const capability = verifySessionAuthorizationToken(body.sessionToken, verifyKey(), Date.now());
    expect(capability).toMatchObject({
      u: TEST_USER_ID,
      g: TEST_DELEGATION_ID,
      b: 'browser-1',
      d: 'daemon-1',
      s: 'existing-session',
      q: commitment,
      k: DAEMON_IDENTITY_KEY_COMMITMENT,
    });
    expect(body.sessionTokenExpiresInMs).toBe(config.sessionTokenTtlMs);
    expect(sent).toEqual([]);
    expect(allocations).toBe(0);
    expect((await request('another-delegation')).status).toBe(401);
  });
});

describe('native STUN credentials', () => {
  const body = {
    daemonId: 'daemon-1',
    browserNodeId: 'native-1',
    sessionId: 'session-1',
    issuanceId: 'native-issuance',
    delegationId: TEST_DELEGATION_ID,
    rebindCounter: 3,
    generation: 4,
  };
  type NativeStunOverrides = {
    [Field in keyof typeof body]?: (typeof body)[Field] | undefined;
  };
  const request = (app: ReturnType<typeof buildApp>, overrides: NativeStunOverrides = {}) =>
    app.handle(
      new Request('http://localhost/api/sessions/stun', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...body, ...overrides }),
      }),
    );

  test('returns requester credentials only after exact-session receipt authority is acknowledged', async () => {
    const sent: SentDaemonMessage[] = [];
    const coordination = createFakeCoordination({ presence: DEFAULT_DAEMON_PRESENCE });
    const admitted = await Effect.runPromise(Deferred.make<void>());
    const started = await Effect.runPromise(Deferred.make<void>());
    const fake = createFakeControl(sent, false, coordination);
    const control: DaemonControlService = {
      ...fake,
      registerTraversal: (input) =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(admitted)),
          Effect.andThen(fake.registerTraversal(input)),
        ),
    };
    const app = buildApp({ config: createFakeConfig(), coordination, control });
    let answered = false;
    const pending = request(app).then((response) => {
      answered = true;
      return response;
    });
    await Effect.runPromise(Deferred.await(started));
    expect(answered).toBe(false);
    await Effect.runPromise(Deferred.succeed(admitted, undefined));
    const response = await pending;
    expect(response.status).toBe(200);
    // SAFETY: this fixture's 200 response passed the route's exact credential response schema.
    const credential = (await response.json()) as SessionStunCredential;
    expect(Object.keys(credential).sort()).toEqual(['lifetimeMs', 'secret', 'servers', 'ticket']);
    expect(String(credential.ticket)).toHaveLength(55);
    expect(String(credential.secret)).toHaveLength(43);
    expect(Number(credential.lifetimeMs)).toBeGreaterThan(0);
    const registration = JSON.parse(sent[0]?.payload ?? '{}');
    expect(registration.type).toBe('traversal_register');
    expect(registration.sessionId).toBe(body.sessionId);
    expect(registration.browserNodeId).toBe(body.browserNodeId);
    expect(registration.delegationId).toBe(body.delegationId);
    expect(registration.rebindCounter).toBe(body.rebindCounter);
    expect(registration.generation).toBe(body.generation);
    expect(registration.ticket).toBe(credential.ticket);
    expect(registration.receiptKey).not.toBe(credential.secret);
    expect(Object.hasOwn(credential, 'receiptKey')).toBe(false);
  });

  test('bounds native observer work even when configuration names more observers', async () => {
    const config = createFakeConfig();
    const servers = Array.from({ length: 12 }, (_, index) => `stun-${index}.test:3478`);
    const app = buildApp({
      config: { ...config, stunServers: servers },
      coordination: createFakeCoordination({ presence: DEFAULT_DAEMON_PRESENCE }),
    });
    const response = await request(app);
    expect(response.status).toBe(200);
    // SAFETY: this fixture's 200 response passed the route's exact credential response schema.
    const credential = (await response.json()) as SessionStunCredential;
    expect(credential.servers).toEqual(servers.slice(0, 8));
  });

  test('refuses omitted and invalid key-cut or discovery generations before control delivery', async () => {
    const sentDaemonMessages: SentDaemonMessage[] = [];
    const app = buildApp({
      config: createFakeConfig(),
      coordination: createFakeCoordination({ presence: DEFAULT_DAEMON_PRESENCE }),
      sentDaemonMessages,
    });
    for (const invalid of [
      { rebindCounter: undefined },
      { rebindCounter: -1 },
      { rebindCounter: 1.5 },
      { rebindCounter: Number.MAX_SAFE_INTEGER + 1 },
      { generation: undefined },
      { generation: 0 },
      { generation: 1.5 },
      { generation: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      expect((await request(app, invalid)).status).toBe(422);
    }
    expect(sentDaemonMessages).toEqual([]);
  });

  test('refuses foreign delegation, unowned daemon and unavailable control delivery', async () => {
    const config = createFakeConfig();
    const coordination = createFakeCoordination({ presence: DEFAULT_DAEMON_PRESENCE });
    expect(
      (await request(buildApp({ config, coordination }), { delegationId: 'other' })).status,
    ).toBe(401);
    expect(
      (await request(buildApp({ config, coordination, daemonIdentityPublicKey: null }))).status,
    ).toBe(400);
    expect((await request(buildApp({ config, coordination, deliveryFailure: true }))).status).toBe(
      503,
    );
    expect(
      (await request(buildApp({ config, coordination: createFakeCoordination({}) }))).status,
    ).toBe(400);
    // A session this delegation's own committed issuance did not bind.
    expect(
      (await request(buildApp({ config, coordination }), { issuanceId: 'another-issuance' }))
        .status,
    ).toBe(409);
    expect(
      (await request(buildApp({ config, coordination }), { sessionId: 'another-session' })).status,
    ).toBe(409);
  });
});
