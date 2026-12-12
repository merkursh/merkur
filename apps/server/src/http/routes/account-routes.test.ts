import { describe, expect, test } from 'bun:test';
import { Effect, Layer } from 'effect';
import { Elysia } from 'elysia';
import type { Kysely } from 'kysely';

import { DatabaseService } from '../../db/client';
import { createMigratedKyselyDatabase } from '../../db/migrate';
import type { DatabaseSchema } from '../../db/types';
import { createLogger } from '../../logger';
import type { runServerProgram } from '../../runtime';
import {
  type AccountTelemetryService,
  AccountTelemetryServiceTag,
} from '../../services/account-telemetry-service';
import { infrastructureError } from '../../services/errors';
import { RateLimitServiceTag } from '../../services/rate-limit-service';
import { apiErrorPlugin } from '../api-errors';
import { accountRoutesPlugin } from './account-routes';

const AUTHORIZED = async () => ({
  userId: 'user-1',
  delegationId: 'delegation-1',
  delegationExpiresAt: Date.now() + 60_000,
});

function makeApp(
  service: AccountTelemetryService,
  authorizeRequest: typeof AUTHORIZED | (() => Promise<null>) = AUTHORIZED,
  db: Kysely<DatabaseSchema> | null = null,
  allowed = true,
) {
  const layer = Layer.mergeAll(
    Layer.succeed(AccountTelemetryServiceTag, service),
    ...(db === null ? [] : [Layer.succeed(DatabaseService, db)]),
    Layer.succeed(RateLimitServiceTag, {
      consume: () =>
        Effect.succeed(allowed ? { allowed: true } : { allowed: false, retryAfterMs: 1_000 }),
    }),
  );
  // SAFETY: the telemetry route needs its service, and the notice route the
  // database and the rate limiter: all three are in `layer`.
  const run = ((program) =>
    Effect.runPromise(
      Effect.provide(program as Effect.Effect<unknown, unknown, never>, layer),
    )) as typeof runServerProgram;
  return new Elysia({ normalize: false }).use(apiErrorPlugin).use(
    accountRoutesPlugin({
      runServerProgram: run,
      authorizeRequest,
      logger: createLogger('account-routes-test'),
    }),
  );
}

type TestBody = { readonly enabled?: boolean | number | string | null; readonly extra?: boolean };

function put(body: TestBody): Request {
  return new Request('https://merkur.test/api/account/telemetry', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function unexpectedService(): AccountTelemetryService {
  return {
    read: () => Effect.die('unexpected telemetry read'),
    write: () => Effect.die('unexpected telemetry write'),
  };
}

describe('account telemetry route', () => {
  test('writes for the authenticated account and responds with the stored value', async () => {
    const writes: Array<{ userId: string; enabled: boolean }> = [];
    const app = makeApp({
      ...unexpectedService(),
      write: (userId, enabled) =>
        Effect.sync(() => {
          writes.push({ userId, enabled });
          return true;
        }),
    });
    const response = await app.handle(put({ enabled: false }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ enabled: true });
    expect(writes).toEqual([{ userId: 'user-1', enabled: false }]);
  });

  test('requires authentication before writing', async () => {
    const response = await makeApp(unexpectedService(), async () => null).handle(
      put({ enabled: false }),
    );
    expect(response.status).toBe(401);
  });

  test('requires exactly one boolean and never coerces it', async () => {
    const app = makeApp(unexpectedService());
    for (const body of [
      {},
      { enabled: 1 },
      { enabled: 'true' },
      { enabled: null },
      { enabled: false, extra: true },
    ]) {
      expect((await app.handle(put(body))).status).toBe(400);
    }
  });

  test('maps a settings failure through the shared error handler', async () => {
    const app = makeApp({
      ...unexpectedService(),
      write: () =>
        Effect.fail(
          infrastructureError('database', 'write-account-telemetry')(new Error('private detail')),
        ),
    });
    const response = await app.handle(put({ enabled: false }));
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'internal_error' });
  });

  test('has no telemetry GET route', async () => {
    expect(
      (
        await makeApp(unexpectedService()).handle(
          new Request('https://merkur.test/api/account/telemetry'),
        )
      ).status,
    ).toBe(404);
  });
});

/** A notice body as a browser might send it, the ones the schema refuses included. */
interface NoticeTestBody {
  readonly place: string;
  readonly missing: readonly string[];
  readonly extra?: boolean;
}

function notice(
  body: NoticeTestBody,
  userAgent = 'Mozilla/5.0 (X11; Linux x86_64) Firefox/128.0',
): Request {
  return new Request('https://merkur.test/api/account/browser-notices', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': userAgent },
    body: JSON.stringify(body),
  });
}

describe('browser notice route', () => {
  test('keeps one record per account, place, browser and release', async () => {
    const db = await createMigratedKyselyDatabase<DatabaseSchema>(':memory:');
    try {
      await db
        .insertInto('users')
        .values({
          id: 'user-1',
          username: 'user-1',
          opaque_registration_record: 'record',
          root_public_key: 'key',
          root_key_commitment: 'commitment',
          root_epoch: 1,
          root_envelope_nonce: 'nonce',
          root_envelope_ciphertext: 'ciphertext',
          created_at: 1,
        })
        .execute();
      const app = makeApp(unexpectedService(), AUTHORIZED, db);
      const connect = { place: 'connect', missing: ['webtransport', 'webgpu'] };
      expect((await app.handle(notice(connect))).status).toBe(204);
      expect((await app.handle(notice(connect))).status).toBe(204);
      expect((await app.handle(notice({ place: 'sign-in', missing: ['webgpu'] }))).status).toBe(
        204,
      );
      expect(
        await db
          .selectFrom('browser_notices')
          .select(['user_id', 'place', 'missing', 'user_agent', 'build', 'transaction_id'])
          .orderBy('place')
          .execute(),
      ).toEqual([
        {
          user_id: 'user-1',
          place: 'connect',
          missing: 'webgpu webtransport',
          user_agent: 'Mozilla/5.0 (X11; Linux x86_64) Firefox/128.0',
          build: 'dev',
          transaction_id: null,
        },
        {
          user_id: 'user-1',
          place: 'sign-in',
          missing: 'webgpu',
          user_agent: 'Mozilla/5.0 (X11; Linux x86_64) Firefox/128.0',
          build: 'dev',
          transaction_id: null,
        },
      ]);
    } finally {
      await db.destroy();
    }
  });

  test('records only a notice that a browser cannot open sessions, for a signed-in account', async () => {
    const app = makeApp(unexpectedService());
    for (const body of [
      { place: 'connect', missing: [] },
      { place: 'checkout', missing: ['webgpu'] },
      { place: 'connect', missing: ['webgl'] },
      { place: 'connect', missing: ['webgpu'], extra: true },
    ]) {
      expect((await app.handle(notice(body))).status).toBe(400);
    }
    const signedOut = makeApp(unexpectedService(), async () => null);
    expect((await signedOut.handle(notice({ place: 'connect', missing: ['webgpu'] }))).status).toBe(
      401,
    );
    const limited = makeApp(unexpectedService(), AUTHORIZED, null, false);
    expect((await limited.handle(notice({ place: 'connect', missing: ['webgpu'] }))).status).toBe(
      429,
    );
  });
});
