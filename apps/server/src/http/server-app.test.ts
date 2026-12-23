import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ReleaseResponse } from '@merkur/shared/api-schema';
import { Effect, Layer, Redacted } from 'effect';
import { Value } from 'typebox/value';
import { type ServerConfig, ServerConfigService } from '../config';
import { createLogger } from '../logger';
import { createAuthorizeRequest } from '../middleware/authenticated-user';
import type { runServerProgram } from '../runtime';
import { type AuthService, AuthServiceTag } from '../services/auth-service';
import { type BillingService, BillingServiceTag } from '../services/billing-service';
import { type DeviceService, DeviceServiceTag } from '../services/device-service';
import { type RateLimitService, RateLimitServiceTag } from '../services/rate-limit-service';
import { type RoomWaitlistService, RoomWaitlistServiceTag } from '../services/room-waitlist';
import { createServerApp } from './server-app';
import { createDeviceEventsSseLifetime } from './sse';

const SUBMITTED_OPAQUE_REQUEST = 'sensitive-opaque-registration-request';
const PAIRING_ID = Buffer.alloc(32, 0xaa).toString('base64url');
const WEBSITE = { origin: 'https://www.merkur.test' } as const;

/**
 * These probes exercise the composed app rather than an individual route
 * plugin. The error contracts below are produced by `apiErrorPlugin`, which
 * only fires because it is registered before the route plugins — mounting a
 * plugin on its own bypasses it and reports Elysia's defaults instead.
 */
