import { describe, expect, test } from 'bun:test';
import { Effect, Layer } from 'effect';
import { Elysia } from 'elysia';

import { createLogger } from '../../logger';
import type { runServerProgram } from '../../runtime';
import { type RateLimitCheck, RateLimitServiceTag } from '../../services/rate-limit-service';
import {
  type RoomWaitlistService,
  RoomWaitlistServiceTag,
  WaitlistError,
} from '../../services/room-waitlist';
import { apiErrorPlugin } from '../api-errors';
import { waitlistRoutesPlugin } from './waitlist-routes';

function makeApp(
  waitlist: Partial<RoomWaitlistService>,
  allowed = true,
  checked: RateLimitCheck[] = [],
) {
  const unexpected = () => Effect.die(new Error('unexpected waitlist call'));
  const service: RoomWaitlistService = {
    available: true,
    join: unexpected,
    leave: unexpected,
    requestCode: unexpected,
    confirm: unexpected,
    notify: unexpected,
    ...waitlist,
  };
  const layer = Layer.mergeAll(
    Layer.succeed(RoomWaitlistServiceTag, service),
    Layer.succeed(RateLimitServiceTag, {
      consume: (check) => {
        checked.push(check);
        return Effect.succeed(
          allowed ? { allowed: true } : { allowed: false, retryAfterMs: 1_000 },
        );
      },
    }),
  );
  // SAFETY: the routes need the waitlist and the rate limiter, which `layer` provides.
  const run = ((program) =>
    Effect.runPromise(
      Effect.provide(program as Effect.Effect<unknown, unknown, never>, layer),
    )) as typeof runServerProgram;
  return new Elysia({ normalize: false }).use(apiErrorPlugin).use(
    waitlistRoutesPlugin({
      runServerProgram: run,
      logger: createLogger('waitlist-routes-test'),
      trustedProxyHops: 0,
    }),
  );
}

/** A form posted as the website's waitlist posts it: a CORS simple request. */
function form(path: string, fields: Record<string, string>) {
  return new Request(`http://merkur.test${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  });
}

describe('waitlist routes', () => {
  test("mail a code to a visitor's address, spelled as an account's, within each budget", async () => {
    const asked: string[] = [];
    const checked: RateLimitCheck[] = [];
    const app = makeApp(
      {
        requestCode: (address, quarters) =>
          Effect.sync(() => void asked.push(`${address} ${quarters}`)),
      },
      true,
      checked,
    );
    const ultra = await app.handle(
      form('/api/waitlist', { address: ' Carol@Example.COM ', room: 'ultra' }),
    );
    expect(ultra.status).toBe(204);
    const mini = await app.handle(
      form('/api/waitlist', { address: 'dave@example.com', room: 'mini' }),
    );
    expect(mini.status).toBe(204);
    expect(asked).toEqual(['carol@example.com 4', 'dave@example.com 1']);
    expect(checked.slice(0, 3)).toEqual([
      { key: 'waitlist:code:unknown', limit: 5, windowMs: 600_000 },
      { key: 'waitlist:code:addr:carol@example.com', limit: 3, windowMs: 600_000 },
      { key: 'waitlist:code', limit: 60, windowMs: 60_000 },
    ]);
  });

  test('refuse an address no mail reaches, room no card sells, and a visitor past the budget', async () => {
    const app = makeApp({ requestCode: () => Effect.void });
    const nowhere = await app.handle(form('/api/waitlist', { address: 'carol', room: 'ultra' }));
    expect([nowhere.status, await nowhere.json()]).toEqual([400, { error: 'address_invalid' }]);
    const pool = await app.handle(
      form('/api/waitlist', { address: 'carol@example.com', room: 'pool' }),
    );
    expect(pool.status).toBe(400);
    const limited = await makeApp({ requestCode: () => Effect.void }, false).handle(
      form('/api/waitlist', { address: 'carol@example.com', room: 'ultra' }),
    );
    expect(limited.status).toBe(429);
    const off = await makeApp({
      requestCode: () => Effect.fail(new WaitlistError({ code: 'waitlist_unavailable' })),
    }).handle(form('/api/waitlist', { address: 'carol@example.com', room: 'ultra' }));
    expect([off.status, await off.json()]).toEqual([503, { error: 'waitlist_unavailable' }]);
  });

  test('a code the address was mailed puts it on the list; any other is a conflict', async () => {
    const confirmed: string[] = [];
    const app = makeApp({
      confirm: (address, code) =>
        code === '123456'
          ? Effect.sync(() => void confirmed.push(address))
          : Effect.fail(new WaitlistError({ code: 'code_invalid' })),
    });
    const right = await app.handle(
      form('/api/waitlist/confirm', { address: 'carol@example.com', code: '123456' }),
    );
    expect(right.status).toBe(204);
    const wrong = await app.handle(
      form('/api/waitlist/confirm', { address: 'carol@example.com', code: '654321' }),
    );
    expect([wrong.status, await wrong.json()]).toEqual([409, { error: 'code_invalid' }]);
    const short = await app.handle(
      form('/api/waitlist/confirm', { address: 'carol@example.com', code: '12345' }),
    );
    expect(short.status).toBe(400);
    expect(confirmed).toEqual(['carol@example.com']);
  });
});
