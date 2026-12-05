import { deriveSoftwareDaemonP256PublicKey, verifyDaemonProof } from '@merkur/auth';
import { deriveUserAuthorizationPublicKey } from '@merkur/shared/user-authorization';
import { Effect, Layer, Redacted } from 'effect';

import { type ServerConfig, ServerConfigService } from '../config';
import { createLogger } from '../logger';
import type { runServerProgram } from '../runtime';
import { AccountTelemetryServiceTag } from '../services/account-telemetry-service';
import {
  type DaemonControlService,
  DaemonControlServiceTag,
} from '../services/daemon-control-service';
import {
  type DeviceService,
  DeviceServiceTag,
  type VerifyDaemonResult,
} from '../services/device-service';
import { type RateLimitService, RateLimitServiceTag } from '../services/rate-limit-service';
import { RedisError, type RedisService, RedisServiceTag } from '../services/redis-service';

export const DAEMON_TEST_SEED = Buffer.alloc(32, 0x22).toString('base64url');
// The daemon's ML-DSA-87 identity: the same FIPS 204 expansion of the seed `signDaemonProof` signs with.
const publicKey = Buffer.from(
  deriveUserAuthorizationPublicKey(Buffer.from(DAEMON_TEST_SEED, 'base64url')),
).toString('base64url');
const p256PublicKey = Buffer.from(
  deriveSoftwareDaemonP256PublicKey(Buffer.from(DAEMON_TEST_SEED, 'base64url')),
).toString('base64url');
const unused = () => Effect.die(new Error('Unexpected fixture service call'));

/** Signed daemon identities shared by HTTP fixtures and the request benchmark. */
export function createDaemonIdentityFixture(
  daemonId: string,
  publicKey: string,
  p256PublicKey: string,
  beforeVerify: Effect.Effect<void>,
) {
  function authenticateDaemonProof(
    id: string,
    transcript: Uint8Array,
    signature: string,
    purpose: 'http',
    p256Signature: string,
  ): Effect.Effect<VerifyDaemonResult | null>;
  function authenticateDaemonProof(
    id: string,
    transcript: Uint8Array,
    signature: string,
    purpose: 'control',
    p256Signature: string,
  ): Effect.Effect<(VerifyDaemonResult & { readonly daemonBindingJson: string }) | null>;
  function authenticateDaemonProof(
    id: string,
    transcript: Uint8Array,
    signature: string,
    purpose: 'http' | 'control',
    p256Signature: string,
  ): Effect.Effect<VerifyDaemonResult | null> {
    return Effect.gen(function* () {
      yield* beforeVerify;
      if (
        id !== daemonId ||
        !verifyDaemonProof(publicKey, p256PublicKey, purpose, transcript, signature, p256Signature)
      )
        return null;
      const identity = { daemonId: id, userId: 'user-1', boxId: null };
      return purpose === 'control' ? { ...identity, daemonBindingJson: '{}' } : identity;
    });
  }
  const devices: DeviceService = {
    listDevices: unused,
    getDevice: unused,
    createLinkToken: unused,
    resolveBox: unused,
    listAccountBoxes: unused,
    getDaemonSessionIdentity: unused,
    renameDevice: unused,
    deleteDevice: unused,
    touchDaemon: unused,
    touchDaemonsSeen: unused,
    authenticateDaemonProof,
  };
  return devices;
}

