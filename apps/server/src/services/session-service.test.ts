import { describe, expect, test } from 'bun:test';
import { Effect, Layer, Result } from 'effect';
import { ServerConfigService } from '../config';
import { ControlCommandRejected, DaemonControlServiceTag } from './daemon-control-service';
import { DeviceServiceTag } from './device-service';
import { type EdgeRegistration, EdgeRegistryServiceTag } from './edge-registry-service';
import { KeyServiceTag } from './key-service';
import { RealtimeCoordinationServiceTag } from './realtime-coordination-service';
import { SessionIssuanceConflictError } from './session-issuance-contract';
import { SessionIssuanceServiceTag } from './session-issuance-service';
import {
  DelegationMismatchError,
  SessionIdentityStateError,
  SessionNotIssuedError,
  SessionServiceLive,
  SessionServiceTag,
} from './session-service';
import {
  createFakeConfig,
  createFakeControl,
  createFakeCoordination,
  createFakeDeviceService,
  createFakeEdgeRegistry,
  createFakeSessionIssuanceService,
  DAEMON_BINDING_JSON,
  DAEMON_IDENTITY_PUBLIC_KEY,
  sessionKeys,
  TEST_DELEGATION_ID,
  TEST_USER_ID,
  useSessionKeyd,
} from './session-test-fixture';

useSessionKeyd();

const principal = { userId: TEST_USER_ID, delegationId: TEST_DELEGATION_ID };
const request = {
  purpose: 'terminal' as const,
  daemonId: 'daemon-1',
  browserNodeId: 'browser-1',
  delegationId: TEST_DELEGATION_ID,
  issuanceId: 'successor',
  supersedesIssuanceId: 'predecessor',
  clientNonce: Buffer.alloc(32, 1).toString('base64url'),
  encapsulationKey: Buffer.alloc(1_568, 2).toString('base64url'),
};
const SESSION_EDGE: EdgeRegistration = {
  edgeId: 'iad-1',
  edgeRegion: 'iad',
  edgeWtUrl: 'https://iad-1.edge.example:4433/',
  activeCertHash: Buffer.alloc(32, 4).toString('base64'),
  certHashes: [Buffer.alloc(32, 4).toString('base64'), Buffer.alloc(32, 5).toString('base64')],
  updatedAt: 1,
};
const renewal = {
  daemonId: request.daemonId,
  browserNodeId: request.browserNodeId,
  delegationId: request.delegationId,
  sessionId: 'live-session',
  issuanceId: 'live-issuance',
  commitment: Buffer.alloc(64, 3).toString('base64url'),
  edgeWtUrl: SESSION_EDGE.edgeWtUrl,
};
/** What the committed `live-issuance` bound. */
const LIVE_LINEAGE = {
  sessionId: 'live-session',
  delegationId: TEST_DELEGATION_ID,
  daemonId: 'daemon-1',
  browserNodeId: 'browser-1',
};

function serviceLayer(
  binding: string,
  events: string[],
  edgeRegistrations: readonly EdgeRegistration[] = [SESSION_EDGE],
) {
  const coordination = createFakeCoordination({});
  const issuance = createFakeSessionIssuanceService();
  return SessionServiceLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ServerConfigService, createFakeConfig()),
        Layer.succeed(KeyServiceTag, sessionKeys()),
        Layer.succeed(
          DeviceServiceTag,
          createFakeDeviceService(DAEMON_IDENTITY_PUBLIC_KEY, binding),
        ),
        Layer.succeed(RealtimeCoordinationServiceTag, coordination),
        Layer.succeed(EdgeRegistryServiceTag, createFakeEdgeRegistry({ edgeRegistrations })),
        Layer.succeed(DaemonControlServiceTag, createFakeControl([], false, coordination)),
        Layer.succeed(SessionIssuanceServiceTag, {
          ...issuance,
          committed: (_userId, issuanceId) =>
            Effect.succeed(issuanceId === 'live-issuance' ? LIVE_LINEAGE : null),
          supersede: () =>
            Effect.sync(() => {
              events.push('supersede');
              return { _tag: 'Missing' as const };
            }),
          issue: (...args) => {
            events.push('issue');
            return issuance.issue(...args);
          },
        }),
      ),
    ),
  );
}