describe('server app error contract', () => {
  test('rejects a malformed body with the documented 400 shape', async () => {
    const response = await handle(
      new Request('https://merkur.test/api/daemon-link/claims', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toHaveProperty('error', 'invalid_request');
    expectSecurityHeaders(response);
  });

  test('rejects surplus link-token creation fields', async () => {
    const response = await handle(
      new Request('https://merkur.test/api/link-token', {
        method: 'POST',
        headers: {
          authorization: 'Bearer token-1',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ pairingId: PAIRING_ID, pairingCode: 'must-not-cross-server' }),
      }),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toHaveProperty('error', 'invalid_request');
    expectSecurityHeaders(response);
  });

  test('never reflects submitted OPAQUE material in a validation failure', async () => {
    const response = await handle(
      new Request('https://merkur.test/api/auth/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://merkur.test' },
        body: JSON.stringify({
          username: 'person@example.com',
          startLoginRequest: 'l'.repeat(128),
          registrationRequest: SUBMITTED_OPAQUE_REQUEST,
        }),
      }),
    );

    expect(response.status).toBe(400);
    const body = await response.text();
    expect(body).not.toContain(SUBMITTED_OPAQUE_REQUEST);
    expect(body).not.toContain('"found"');
    expect(JSON.parse(body)).toHaveProperty('error', 'invalid_request');
    expectSecurityHeaders(response);
  });

  test('hard-cuts password-change endpoints', async () => {
    const responses = await Promise.all(
      ['start', 'finish'].map((operation) =>
        handle(
          new Request(`https://merkur.test/api/auth/password/change/${operation}`, {
            method: 'POST',
            headers: {
              authorization: 'Bearer token-1',
              'content-type': 'application/json',
            },
            body: JSON.stringify({}),
          }),
        ),
      ),
    );

    expect(responses.map((response) => response.status)).toEqual([404, 404]);
  });

  test('answers an unauthenticated API request with JSON, not a bare string', async () => {
    const response = await handle(
      new Request('https://merkur.test/api/link-token', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pairingId: PAIRING_ID }),
      }),
    );

    expect(response.status).toBe(401);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toEqual({ error: 'unauthorized' });
    expectSecurityHeaders(response);
  });

  test('authenticates before validating a protected request body', async () => {
    const response = await handle(
      new Request('https://merkur.test/api/devices/device-1', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: '' }),
      }),
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'unauthorized' });
    expectSecurityHeaders(response);
  });

  test('preserves schema-authored validation details without reflecting the request', async () => {
    // Empty, and one code point past the bound every response holds a name to.
    for (const name of ['', 'n'.repeat(129), '👍'.repeat(129)]) {
      const response = await handle(
        new Request('https://merkur.test/api/devices/device-1', {
          method: 'PATCH',
          headers: { 'content-type': 'application/json', authorization: 'Bearer token-1' },
          body: JSON.stringify({ name }),
        }),
      );

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: 'invalid_request',
        details: 'device name must be 1 to 128 characters',
      });
    }
  });

  test('names its release in the frozen shape, uncached', async () => {
    const response = await handle(new Request('https://merkur.test/api/release'));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(Value.Check(ReleaseResponse, body)).toBe(true);
    expect(body).toEqual({ release: 'dev' });
    expectSecurityHeaders(response);
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
  });

  test('serves exactly the signed files of a stored release, and nothing else', async () => {
    const manifest = await handle(
      new Request('https://merkur.test/api/releases/v1.2.3/merkur-release.json'),
    );
    expect(manifest.status).toBe(200);
    expect(manifest.headers.get('content-type')).toBe('application/json');
    expect(manifest.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(await manifest.text()).toBe('{"manifest":true}\n');

    const archive = await handle(
      new Request('https://merkur.test/api/releases/v1.2.3/merkur-daemon-linux-x64.tar.gz'),
    );
    expect(archive.status).toBe(200);
    expect(archive.headers.get('content-type')).toBe('application/octet-stream');

    for (const missing of [
      '/api/releases/v1.2.4/merkur-release.json',
      '/api/releases/v1.2.3/merkur-release.sig',
      '/api/releases/v1.2.3/secret.txt',
      '/api/releases/dev/merkur-release.json',
      '/api/releases/v1.2.3/..%2Fmerkur-release.json',
    ]) {
      const response = await handle(new Request(`https://merkur.test${missing}`));
      expect(response.status).toBe(404);
    }
  });

  test('answers an unknown API path with the documented 404 shape', async () => {
    const response = await handle(new Request('https://merkur.test/api/does-not-exist'));

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'not_found' });
    expectSecurityHeaders(response);
  });

  test('answers an unknown non-GET path with the documented 404 shape', async () => {
    // The web catch-all only registers GET, so this reaches Elysia's built-in
    // not-found path rather than `webRoutesPlugin`.
    const response = await handle(
      new Request('https://merkur.test/definitely-not-a-route', { method: 'POST' }),
    );

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'not_found' });
    expectSecurityHeaders(response);
  });

  test('does not leak an unmapped failure message', async () => {
    // Deliberate dummy credential for the error-redaction assertion below.
    const secret = 'postgres://user:hunter2@db.internal/merkur'; // trufflehog:ignore
    const response = await handle(
      new Request('https://merkur.test/api/link-token', {
        method: 'POST',
        headers: {
          authorization: 'Bearer token-1',
          'content-type': 'application/json',
        },
        body: JSON.stringify({}),
      }),
      {
        createLinkToken: () => Effect.die(new Error(secret)),
      },
    );

    expect(response.status).toBe(500);
    const body = await response.text();
    expect(body).not.toContain(secret);
    expect(body).not.toContain('hunter2');
    expect(JSON.parse(body)).toEqual({ error: 'internal_error' });
    expectSecurityHeaders(response);
  });
});

describe('server app website', () => {
  test("answers the checkout page's token read with the website's CORS headers", async () => {
    const response = await handle(tokenRead(), {}, WEBSITE);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ clientToken: CLIENT_TOKEN });
    expectWebsiteCors(response);
    expectSecurityHeaders(response);
  });

  test("answers the pricing section's offer read with the website's CORS headers", async () => {
    const response = await handle(
      new Request('https://merkur.test/api/billing/offer', {
        headers: { origin: WEBSITE.origin },
      }),
      {},
      WEBSITE,
    );

    expectWebsiteCors(response);
  });

  test("answers the waitlist's posted address with the website's CORS headers", async () => {
    const requested: string[] = [];
    const response = await handle(
      new Request('https://merkur.test/api/waitlist', {
        method: 'POST',
        headers: {
          origin: WEBSITE.origin,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: 'address=carol%40example.com&room=ultra',
      }),
      {},
      WEBSITE,
      {
        requestCode: (address) => Effect.sync(() => void requested.push(address)),
      },
    );

    expect(response.status).toBe(204);
    expect(requested).toEqual(['carol@example.com']);
    expectWebsiteCors(response);
  });

  test('names no website on a deployment without one', async () => {
    const response = await handle(tokenRead());

    expect(response.headers.get('access-control-allow-origin')).toBeNull();
  });
});

