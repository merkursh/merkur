import { expect, test } from 'bun:test';
import { Deferred, Effect, Fiber } from 'effect';
import { createLogger } from '../logger';
import { retireSupersededSession } from './session-retirement';

const cancellation = {
  sessionId: 'session-1',
  daemonId: 'daemon-1',
  browserNodeId: 'browser-1',
};

// A resume the daemon refuses answers its request before the daemon has
// acknowledged the refused successor's cancellation. The retirement is not the
// request's to end: the acknowledgement it waits for is already on its way.
test('a superseded session is retired after the request that started it has ended', async () => {
  const outcome = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const scope = yield* Effect.scope;
        const sent = yield* Deferred.make<void>();
        const acknowledged = yield* Deferred.make<void>();
        const retired = yield* Deferred.make<string>();
        let interrupted = false;
        const request = retireSupersededSession(
          cancellation,
          'user-1',
          { removeSessionForUser: () => Effect.void },
          {
            cancelSession: (input) =>
              Deferred.succeed(sent, undefined).pipe(
                Effect.andThen(Deferred.await(acknowledged)),
                Effect.andThen(Deferred.succeed(retired, input.sessionId)),
                Effect.onInterrupt(() =>
                  Effect.sync(() => {
                    interrupted = true;
                  }),
                ),
                Effect.asVoid,
              ),
          },
          createLogger('session-retirement-test'),
          scope,
        );
        // The request runs on its own fiber, as a route's does, and ends
        // while the command waits for the daemon.
        yield* Fiber.join(yield* Effect.forkChild(request));
        yield* Deferred.await(sent);
        const interruptedWithRequest = interrupted;
        yield* Deferred.succeed(acknowledged, undefined);
        return { interruptedWithRequest, retired: yield* Deferred.await(retired) };
      }),
    ),
  );
  expect(outcome).toEqual({ interruptedWithRequest: false, retired: 'session-1' });
});
