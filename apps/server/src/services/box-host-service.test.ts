import { beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { Deferred, Effect, Fiber, Result } from 'effect';
import { TestClock } from 'effect/testing';
import type { Kysely } from 'kysely';

import { createMigratedKyselyDatabase } from '../db/migrate';
import type { DatabaseSchema } from '../db/types';
import {
  BoxHostError,
  type BoxHostOptions,
  BoxHostUnconfiguredError,
  boxHostToken,
  createBoxHostService,
} from './box-host-service';

const TIMEOUT_MS = 1_000;
const KEY = new Uint8Array(64).fill(9);

let db: Kysely<DatabaseSchema>;
let options: BoxHostOptions;

beforeEach(async () => {
  db = await createMigratedKyselyDatabase<DatabaseSchema>(':memory:');
  await db
    .insertInto('box_hosts')
    .values([
      { id: 'host-a', origin: 'https://box-host.test', added_at: 1 },
      { id: 'host-b', origin: 'https://other.test', added_at: 2 },
    ])
    .execute();
  options = { db, tokenKey: KEY, timeoutMs: TIMEOUT_MS, serverOrigin: 'https://merkur.test' };
});

function pendingResponseBody() {
  const bodyStarted = Deferred.makeUnsafe<void>();
  const state: { signal: AbortSignal | null } = { signal: null };
  const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(
      async (_url: RequestInfo | URL, init?: RequestInit) => {
        state.signal = init?.signal ?? null;
        return new Response(
          new ReadableStream({
            start(controller) {
              state.signal?.addEventListener('abort', () => controller.error(new Error('aborted')));
              Deferred.doneUnsafe(bodyStarted, Effect.void);
            },
          }),
        );
      },
      { preconnect: fetch.preconnect },
    ),
  );
  return { state, bodyStarted, fetchSpy };
}