const CLIENT_TOKEN = `test_${'a'.repeat(27)}`;

function tokenRead(): Request {
  return new Request('https://merkur.test/api/billing/paddle', {
    headers: { origin: WEBSITE.origin },
  });
}

function expectWebsiteCors(response: Response): void {
  expect(response.headers.get('access-control-allow-origin')).toBe(WEBSITE.origin);
  expect(response.headers.get('vary')).toBe('Origin');
}

function expectSecurityHeaders(response: Response): void {
  expect(response.headers.get('Content-Security-Policy')).toContain("default-src 'self'");
  expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
  expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
  expect(response.headers.get('Cross-Origin-Opener-Policy')).toBe('same-origin');
}

/** Billing as far as these tests reach it: the public token, and nothing else. */
const unusedBilling: BillingService = {
  read: () => Effect.die(new Error('unexpected billing read')),
  checkout: () => Effect.die(new Error('unexpected checkout')),
  changePlan: () => Effect.die(new Error('unexpected plan change')),
  setExtraQuarters: () => Effect.die(new Error('unexpected room change')),
  setExtraMachines: () => Effect.die(new Error('unexpected machine change')),
  portal: () => Effect.die(new Error('unexpected portal')),
  refund: () => Effect.die(new Error('unexpected refund')),
  cancelAtPeriodEnd: () => Effect.die(new Error('unexpected plan end')),
  confirmEnded: () => Effect.die(new Error('unexpected plan end check')),
  verify: () => false,
  notify: () => Effect.die(new Error('unexpected notification')),
  drainCancellations: () => Effect.void,
  followRefunds: () => Effect.void,
  expireCheckouts: () => Effect.void,
  clientToken: `test_${'a'.repeat(27)}`,
  offer: () => Effect.succeed({ locale: { country: 'DE', currency: 'EUR' }, room: 4 }),
};

const RELEASE_STORE = (() => {
  const store = mkdtempSync(path.join(tmpdir(), 'merkur-release-store-'));
  mkdirSync(path.join(store, 'v1.2.3'));
  writeFileSync(path.join(store, 'v1.2.3', 'merkur-release.json'), '{"manifest":true}\n');
  writeFileSync(path.join(store, 'v1.2.3', 'merkur-daemon-linux-x64.tar.gz'), 'archive');
  writeFileSync(path.join(store, 'secret.txt'), 'outside any release');
  return store;
})();

function handle(
  request: Request,
  deviceOverrides: Partial<DeviceService> = {},
  website: ServerConfig['website'] = undefined,
  waitlist: Partial<RoomWaitlistService> = {},
): Promise<Response> {
  const config = { ...createConfig(), website };
  const runProgram = makeRunServerProgram(config, deviceOverrides, waitlist);
  const app = createServerApp({
    deviceEventsLifetime: createDeviceEventsSseLifetime(),
    config,
    runServerProgram: runProgram,
    authorizeRequest: createAuthorizeRequest(runProgram),
    logger: createLogger('server-app-test'),
    webIndexFile: '/nonexistent/index.html',
    webDistDirectory: '/nonexistent',
    daemonReleaseStoreDirectory: RELEASE_STORE,
  });
  return app.handle(request);
}

function createDeviceService(overrides: Partial<DeviceService>): DeviceService {
  const unexpected = (name: string) =>
    Effect.die(new Error(`unexpected device service call: ${name}`));
  return {
    listDevices: () => unexpected('listDevices'),
    getDevice: () => unexpected('getDevice'),
    createLinkToken: () => unexpected('createLinkToken'),
    resolveBox: () => unexpected('resolveBox'),
    listAccountBoxes: () => unexpected('listAccountBoxes'),
    getDaemonSessionIdentity: () => unexpected('getDaemonSessionIdentity'),
    renameDevice: () => unexpected('renameDevice'),
    deleteDevice: () => unexpected('deleteDevice'),
    authenticateDaemonProof: () => unexpected('authenticateDaemonProof'),
    touchDaemon: () => unexpected('touchDaemon'),
    touchDaemonsSeen: () => unexpected('touchDaemonsSeen'),
    ...overrides,
  };
}

