import { describe, expect, test } from 'bun:test';
import type {
  SecretProfileCreateBody,
  SecretProfileDeleteBody,
  SecretProfileWriteBody,
} from '@merkur/shared/api-schema';
import { Effect, Layer } from 'effect';
import { Elysia } from 'elysia';
import type { Static } from 'typebox';

import { createLogger } from '../../logger';
import type { runServerProgram } from '../../runtime';
import {
  SecretBoxNotFoundError,
  SecretDeliveryConflictError,
  SecretDeliveryUnauthorizedError,
} from '../../services/secret-deliveries';
import {
  SecretProfileConflictError,
  type SecretProfileError,
  SecretProfileLimitError,
  SecretProfileNotFoundError,
  type SecretProfileService,
  SecretProfileServiceTag,
} from '../../services/secret-profile-service';
import { apiErrorPlugin } from '../api-errors';
import { secretProfileRoutesPlugin } from './secret-profile-routes';

const PROFILE = 'c'.repeat(32);
const SEALED = 'A'.repeat(Math.ceil((1_600 * 4) / 3));
const PROFILE_BODY = { nonce: 'A'.repeat(16), ciphertext: 'B'.repeat(40) };
const DELIVERY = {
  deviceId: 'box-1',
  revision: 2,
  challenge: Buffer.alloc(32, 2).toString('base64url'),
  epoch: 3,
  sealed: SEALED,
  certificate: '{"delegationId":"d-1"}',
  signature: Buffer.alloc(4_627, 1).toString('base64url'),
};
/** A signed secrets index, as the browser writes it; the service checks the signature. */
const INDEX = {
  version: 3,
  nonce: 'A'.repeat(16),
  ciphertext: 'C'.repeat(40),
  certificate: '{"delegationId":"d-1"}',
  signature: Buffer.alloc(4_627, 2).toString('base64url'),
};

function makeApp(profiles: Partial<SecretProfileService>, signedIn = true) {
  const unexpected = () => Effect.die(new Error('unexpected secret profile call'));
  const service: SecretProfileService = {
    list: unexpected,
    create: unexpected,
    write: unexpected,
    remove: unexpected,
    ...profiles,
  };
  const layer = Layer.succeed(SecretProfileServiceTag, service);
  // SAFETY: the routes need only the secret profile service, which `layer` provides.
  const run = ((program) =>
    Effect.runPromise(
      // SAFETY: as above, `layer` provides every service these routes ask for.
      Effect.provide(program as Effect.Effect<unknown, unknown, never>, layer),
    )) as typeof runServerProgram;
  return new Elysia({ normalize: false }).use(apiErrorPlugin).use(
    secretProfileRoutesPlugin({
      runServerProgram: run,
      authorizeRequest: async () =>
        signedIn
          ? { userId: 'user-1', delegationId: 'd-1', delegationExpiresAt: Date.now() + 60_000 }
          : null,
      logger: createLogger('secret-profile-routes-test'),
    }),
  );
}

const HEADERS = { 'content-type': 'application/json', authorization: 'Bearer token' };

/** Every body these routes take, as the browser sends them. */
type Body =
  | Static<typeof SecretProfileCreateBody>
  | Static<typeof SecretProfileWriteBody>
  | Static<typeof SecretProfileDeleteBody>;

/** A request carrying `json` as its body, as written. */
function requestOf(method: string, path: string, json: string): Request {
  return new Request(`http://merkur.test${path}`, { method, headers: HEADERS, body: json });
}

function request(method: string, path: string, body: Body): Request {
  return requestOf(method, path, JSON.stringify(body));
}

/** The authenticated browser a write names, as the routes pass it on. */
const BROWSER = { userId: 'user-1', delegationId: 'd-1' };

const version = (next: number) => ({ id: PROFILE, version: next, ...PROFILE_BODY });

