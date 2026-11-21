import { Effect } from 'effect';
import { onCleanup } from 'solid-js';

/**
 * Runs an Effect as the answer of the Solid computation that calls it:
 * `createMemo(() => runForComputation(readThing(id())))`.
 *
 * The fiber belongs to that computation. When it runs again for a new
 * question, or its owner goes, the fiber is interrupted, so an answer nobody
 * will read is never computed to the end; the run on screen stays live until
 * its replacement lands. Call it before the computation's first `await`, where
 * Solid still knows which computation is running.
 */
export function runForComputation<A, E>(effect: Effect.Effect<A, E>): Promise<A> {
  const interrupt = new AbortController();
  onCleanup(() => interrupt.abort());
  return Effect.runPromise(effect, { signal: interrupt.signal });
}