function createAuthService(): AuthService {
  const unexpected = (name: string) =>
    Effect.die(new Error(`unexpected auth service call: ${name}`));
  return {
    startAuth: () => unexpected('startAuth'),
    requestEmailCode: () => unexpected('requestEmailCode'),
    finishRegistration: () => unexpected('finishRegistration'),
    verifyLogin: () => unexpected('verifyLogin'),
    finishLogin: () => unexpected('finishLogin'),
    startPasswordChange: () => unexpected('startPasswordChange'),
    changePassword: () => unexpected('changePassword'),
    requestPasswordResetCode: () => unexpected('requestPasswordResetCode'),
    verifyPasswordResetCode: () => unexpected('verifyPasswordResetCode'),
    startPasswordReset: () => unexpected('startPasswordReset'),
    finishPasswordReset: () => unexpected('finishPasswordReset'),
    refresh: () => unexpected('refresh'),
    logout: () => unexpected('logout'),
    // Any bearer token presented by these probes is treated as valid, so the
    // 401 case is reached only when no token is sent at all.
    verifyBearerToken: () =>
      Effect.succeed({
        userId: 'user-1',
        delegationId: 'delegation-1',
        delegationExpiresAt: Date.now() + 60_000,
      }),
    listBrowserSessions: () => unexpected('listBrowserSessions'),
    revokeBrowserSessions: () => unexpected('revokeBrowserSessions'),
    requireActiveDelegation: () => unexpected('requireActiveDelegation'),
    scheduleAccountDeletion: () => unexpected('scheduleAccountDeletion'),
    accountsDueForDeletion: () => unexpected('accountsDueForDeletion'),
    purgeAccount: () => unexpected('purgeAccount'),
  };
}

function createConfig(): ServerConfig {
  return {
    host: '0.0.0.0',
    port: 3000,
    dbUrl: ':memory:',
    dbAuthToken: undefined,
    redisUrl: Redacted.make('redis://127.0.0.1:6379'),
    publicOrigin: 'https://merkur.test',
    website: undefined,
    rybbit: undefined,
    accessTokenHmacKey: new Uint8Array(64),
    jwtIssuer: 'merkur-test',
    jwtAudience: 'merkur-test',
    tokenHmacSecret: Redacted.make('hmac-secret'),
    authAllowRegistration: true,
    authIdentity: 'username',
    emailDelivery: undefined,
    keydSocket: '/run/merkur-keyd/keyd.sock',
    opaqueServerPublicKey: Buffer.alloc(32).toString('base64url'),
    trustedProxyHops: 1,
    sessionTokenTtlMs: 60_000,
    webPushContact: undefined,
    edgeRegistrationKeys: new Map(),
    telemetry: undefined,
    traceLevel: 'Info',
    traceSampleRatio: 1,
    traceSlowThresholdMs: 1_000,
    boxHostTokenKey: undefined,
    boxHostTimeoutMs: 120_000,
    billing: undefined,
    stunTicketKey: new Uint8Array(64),
    edgeAttachTicketKey: new Uint8Array(64).fill(11),
    stunServers: ['stun.test:3478', 'stun.test:3479'],
    boxHostStunObservers: [],
  };
}

function makeRunServerProgram(
  config: ServerConfig,
  deviceOverrides: Partial<DeviceService>,
  waitlist: Partial<RoomWaitlistService>,
): typeof runServerProgram {
  const rateLimit: RateLimitService = {
    consume: () => Effect.succeed({ allowed: true }),
  };
  const unexpected = () => Effect.die(new Error('unexpected waitlist call'));
  const layer = Layer.mergeAll(
    Layer.succeed(RoomWaitlistServiceTag, {
      available: true,
      join: unexpected,
      leave: unexpected,
      requestCode: unexpected,
      confirm: unexpected,
      notify: unexpected,
      ...waitlist,
    }),
    Layer.succeed(ServerConfigService, config),
    Layer.succeed(DeviceServiceTag, createDeviceService(deviceOverrides)),
    Layer.succeed(AuthServiceTag, createAuthService()),
    Layer.succeed(RateLimitServiceTag, rateLimit),
    Layer.succeed(BillingServiceTag, unusedBilling),
  );
  return ((program) =>
    Effect.runPromise(
      Effect.provide(program as Effect.Effect<unknown, unknown, never>, layer),
    )) as typeof runServerProgram;
}