describe('SessionService identity boundary', () => {
  test('request and renewal reject a mismatched authenticated delegation', async () => {
    const events: string[] = [];
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const sessions = yield* SessionServiceTag;
        return [
          yield* Effect.result(
            sessions.request(principal, { ...request, delegationId: 'other' }, null, {}),
          ),
          yield* Effect.result(sessions.renew(principal, { ...renewal, delegationId: 'other' })),
        ];
      }).pipe(Effect.provide(serviceLayer(DAEMON_BINDING_JSON, events))),
    );
    for (const outcome of result) {
      expect(Result.isFailure(outcome)).toBe(true);
      if (Result.isFailure(outcome))
        expect(outcome.failure).toBeInstanceOf(DelegationMismatchError);
    }
    expect(events).toEqual([]);
  });

  test('invalid linked identities fail in the typed channel before predecessor retirement or renewal', async () => {
    const binding = JSON.parse(DAEMON_BINDING_JSON);
    for (const invalid of [
      '{broken',
      JSON.stringify({ ...binding, userId: 'another-account' }),
      JSON.stringify({ ...binding, daemonId: 'another-daemon' }),
      JSON.stringify({
        ...binding,
        daemonIdentityKeyCommitment: Buffer.alloc(64, 99).toString('base64url'),
      }),
    ]) {
      const events: string[] = [];
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const sessions = yield* SessionServiceTag;
          return [
            yield* Effect.result(sessions.request(principal, request, null, {})),
            yield* Effect.result(sessions.renew(principal, renewal)),
          ];
        }).pipe(Effect.provide(serviceLayer(invalid, events))),
      );
      for (const outcome of result) {
        expect(Result.isFailure(outcome)).toBe(true);
        if (Result.isFailure(outcome))
          expect(outcome.failure).toBeInstanceOf(SessionIdentityStateError);
      }
      expect(events).toEqual([]);
    }
  });
});

describe('SessionService renewal', () => {
  test("restates the named edge's registered certificate hashes", async () => {
    const renewed = await Effect.runPromise(
      Effect.flatMap(SessionServiceTag, (sessions) => sessions.renew(principal, renewal)).pipe(
        Effect.provide(serviceLayer(DAEMON_BINDING_JSON, [])),
      ),
    );
    expect(renewed.edgeCertHashes).toEqual([...SESSION_EDGE.certHashes]);
    expect(renewed.sessionToken.length).toBeGreaterThan(0);
  });

  test('a session no committed issuance of this delegation bound is not renewed', async () => {
    for (const named of [
      { ...renewal, issuanceId: 'unknown-issuance' },
      { ...renewal, sessionId: 'another-session' },
      { ...renewal, browserNodeId: 'another-browser' },
      { ...renewal, daemonId: 'another-daemon' },
    ]) {
      const outcome = await Effect.runPromise(
        Effect.flatMap(SessionServiceTag, (sessions) =>
          Effect.result(sessions.renew(principal, named)),
        ).pipe(Effect.provide(serviceLayer(DAEMON_BINDING_JSON, []))),
      );
      expect(Result.isFailure(outcome)).toBe(true);
      if (Result.isFailure(outcome)) expect(outcome.failure).toBeInstanceOf(SessionNotIssuedError);
    }
  });

  test('states no hashes for an edge the registry no longer holds', async () => {
    const renewed = await Effect.runPromise(
      Effect.flatMap(SessionServiceTag, (sessions) => sessions.renew(principal, renewal)).pipe(
        Effect.provide(serviceLayer(DAEMON_BINDING_JSON, [], [])),
      ),
    );
    expect(renewed.edgeCertHashes).toBeNull();
  });
});

