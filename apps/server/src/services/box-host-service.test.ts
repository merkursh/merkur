import { describe, expect, spyOn, test } from 'bun:test';
import { Deferred, Effect, Fiber, Redacted, Result } from 'effect';
import { TestClock } from 'effect/testing';
import { BoxHostError, BoxHostUnconfiguredError, createBoxHostService } from './box-host-service';

const HOST = {
  id: 'host-a',
  url: 'https://box-host.test',
  token: Redacted.make('host-token'),
  timeoutMs: 1_000,
};
const options = {
  boxHosts: [HOST, { ...HOST, id: 'host-b', url: 'https://other.test', token: Redacted.make('b') }],
  serverOrigin: 'https://merkur.test',
};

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
          yield* TestClock.adjust(HOST.timeoutMs);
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

test('a host that is not configured is refused before issuing HTTP', async () => {
  const fetchSpy = spyOn(globalThis, 'fetch');
  try {
    for (const service of [
      createBoxHostService({ boxHosts: [], serverOrigin: options.serverOrigin }),
      createBoxHostService(options),
    ]) {
      const result = await Effect.runPromise(Effect.result(service.start('host-gone', 'box-1')));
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

test('each call reaches the host it names, with its own token', async () => {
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
    expect(service.hostIds).toEqual(['host-a', 'host-b']);
    await Effect.runPromise(service.start('host-b', 'box-1'));
    await Effect.runPromise(service.start('host-a', 'box-2'));
    expect(reached).toEqual([
      'https://other.test/boxes/box-1/start Bearer b',
      'https://box-host.test/boxes/box-2/start Bearer host-token',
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
