import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { Effect, Exit, Redacted, Scope } from 'effect';
import type { Kysely } from 'kysely';

import { createMigratedKyselyDatabase } from '../db/migrate';
import type { DatabaseSchema } from '../db/types';
import { createLogger } from '../logger';
import {
  createRybbitReporter,
  queueRybbitErasure,
  type RybbitReporter,
  readAccountTraits,
  SILENT_RYBBIT_REPORTER,
  syncRybbitAccounts,
} from './rybbit-reporter';

const USER_KEY = new Uint8Array(32).fill(5);
const hashed = (userId: string) =>
  createHmac('sha256', USER_KEY).update(userId, 'utf8').digest('base64url');

interface Received {
  readonly method: string;
  readonly path: string;
  readonly authorization: string | null;
  readonly userAgent: string | null;
  readonly body: unknown;
}

let rybbit: Bun.Server<undefined>;
let received: Received[];
/** What the fake Rybbit answers every request with. */
let answer: number;
/** Settles once the fake Rybbit has received `count` requests. */
let arrivals: { readonly count: number; readonly resolve: () => void }[];
let db: Kysely<DatabaseSchema>;
let scope: Scope.Closeable;

beforeEach(async () => {
  received = [];
  answer = 200;
  arrivals = [];
  rybbit = Bun.serve({
    port: 0,
    async fetch(request) {
      const text = await request.text();
      received.push({
        method: request.method,
        path: new URL(request.url).pathname,
        authorization: request.headers.get('authorization'),
        userAgent: request.headers.get('user-agent'),
        body: text === '' ? null : JSON.parse(text),
      });
      for (const arrival of arrivals) if (received.length >= arrival.count) arrival.resolve();
      return new Response('{}', { status: answer });
    },
  });
  db = await createMigratedKyselyDatabase<DatabaseSchema>(':memory:');
  scope = Effect.runSync(Scope.make());
});

afterEach(async () => {
  await Effect.runPromise(Scope.close(scope, Exit.void));
  await rybbit.stop(true);
  await db.destroy();
});

function reporter(): RybbitReporter {
  return createRybbitReporter({
    rybbit: {
      host: `http://127.0.0.1:${rybbit.port}`,
      siteId: '1',
      apiKey: Redacted.make('rb_org_key'),
      userKey: Redacted.make(USER_KEY),
    },
    appHostname: 'app.merkur.test',
    logger: createLogger('rybbit-reporter-test'),
    scope,
    timeout: '5 seconds',
  });
}

/** Settles once the forked sends have reached the fake Rybbit. */
function settled(count: number): Promise<void> {
  if (received.length >= count) return Promise.resolve();
  return new Promise((resolve) => arrivals.push({ count, resolve }));
}

async function insertUser(id: string, createdAt: number, privilegedAt: number | null = null) {
  await db
    .insertInto('users')
    .values({
      id,
      username: id,
      opaque_registration_record: 'record',
      root_public_key: 'key',
      root_key_commitment: 'commitment',
      root_epoch: 1,
      root_envelope_nonce: 'nonce',
      root_envelope_ciphertext: 'ciphertext',
      created_at: createdAt,
      privileged_at: privilegedAt,
    })
    .execute();
}

async function insertSubscription(userId: string, plan: string, status: string) {
  await db
    .insertInto('subscriptions')
    .values({
      user_id: userId,
      subscription_id: `sub_${userId}`,
      customer_id: `ctm_${userId}`,
      status,
      plan,
      first_plan: plan,
      first_transaction_id: `txn_${userId}`,
      paddle_updated_at: 1,
    })
    .execute();
}

