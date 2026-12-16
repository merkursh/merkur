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
import {
  TEST_BOX_HOST_CERTIFICATE as CERTIFICATE,
  OTHER_TEST_BOX_HOST_CERTIFICATE,
  TEST_LINK,
} from './box-host-test-fixture';

const TIMEOUT_MS = 1_000;
const KEY = new Uint8Array(64).fill(9);

let db: Kysely<DatabaseSchema>;
let options: BoxHostOptions;

beforeEach(async () => {
  db = await createMigratedKyselyDatabase<DatabaseSchema>(':memory:');
  await db
    .insertInto('box_hosts')
    .values([
      {
        id: 'host-a',
        origin: 'https://box-host.test',
        certificate: CERTIFICATE,
        ...TEST_LINK,
        added_at: 1,
      },
      {
        id: 'host-b',
        origin: 'https://other.test',
        certificate: CERTIFICATE,
        ...TEST_LINK,
        added_at: 2,
      },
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
  await db
    .insertInto('box_hosts')
    .values({ id: 'host-c', origin: 'https://c.test', certificate: CERTIFICATE, ...TEST_LINK })
    .execute();
  await db.updateTable('box_hosts').set({ closed_at: 5 }).where('id', '=', 'host-a').execute();
  expect(await Effect.runPromise(service.openHostIds())).toEqual(['host-b', 'host-c']);
});

test('the database refuses a host the server could not use or must not trust', async () => {
  const key = '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n';
  for (const [id, origin, certificate] of [
    ['Upper', 'https://u.test', CERTIFICATE],
    ['-dash', 'https://d.test', CERTIFICATE],
    ['x'.repeat(33), 'https://l.test', CERTIFICATE],
    ['ok-1', 'https://u.test/', CERTIFICATE],
    ['ok-2', 'https://user@u.test', CERTIFICATE],
    ['ok-3', 'ftp://u.test', CERTIFICATE],
    ['ok-4', 'https://U.test', CERTIFICATE],
    ['ok-5', 'https://box-host.test', CERTIFICATE],
    // Plain HTTP would carry the token in the clear.
    ['ok-6', 'http://u.test', CERTIFICATE],
    // One certificate and nothing else: never a key, never a chain.
    ['ok-7', 'https://u.test', key],
    ['ok-8', 'https://u.test', `${CERTIFICATE}${key}`],
    ['ok-9', 'https://u.test', `${CERTIFICATE}${OTHER_TEST_BOX_HOST_CERTIFICATE}`],
    ['ok-10', 'https://u.test', ''],
  ] as const) {
    await expect(
      db
        .insertInto('box_hosts')
        .values({ id, origin, certificate, ...TEST_LINK })
        .execute(),
    ).rejects.toThrow();
  }
  await db
    .insertInto('box_hosts')
    .values({
      id: 'v6',
      origin: 'https://[2001:db8::1]:8443',
      certificate: CERTIFICATE,
      ...TEST_LINK,
    })
    .execute();
});

test('a host with a box on it cannot be deleted', async () => {
  await db
    .insertInto('boxes')
    .values({ id: 'box-1', host_id: 'host-a', size: 'small', created_at: 0 })
    .execute();
  await expect(db.deleteFrom('box_hosts').where('id', '=', 'host-a').execute()).rejects.toThrow();
  await expect(
    db
      .insertInto('boxes')
      .values({ id: 'box-2', host_id: 'host-gone', size: 'small', created_at: 0 })
      .execute(),
  ).rejects.toThrow();
});

test('each call reaches the host it names, trusting only its certificate, with its own token', async () => {
  const reached: string[] = [];
  const pinned: unknown[] = [];
  const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(
      async (url: RequestInfo | URL, init?: BunFetchRequestInit) => {
        reached.push(`${String(url)} ${new Headers(init?.headers).get('authorization')}`);
        pinned.push(init?.tls);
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
    const hostC = {
      id: 'host-c',
      origin: 'https://c.test',
      certificate: OTHER_TEST_BOX_HOST_CERTIFICATE,
    };
    await db
      .insertInto('box_hosts')
      .values({ ...hostC, ...TEST_LINK })
      .execute();
    await Effect.runPromise(service.start('host-c', 'box-3'));
    const hostA = { id: 'host-a', origin: 'https://box-host.test', certificate: CERTIFICATE };
    const tokenA = boxHostToken(KEY, hostA);
    const tokenB = boxHostToken(KEY, { ...hostA, id: 'host-b', origin: 'https://other.test' });
    expect(reached).toEqual([
      `https://other.test/boxes/box-1/start Bearer ${tokenB}`,
      `https://box-host.test/boxes/box-2/start Bearer ${tokenA}`,
      `https://c.test/boxes/box-3/start Bearer ${boxHostToken(KEY, hostC)}`,
    ]);
    expect(pinned).toEqual([
      { ca: CERTIFICATE },
      { ca: CERTIFICATE },
      { ca: OTHER_TEST_BOX_HOST_CERTIFICATE },
    ]);
  } finally {
    fetchSpy.mockRestore();
  }
});

test('a token commits to the key and to every field of the host', () => {
  const host = { id: 'host-a', origin: 'https://box-host.test', certificate: CERTIFICATE };
  const token = boxHostToken(KEY, host);
  expect(token).toMatch(/^[A-Za-z0-9_-]{86}$/);
  // Whitespace around the PEM does not change the certificate, so not the token.
  expect(boxHostToken(KEY, { ...host, certificate: `\n${CERTIFICATE}\n\n` })).toBe(token);
  for (const changed of [
    { ...host, id: 'host-b' },
    // A row redirected elsewhere derives a token the real host refuses.
    { ...host, origin: 'https://attacker.test' },
    { ...host, certificate: OTHER_TEST_BOX_HOST_CERTIFICATE },
  ]) {
    expect(boxHostToken(KEY, changed)).not.toBe(token);
  }
  expect(boxHostToken(new Uint8Array(64).fill(8), host)).not.toBe(token);
});

test('a certificate that does not parse fails the call before any HTTP', async () => {
  const fetchSpy = spyOn(globalThis, 'fetch');
  try {
    await db
      .updateTable('box_hosts')
      .set({ certificate: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n' })
      .where('id', '=', 'host-a')
      .execute();
    const result = await Effect.runPromise(
      Effect.result(createBoxHostService(options).start('host-a', 'box-1')),
    );
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure).toBeInstanceOf(BoxHostError);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    fetchSpy.mockRestore();
  }
});

test('a linked box relays the browser ciphertext and takes back only a sealed code', async () => {
  const sent: unknown[] = [];
  const answers = [{ sealedLinkCode: 'S'.repeat(80) }, { linkCode: 'claim.secret' }];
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
    expect(created).toEqual({ boxId: 'box-1', hostId: 'host-a', sealedLinkCode: 'S'.repeat(80) });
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

test("a host's capacity is its three reserves, and an answer of any other shape is refused", async () => {
  const capacity = {
    vcpus: { total: 30, reserved: 12 },
    memoryBytes: { total: 64, reserved: 24 },
    diskBytes: { total: 900, reserved: 200 },
  };
  const answers: unknown[] = [
    { ...capacity, extra: true },
    { vcpus: { total: 30, reserved: 12 }, memoryBytes: { total: 1, reserved: 0 } },
  ];
  const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(async () => Response.json(answers.shift()), { preconnect: fetch.preconnect }),
  );
  try {
    const service = createBoxHostService(options);
    expect(await Effect.runPromise(service.capacity('host-a'))).toEqual(capacity);
    const malformed = await Effect.runPromise(Effect.result(service.capacity('host-a')));
    expect(Result.isFailure(malformed)).toBe(true);
  } finally {
    fetchSpy.mockRestore();
  }
});

/** A JSON answer as a box host would send it. */
type HostAnswerValue = string | number | boolean | null | readonly HostAnswerValue[] | HostAnswer;
interface HostAnswer {
  readonly [key: string]: HostAnswerValue;
}

describe('BoxHostService connector jobs', () => {
  const JOB = 'e'.repeat(32);
  const NONCE = Buffer.alloc(32, 3).toString('base64url');
  const answering = (status: number, body: HostAnswer, seen: Request[] = []) =>
    spyOn(globalThis, 'fetch').mockImplementation(
      Object.assign(
        async (url: RequestInfo | URL, init?: RequestInit) => {
          seen.push(new Request(url, init));
          return new Response(JSON.stringify(body), { status });
        },
        { preconnect: fetch.preconnect },
      ),
    );
  const start = () =>
    Effect.runPromise(
      Effect.result(
        createBoxHostService(options).startConnectorJob('host-a', {
          jobId: JOB,
          provider: 'codex',
          kind: 'sign-in',
          ciphertext: 'C'.repeat(2_091),
        }),
      ),
    );

  test("a started job answers the host's nonce, unchanged, and sends the app origin", async () => {
    const seen: Request[] = [];
    const fetchSpy = answering(201, { jobId: JOB, hostNonce: NONCE }, seen);
    try {
      const result = await start();
      expect(Result.isSuccess(result) && result.success).toBe(NONCE);
      expect(seen[0]?.url).toBe('https://box-host.test/connector-jobs');
      expect(await seen[0]?.json()).toEqual({
        jobId: JOB,
        provider: 'codex',
        kind: 'sign-in',
        origin: 'https://merkur.test',
        ciphertext: 'C'.repeat(2_091),
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test('an answer without a well-formed nonce for this job is an error', async () => {
    const answers: HostAnswer[] = [
      { jobId: JOB },
      { jobId: JOB, hostNonce: 'AAAA' },
      { jobId: 'f'.repeat(32), hostNonce: NONCE },
    ];
    for (const body of answers) {
      const fetchSpy = answering(201, body);
      try {
        const result = await start();
        expect(Result.isFailure(result) && result.failure).toBeInstanceOf(BoxHostError);
      } finally {
        fetchSpy.mockRestore();
      }
    }
  });

  test("a poll is held to the browser's schema and to indexes after the one asked", async () => {
    const seen: Request[] = [];
    const poll = () =>
      Effect.runPromise(
        Effect.result(createBoxHostService(options).pollConnectorMessages('host-a', JOB, 0, 25)),
      );
    const good = { messages: [{ index: 1, sealed: 'S'.repeat(80) }], done: true };
    let fetchSpy = answering(200, good, seen);
    try {
      const result = await poll();
      expect(Result.isSuccess(result) && result.success).toEqual(good);
      expect(seen[0]?.url).toBe(
        `https://box-host.test/connector-jobs/${JOB}/messages?after=0&wait=25`,
      );
    } finally {
      fetchSpy.mockRestore();
    }
    const answers: HostAnswer[] = [
      { messages: [{ index: 0, sealed: 'S'.repeat(80) }], done: false },
      { messages: [{ index: 1, sealed: 'not base64url!' }], done: false },
      { messages: [] },
    ];
    for (const body of answers) {
      fetchSpy = answering(200, body);
      try {
        const result = await poll();
        expect(Result.isFailure(result) && result.failure).toBeInstanceOf(BoxHostError);
      } finally {
        fetchSpy.mockRestore();
      }
    }
  });
});
