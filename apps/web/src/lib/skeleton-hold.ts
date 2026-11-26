import { onCleanup, onSettled } from 'solid-js';

/**
 * `.skeleton-late` in `uno.config.ts`: a skeleton's bones become visible this
 * long after it mounts, so work that answers sooner never shows them.
 */
const SKELETON_DELAY_MS = 400;

/**
 * Once its bones are visible, a skeleton stays at least this long, so an answer
 * that lands a moment after they appear does not flash them.
 */
const SKELETON_HOLD_MS = 200;

/**
 * The first answer of an async read whose `<Loading>` fallback is a skeleton,
 * settled no earlier than the skeleton's minimum hold allows.
 *
 * The fallback mounts when the read starts, so the time since this call is the
 * time the skeleton has been mounted. An answer that lands before its bones show
 * or after their hold passes through at once; one that lands in between waits
 * out the rest of the hold, with a failure as much as a value: an error card
 * that replaces the bones is a flash too.
 */
export function heldForSkeleton<T>(answer: Promise<T>): Promise<T> {
  const startedAt = performance.now();
  const holdRemaining = (): Promise<void> => {
    const shownFor = performance.now() - startedAt - SKELETON_DELAY_MS;
    if (shownFor <= 0 || shownFor >= SKELETON_HOLD_MS) return Promise.resolve();
    return new Promise((resolve) => setTimeout(resolve, SKELETON_HOLD_MS - shownFor));
  };
  return answer.finally(holdRemaining);
}

/**
 * One async read of the signed-in account's state, as a screen's
 * `createOptimistic` makes it: `signedOut` without an account; otherwise
 * `read`, aborted when the next read supersedes it or the screen goes, and
 * held for the skeleton on the first read.
 */
export function readForAccount<T, A>(
  previous: T | undefined,
  account: A | null,
  signedOut: T,
  read: (account: A, signal: AbortSignal) => Promise<T>,
): T | Promise<T> {
  if (account === null) return signedOut;
  const request = new AbortController();
  onCleanup(() => request.abort());
  const answer = read(account, request.signal);
  return previous === undefined ? heldForSkeleton(answer) : answer;
}

/**
 * What a screen's account state lives by: a signal its writes run under,
 * aborted when the screen goes, and its read asked again whenever the state
 * changes elsewhere (`subscribe` returns the unsubscribe).
 */
export function screenLifetime(
  subscribe: (listener: () => void) => () => void,
  readAgain: () => void,
): AbortSignal {
  const lifetime = new AbortController();
  onSettled(() => () => lifetime.abort());
  onSettled(() => subscribe(readAgain));
  return lifetime.signal;
}