describe('rybbit reporter', () => {
  test("a sign-up names the visitor's device as the account, then counts the step", async () => {
    const traits = { plan: 'trial', paying: false, registered: '2026-12' } as const;
    await Effect.runPromise(
      reporter().signedUp(
        'user-1',
        { ip: '203.0.113.7', userAgent: `Mozilla/5.0 ${'x'.repeat(600)}` },
        traits,
      ),
    );
    await settled(2);
    const userAgent = `Mozilla/5.0 ${'x'.repeat(600)}`.slice(0, 512);
    expect(received).toEqual([
      {
        method: 'POST',
        path: '/api/identify',
        authorization: 'Bearer rb_org_key',
        userAgent: '',
        body: {
          site_id: '1',
          user_id: hashed('user-1'),
          traits,
          ip_address: '203.0.113.7',
          user_agent: userAgent,
        },
      },
      {
        method: 'POST',
        path: '/api/track',
        authorization: 'Bearer rb_org_key',
        userAgent: '',
        body: {
          site_id: '1',
          type: 'custom_event',
          hostname: 'app.merkur.test',
          pathname: '/',
          event_name: 'signup',
          user_id: hashed('user-1'),
          ip_address: '203.0.113.7',
          user_agent: userAgent,
        },
      },
    ]);
  });

  test('a step no request carried names the account as its device, and no user agent', async () => {
    await Effect.runPromise(reporter().step('purchase', 'user-1', null, { plan: 'pro' }));
    // An address Rybbit cannot parse is left out rather than refused with the event.
    await Effect.runPromise(
      reporter().step('checkout_started', 'user-1', { ip: 'unknown', userAgent: null }),
    );
    await settled(2);
    expect(received.map((request) => [request.userAgent, request.body])).toEqual([
      [
        '',
        {
          site_id: '1',
          type: 'custom_event',
          hostname: 'app.merkur.test',
          pathname: '/',
          event_name: 'purchase',
          user_id: hashed('user-1'),
          anonymous_id: hashed('user-1'),
          properties: '{"plan":"pro"}',
        },
      ],
      [
        '',
        {
          site_id: '1',
          type: 'custom_event',
          hostname: 'app.merkur.test',
          pathname: '/',
          event_name: 'checkout_started',
          user_id: hashed('user-1'),
        },
      ],
    ]);
  });

  test("an account's plan follows its subscription, else its trial; a privileged account is unlimited", async () => {
    const now = Date.UTC(2026, 3, 3);
    await insertUser('ended', Date.UTC(2026, 0, 31, 23, 59));
    await insertUser('pro', Date.UTC(2026, 1, 1));
    await insertUser('lapsed', Date.UTC(2026, 2, 1));
    await insertUser('staff', Date.UTC(2026, 3, 1), 1);
    await insertUser('trying', Date.UTC(2026, 3, 1));
    await insertSubscription('pro', 'pro', 'past_due');
    await insertSubscription('lapsed', 'ultra', 'canceled');
    expect(await readAccountTraits(db, now)).toEqual([
      { userId: 'ended', traits: { plan: 'none', paying: false, registered: '2026-01' } },
      { userId: 'lapsed', traits: { plan: 'none', paying: false, registered: '2026-03' } },
      { userId: 'pro', traits: { plan: 'pro', paying: true, registered: '2026-02' } },
      { userId: 'staff', traits: { plan: 'unlimited', paying: false, registered: '2026-04' } },
      { userId: 'trying', traits: { plan: 'trial', paying: false, registered: '2026-04' } },
    ]);
    expect(await readAccountTraits(db, now, 'pro')).toEqual([
      { userId: 'pro', traits: { plan: 'pro', paying: true, registered: '2026-02' } },
    ]);
  });

  test('a sync erases erased accounts until Rybbit has, then writes every account', async () => {
    await insertUser('kept', Date.UTC(2026, 10, 2));
    await queueRybbitErasure(db, 'gone', 1);
    const logger = createLogger('rybbit-reporter-test');

    answer = 503;
    await Effect.runPromise(syncRybbitAccounts(db, reporter(), logger));
    expect(await db.selectFrom('rybbit_erasures').select('user_id').execute()).toEqual([
      { user_id: 'gone' },
    ]);

    answer = 200;
    received = [];
    await Effect.runPromise(syncRybbitAccounts(db, reporter(), logger));
    expect(received.map(({ method, path, body }) => ({ method, path, body }))).toEqual([
      { method: 'DELETE', path: `/api/sites/1/users/${hashed('gone')}`, body: null },
      {
        method: 'PUT',
        path: `/api/sites/1/users/${hashed('kept')}/traits`,
        body: { traits: { plan: 'none', paying: false, registered: '2026-11' } },
      },
    ]);
    expect(await db.selectFrom('rybbit_erasures').select('user_id').execute()).toEqual([]);
  });

  test('a deployment without Rybbit owes it nothing and writes nothing', async () => {
    await insertUser('kept', 1);
    await queueRybbitErasure(db, 'gone', 1);
    await Effect.runPromise(
      syncRybbitAccounts(db, SILENT_RYBBIT_REPORTER, createLogger('rybbit-reporter-test')),
    );
    expect(await db.selectFrom('rybbit_erasures').select('user_id').execute()).toEqual([]);
    expect(received).toEqual([]);
  });
});