describe('secret profile routes', () => {
  test('create, write and delete reach the service with what the browser sealed', async () => {
    const calls: string[] = [];
    const app = makeApp({
      create: (...args) => Effect.sync(() => void calls.push(JSON.stringify(['create', ...args]))),
      write: (...args) => Effect.sync(() => void calls.push(JSON.stringify(['write', ...args]))),
      remove: (...args) => Effect.sync(() => void calls.push(JSON.stringify(['remove', ...args]))),
    });
    expect(
      (
        await app.handle(
          request('POST', '/api/secret-profiles', { id: PROFILE, ...PROFILE_BODY, index: INDEX }),
        )
      ).status,
    ).toBe(204);
    expect(
      (
        await app.handle(
          request('PUT', '/api/secret-profiles', {
            profiles: [version(2)],
            index: INDEX,
            deliveries: [DELIVERY],
          }),
        )
      ).status,
    ).toBe(204);
    expect(
      (
        await app.handle(
          request('DELETE', `/api/secret-profiles/${PROFILE}`, {
            index: INDEX,
            deliveries: [DELIVERY],
          }),
        )
      ).status,
    ).toBe(204);
    expect(calls).toEqual([
      JSON.stringify(['create', BROWSER, PROFILE, PROFILE_BODY, INDEX]),
      JSON.stringify(['write', BROWSER, [version(2)], INDEX, [DELIVERY]]),
      JSON.stringify(['remove', BROWSER, PROFILE, INDEX, [DELIVERY]]),
    ]);
  });

  test('each refusal has its own answer', async () => {
    const answer = async (error: SecretProfileError) => {
      const app = makeApp({ write: () => Effect.fail(error) });
      const response = await app.handle(
        request('PUT', '/api/secret-profiles', {
          profiles: [version(2)],
          index: null,
          deliveries: [],
        }),
      );
      return [response.status, await response.json()];
    };
    expect(await answer(new SecretDeliveryConflictError())).toEqual([
      409,
      { error: 'secret_profile_stale' },
    ]);
    expect(await answer(new SecretProfileConflictError({ reason: 'profile_version' }))).toEqual([
      409,
      { error: 'secret_profile_stale' },
    ]);
    expect(await answer(new SecretBoxNotFoundError({ deviceId: 'box-1' }))).toEqual([
      404,
      { error: 'box_not_found' },
    ]);
    expect(await answer(new SecretDeliveryUnauthorizedError({ deviceId: 'box-1' }))).toEqual([
      403,
      { error: 'secret_delivery_unauthorized' },
    ]);
    expect(await answer(new SecretProfileLimitError({ limit: 50 }))).toEqual([
      409,
      { error: 'secret_profile_limit' },
    ]);
    expect(await answer(new SecretProfileNotFoundError({ profileId: PROFILE }))).toEqual([
      404,
      { error: 'secret_profile_not_found' },
    ]);
  });

  test('malformed ids, versions, sizes and counts are refused before the service runs', async () => {
    const app = makeApp({});
    for (const body of [
      { id: 'not-hex', ...PROFILE_BODY, index: INDEX },
      { id: PROFILE, nonce: 'short', ciphertext: PROFILE_BODY.ciphertext, index: INDEX },
      // A profile created without the index that names it.
      { id: PROFILE, ...PROFILE_BODY },
    ]) {
      expect(
        (await app.handle(requestOf('POST', '/api/secret-profiles', JSON.stringify(body)))).status,
      ).toBe(400);
    }
    for (const body of [
      { profiles: [version(0)], index: null, deliveries: [] },
      { profiles: [], index: null, deliveries: [{ ...DELIVERY, revision: 0 }] },
      { profiles: [], index: null, deliveries: [{ ...DELIVERY, challenge: 'AAAA' }] },
      { profiles: [], index: null, deliveries: [{ ...DELIVERY, sealed: 'AAAA' }] },
      { profiles: [version(2), version(3), version(4)], index: null, deliveries: [] },
      { profiles: [], index: { ...INDEX, version: 0 }, deliveries: [] },
      { profiles: [], index: null, deliveries: [{ ...DELIVERY, epoch: 0 }] },
      { profiles: [], deliveries: [] },
    ]) {
      expect(
        (await app.handle(requestOf('PUT', '/api/secret-profiles', JSON.stringify(body)))).status,
      ).toBe(400);
    }
  });

  test('a request without a session is refused', async () => {
    const app = makeApp({}, false);
    expect(
      (
        await app.handle(
          new Request('http://merkur.test/api/secret-profiles', { headers: HEADERS }),
        )
      ).status,
    ).toBe(401);
  });
});