/** Shared HTTP/WS boundary fixture; real signatures, explicit unused services. */
export function daemonAuthFixture(
  options: {
    origin?: string;
    nonces?: Set<string>;
    redisFails?: boolean;
    redis?: RedisService;
    beforeVerify?: () => Promise<void>;
    control?: Partial<DaemonControlService>;
    rateLimit?: RateLimitService;
  } = {},
) {
  const origin = options.origin ?? 'http://127.0.0.1';
  const nonces = options.nonces ?? new Set<string>();
  const config: ServerConfig = {
    host: '127.0.0.1',
    port: 0,
    dbUrl: ':memory:',
    dbAuthToken: undefined,
    redisUrl: Redacted.make('redis://localhost:6379'),
    publicOrigin: origin,
    website: undefined,
    rybbit: undefined,
    accessTokenHmacKey: new Uint8Array(64),
    jwtIssuer: 'merkur',
    jwtAudience: 'merkur-clients',
    tokenHmacSecret: Redacted.make('test'),
    authAllowRegistration: false,
    authIdentity: 'username',
    emailDelivery: undefined,
    keydSocket: '/run/merkur-keyd/keyd.sock',
    opaqueServerPublicKey: '',
    trustedProxyHops: 0,
    sessionTokenTtlMs: 60_000,
    webPushContact: undefined,
    edgeRegistrationKeys: new Map(),
    telemetry: undefined,
    traceLevel: 'Info',
    traceSampleRatio: 1,
    traceSlowThresholdMs: 1000,
    boxHostTokenKey: undefined,
    boxHostTimeoutMs: 120_000,
    billing: undefined,
    stunTicketKey: new Uint8Array(64),
    edgeAttachTicketKey: new Uint8Array(64).fill(11),
    stunServers: ['stun.test:3478', 'stun.test:3479'],
    boxHostStunObservers: [],
  };
  const devices = createDaemonIdentityFixture(
    'daemon-1',
    publicKey,
    p256PublicKey,
    options.beforeVerify === undefined ? Effect.void : Effect.promise(options.beforeVerify),
  );
  const redis: RedisService = {
    useCommands: (fn) =>
      Effect.tryPromise({
        try: async () =>
          fn({
            async sendCommand<T>(args: string[]): Promise<T> {
              if (options.redisFails) throw new Error('Replay store unavailable');
              const [command, key, value, nx, px, ttl] = args;
              if (
                command !== 'SET' ||
                key === undefined ||
                value !== '1' ||
                nx !== 'NX' ||
                px !== 'PX' ||
                Number(ttl) < 120_000
              )
                throw new Error('Unexpected replay command');
              const result = nonces.has(key) ? null : 'OK';
              nonces.add(key);
              return result as T;
            },
          }),
        catch: (cause) => new RedisError({ cause, message: 'Replay store unavailable' }),
      }),
    publish: unused,
    subscribe: unused,
    unsubscribe: unused,
    healthSnapshot: unused,
  };
  const control: DaemonControlService = {
    acceptConnection: unused,
    receive: unused,
    disconnect: unused,
    pushRevocationGeneration: unused,
    pushSecretsChanged: unused,
    pushTelemetryChanged: unused,
    startSession: unused,
    registerTraversal: unused,
    cancelSession: unused,
    flushUserDelegationRevocations: unused,
    healthSnapshot: unused,
    awaitCriticalFailure: Effect.never,
    ...options.control,
  };
  const layer = Layer.mergeAll(
    Layer.succeed(ServerConfigService, config),
    Layer.succeed(DeviceServiceTag, devices),
    Layer.succeed(RedisServiceTag, options.redis ?? redis),
    Layer.succeed(DaemonControlServiceTag, control),
    // An account that opted in, so a route the proof admits goes on to accept
    // the report; consent refusals have their own tests in telemetry-routes.
    Layer.succeed(AccountTelemetryServiceTag, {
      read: () => Effect.succeed(true),
      write: (_userId, enabled) => Effect.succeed(enabled),
    }),
    Layer.succeed(
      RateLimitServiceTag,
      options.rateLimit ?? { consume: () => Effect.succeed({ allowed: true }) },
    ),
  );
  const runProgram = ((program, runOptions) =>
    Effect.runPromise(
      Effect.provide(program as Effect.Effect<unknown, unknown, never>, layer),
      runOptions,
    )) as typeof runServerProgram;
  return { runProgram, logger: createLogger('daemon-proof-test'), origin, nonces };
}