describe('SessionService resume', () => {
  const resumeInput = {
    purpose: request.purpose,
    daemonId: request.daemonId,
    browserNodeId: request.browserNodeId,
    delegationId: request.delegationId,
    issuanceId: 'successor',
    resumesIssuanceId: 'predecessor',
    clientNonce: request.clientNonce,
    encapsulationKey: request.encapsulationKey,
    commitment: renewal.commitment,
    edgeWtUrl: renewal.edgeWtUrl,
  };

  /** The service with a daemon that answers `held` or installs, and what each side saw. */
  function resumeLayer(
    held: boolean | 'always',
    predecessorBrowser = request.browserNodeId,
    claimed = true,
  ) {
    const resumes: string[] = [];
    const cancelled: string[] = [];
    // The resume claim's history, in order with the cancellations.
    const claims: string[] = [];
    const seen = { resumes, cancelled, claims };
    const coordination = createFakeCoordination({});
    const control = createFakeControl([], false, coordination);
    const issuance = createFakeSessionIssuanceService();
    const layer = SessionServiceLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(ServerConfigService, createFakeConfig()),
          Layer.succeed(KeyServiceTag, sessionKeys()),
          Layer.succeed(
            DeviceServiceTag,
            createFakeDeviceService(DAEMON_IDENTITY_PUBLIC_KEY, DAEMON_BINDING_JSON),
          ),
          Layer.succeed(RealtimeCoordinationServiceTag, coordination),
          Layer.succeed(EdgeRegistryServiceTag, createFakeEdgeRegistry({})),
          Layer.succeed(DaemonControlServiceTag, {
            ...control,
            startSession: (input) => {
              seen.resumes.push(input.offer.resumesSessionId);
              return held === 'always' || (held && input.offer.resumesSessionId !== '')
                ? Effect.fail(
                    new ControlCommandRejected({
                      daemonId: input.presence.daemonId,
                      commandId: 'command-1',
                      reason: 'lineage_held',
                    }),
                  )
                : control.startSession(input);
            },
          }),
          Layer.succeed(SessionIssuanceServiceTag, {
            ...issuance,
            committed: (_userId, issuanceId) =>
              Effect.succeed(
                issuanceId === 'predecessor'
                  ? {
                      sessionId: 'live-session',
                      delegationId: TEST_DELEGATION_ID,
                      daemonId: request.daemonId,
                      browserNodeId: predecessorBrowser,
                    }
                  : null,
              ),
            cancel: (userId, delegationId, issuanceId) =>
              Effect.sync(() => {
                seen.cancelled.push(issuanceId);
                seen.claims.push(`cancel ${issuanceId}`);
              }).pipe(Effect.andThen(issuance.cancel(userId, delegationId, issuanceId))),
            claimResume: (_userId, predecessor, successor) =>
              Effect.sync(() => {
                seen.claims.push(`claim ${predecessor} ${successor}`);
                return claimed;
              }),
            releaseResume: (_userId, predecessor, successor) =>
              Effect.sync(() => {
                seen.claims.push(`release ${predecessor} ${successor}`);
              }),
          }),
        ),
      ),
    );
    return { layer, seen };
  }

  const resume = (layer: ReturnType<typeof resumeLayer>['layer']) =>
    Effect.runPromise(
      Effect.flatMap(SessionServiceTag, (sessions) =>
        sessions.resume(principal, resumeInput, null, {}),
      ).pipe(Effect.provide(layer)),
    );

  test('a lineage the daemon holds is renewed, and the prepared successor retired', async () => {
    const { layer, seen } = resumeLayer(true);
    const answer = await resume(layer);
    expect(answer.kind).toBe('held');
    expect(seen.resumes).toEqual(['live-session']);
    expect(seen.cancelled).toEqual(['successor']);
  });

  test("a lineage the daemon no longer holds is issued afresh, and the predecessor's retired", async () => {
    const { layer, seen } = resumeLayer(false);
    const answer = await resume(layer);
    expect(answer.kind).toBe('issued');
    expect(seen.resumes).toEqual(['live-session']);
    expect(seen.cancelled).toEqual(['predecessor']);
  });

  test("another browser's issuance names no lineage, whatever the request claims", async () => {
    const { layer, seen } = resumeLayer(true, 'another-browser');
    const answer = await resume(layer);
    expect(answer.kind).toBe('issued');
    expect(seen.resumes).toEqual(['']);
    expect(seen.cancelled).toEqual([]);
  });

  test('the claim is released after the outcome: the refused successor, or the retired predecessor', async () => {
    const held = resumeLayer(true);
    await resume(held.layer);
    expect(held.seen.claims).toEqual([
      'claim predecessor successor',
      'cancel successor',
      'release predecessor successor',
    ]);
    const issued = resumeLayer(false);
    await resume(issued.layer);
    expect(issued.seen.claims).toEqual([
      'claim predecessor successor',
      'cancel predecessor',
      'release predecessor successor',
    ]);
  });

  test('a lineage another resume is issuing for conflicts, and nothing is delivered', async () => {
    const { layer, seen } = resumeLayer(false, request.browserNodeId, false);
    const outcome = await Effect.runPromise(
      Effect.flatMap(SessionServiceTag, (sessions) =>
        Effect.result(sessions.resume(principal, resumeInput, null, {})),
      ).pipe(Effect.provide(layer)),
    );
    expect(Result.isFailure(outcome)).toBe(true);
    if (Result.isFailure(outcome))
      expect(outcome.failure).toBeInstanceOf(SessionIssuanceConflictError);
    expect(seen.resumes).toEqual([]);
    expect(seen.cancelled).toEqual([]);
  });

  test('a start that named no lineage cannot be refused for holding one', async () => {
    const { layer, seen } = resumeLayer('always', 'another-browser');
    await expect(resume(layer)).rejects.toThrow();
    expect(seen.resumes).toEqual(['']);
    expect(seen.cancelled).toEqual([]);
  });
});