describe('BoxHostService cancellation', () => {
  test('interrupting a request aborts its pending response body', async () => {
    const { state, bodyStarted, fetchSpy } = pendingResponseBody();
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            createBoxHostService(options).start('host-a', 'box-1'),
          );
          yield* Deferred.await(bodyStarted);
          yield* Fiber.interrupt(fiber);
        }),
      );
      expect(state.signal).not.toBeNull();
      expect(state.signal?.aborted).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test('the deadline includes body consumption and aborts the fetch', async () => {
    const { state, bodyStarted, fetchSpy } = pendingResponseBody();
    try {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const pending = yield* createBoxHostService(options)
            .start('host-a', 'box-1')
            .pipe(Effect.result, Effect.forkChild);
          yield* Deferred.await(bodyStarted);
          yield* TestClock.adjust(TIMEOUT_MS);
          return yield* Fiber.join(pending);
        }).pipe(Effect.provide(TestClock.layer())),
      );
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure).toBeInstanceOf(BoxHostError);
        expect(result.failure.message).toBe('box host request timed out');
      }
      expect(state.signal?.aborted).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe('BoxHostService remove', () => {
  const answering = (status: number) =>
    spyOn(globalThis, 'fetch').mockImplementation(
      Object.assign(
        async () =>
          new Response(JSON.stringify({ error: 'box_not_found', detail: 'box-1' }), { status }),
        { preconnect: fetch.preconnect },
      ),
    );

  test("the host's exact 404 means the box is already removed", async () => {
    const fetchSpy = answering(404);
    try {
      await Effect.runPromise(createBoxHostService(options).remove('host-a', 'box-1'));
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test('any other refusal is an error, never absence', async () => {
    const fetchSpy = answering(502);
    try {
      const result = await Effect.runPromise(
        Effect.result(createBoxHostService(options).remove('host-a', 'box-1')),
      );
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure).toBeInstanceOf(BoxHostError);
        if (result.failure instanceof BoxHostError) expect(result.failure.status).toBe(502);
      }
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

test('without a token key, or for a host with no row, nothing is asked over HTTP', async () => {
  const fetchSpy = spyOn(globalThis, 'fetch');
  try {
    const off = createBoxHostService({ ...options, tokenKey: undefined });
    expect(await Effect.runPromise(off.openHostIds())).toEqual([]);
    for (const [service, hostId] of [
      [off, 'host-a'],
      [createBoxHostService(options), 'host-gone'],
    ] as const) {
      const result = await Effect.runPromise(Effect.result(service.start(hostId, 'box-1')));
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure).toBeInstanceOf(BoxHostUnconfiguredError);
      }
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    fetchSpy.mockRestore();
  }
});

test('open hosts are listed in the order they were added; a closed one is left out', async () => {
  const service = createBoxHostService(options);
  expect(await Effect.runPromise(service.openHostIds())).toEqual(['host-a', 'host-b']);
  await db.insertInto('box_hosts').values({ id: 'host-c', origin: 'https://c.test' }).execute();
  await db.updateTable('box_hosts').set({ closed_at: 5 }).where('id', '=', 'host-a').execute();
  expect(await Effect.runPromise(service.openHostIds())).toEqual(['host-b', 'host-c']);
});

test('the database refuses a host id or origin the server could not use', async () => {
  for (const [id, origin] of [
    ['Upper', 'https://u.test'],
    ['-dash', 'https://d.test'],
    ['x'.repeat(33), 'https://l.test'],
    ['ok-1', 'https://u.test/'],
    ['ok-2', 'https://user@u.test'],
    ['ok-3', 'ftp://u.test'],
    ['ok-4', 'https://U.test'],
    ['ok-5', 'https://box-host.test'],
  ] as const) {
    await expect(db.insertInto('box_hosts').values({ id, origin }).execute()).rejects.toThrow();
  }
  await db.insertInto('box_hosts').values({ id: 'v6', origin: 'http://[::1]:8080' }).execute();
});

test('a host with a box on it cannot be deleted', async () => {
  await db.insertInto('boxes').values({ id: 'box-1', host_id: 'host-a', created_at: 0 }).execute();
  await expect(db.deleteFrom('box_hosts').where('id', '=', 'host-a').execute()).rejects.toThrow();
  await expect(
    db.insertInto('boxes').values({ id: 'box-2', host_id: 'host-gone', created_at: 0 }).execute(),
  ).rejects.toThrow();
});

test('each call reaches the host it names, with its own derived token', async () => {
  const reached: string[] = [];
  const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(
      async (url: RequestInfo | URL, init?: RequestInit) => {
        reached.push(`${String(url)} ${new Headers(init?.headers).get('authorization')}`);
        return Response.json({});
      },
      { preconnect: fetch.preconnect },
    ),
  );
  try {
    const service = createBoxHostService(options);
    await Effect.runPromise(service.start('host-b', 'box-1'));
    await Effect.runPromise(service.start('host-a', 'box-2'));
    // A host added while the server runs is reached from its insert on.
    await db.insertInto('box_hosts').values({ id: 'host-c', origin: 'https://c.test' }).execute();
    await Effect.runPromise(service.start('host-c', 'box-3'));
    const tokenA = boxHostToken(KEY, 'host-a');
    const tokenB = boxHostToken(KEY, 'host-b');
    expect(tokenA).toMatch(/^[A-Za-z0-9_-]{86}$/);
    expect(tokenA).not.toBe(tokenB);
    expect(boxHostToken(new Uint8Array(64).fill(8), 'host-a')).not.toBe(tokenA);
    expect(reached).toEqual([
      `https://other.test/boxes/box-1/start Bearer ${tokenB}`,
      `https://box-host.test/boxes/box-2/start Bearer ${tokenA}`,
      `https://c.test/boxes/box-3/start Bearer ${boxHostToken(KEY, 'host-c')}`,
    ]);
  } finally {
    fetchSpy.mockRestore();
  }
});

test('a linked box relays the browser ciphertext and takes back only a sealed code', async () => {
  const sent: unknown[] = [];
  const answers = [{ sealedLinkCode: 'S'.repeat(40) }, { linkCode: 'claim.secret' }];
  const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(
      async (_url: RequestInfo | URL, init?: RequestInit) => {
        sent.push(JSON.parse(String(init?.body)));
        return Response.json(answers.shift());
      },
      { preconnect: fetch.preconnect },
    ),
  );
  try {
    const service = createBoxHostService(options);
    const created = await Effect.runPromise(
      service.createLinked('host-a', 'box-1', 'standard', 'token', 'C'.repeat(2_091), null),
    );
    expect(created).toEqual({ boxId: 'box-1', sealedLinkCode: 'S'.repeat(40) });
    expect(sent).toEqual([
      {
        name: 'box-1',
        size: 'standard',
        snapshotId: null,
        serverOrigin: 'https://merkur.test',
        linkToken: 'token',
        linkKeyCiphertext: 'C'.repeat(2_091),
      },
    ]);
    // A host that answers with a readable code is out of contract.
    const plain = await Effect.runPromise(
      service
        .createLinked('host-a', 'box-2', 'standard', 'token', 'C'.repeat(2_091), null)
        .pipe(Effect.result),
    );
    expect(Result.isFailure(plain)).toBe(true);
  } finally {
    fetchSpy.mockRestore();
  }
});
