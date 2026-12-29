import { onCleanup, onSettled, untrack } from 'solid-js';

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

/** What is left of the delay of a skeleton mounted at `since`; 0 once its bones show. */
export function skeletonDelayLeft(since: number): number {
  return Math.max(0, SKELETON_DELAY_MS - (performance.now() - since));
}

/** Whether the bones of a skeleton mounted at `since` (`performance.now()`) have begun to show. */
export function skeletonShown(since: number): boolean {
  return performance.now() - since > SKELETON_DELAY_MS;
}

/** The part of the signed-in account that says whose answer this is. */
interface AnswerOwner {
  readonly session: { readonly userId: string };
}

/** The last answer one kind of read gave, for the account that asked. */
export interface AnswerMemory<T> {
  recall(account: AnswerOwner | null): T | undefined;
  /** Keeps `next` and answers it, with every part the last answer already had kept as it was. */
  keep(account: AnswerOwner, next: T): T;
  /** Drops the answer: a write is about to make it untrue, whoever is left to read the next one. */
  forget(): void;
}

const forgetters = new Set<() => void>();

/**
 * Remembers one kind of answer in memory between the screens that read it, so
 * a tab opened again shows what it last knew in its first frame and asks
 * again behind it. Never for plaintext a screen decrypts, and never for the
 * plan a purchase is computed from.
 */
export function rememberAnswer<T>(): AnswerMemory<T> {
  let kept: { readonly userId: string; readonly answer: T } | null = null;
  const recall = (account: AnswerOwner | null): T | undefined =>
    account !== null && kept?.userId === account.session.userId ? kept.answer : undefined;
  const forget = (): void => {
    kept = null;
  };
  forgetters.add(forget);
  return {
    recall,
    forget,
    keep(account, next) {
      const answer = keepingUnchanged(recall(account), next);
      kept = { userId: account.session.userId, answer };
      return answer;
    },
  };
}

/** Drops every remembered answer: the account signed out. */
export function forgetAnswers(): void {
  for (const forget of forgetters) forget();
}

/**
 * `next`, with each part equal to `before`'s replaced by `before`'s own. A list
 * draws a row again only when its record is another object, so an answer that
 * says the same thing keeps every row, and the focus inside it, where it is.
 * A list's records are matched by what they say, not by place, so the rows
 * around one that left or arrived stay too.
 */
export function keepingUnchanged<T>(before: T | undefined, next: T): T {
  if (Object.is(before, next)) return next;
  if (!(before instanceof Object) || !(next instanceof Object)) return next;
  if (Array.isArray(before) && Array.isArray(next)) {
    const records = keepingRecords(before, next);
    const same =
      before.length === records.length &&
      records.every((record, index) => Object.is(before[index], record));
    // SAFETY: a list equal to `next`, record for record.
    return same ? before : (records as typeof next);
  }
  // Object literals are the rest of what a JSON answer is made of; bytes and the like are not.
  if (Object.getPrototypeOf(before) !== Object.prototype) return next;
  if (Object.getPrototypeOf(next) !== Object.prototype) return next;
  const had = new Map(Object.entries(before));
  const parts = Object.entries(next).map(
    ([key, value]) => [key, keepingUnchanged(had.get(key), value)] as const,
  );
  const same =
    had.size === parts.length &&
    parts.every(([key, value]) => had.has(key) && Object.is(had.get(key), value));
  // SAFETY: `parts` has exactly `next`'s keys, and each holds an equal value.
  return same ? before : (Object.fromEntries(parts) as typeof next);
}

/** `next`, each record that `before` also has given as `before`'s own. */
function keepingRecords<R>(before: readonly R[], next: readonly R[]): R[] {
  // Each record is given out once: two rows must never share one object.
  const left = [...before];
  return next.map((record) => {
    const at = left.findIndex((had) => Object.is(keepingUnchanged(had, record), had));
    const [kept = record] = at === -1 ? [] : left.splice(at, 1);
    return kept;
  });
}

/**
 * One async read of the signed-in account's state, as a screen's
 * `createOptimistic` makes it: `signedOut` without an account; otherwise
 * `read`, aborted when the next read supersedes it or the screen goes, and
 * held for the skeleton on the first read. With a `memory`, the answer is kept
 * for the next screen that asks, and a read that starts from one has no
 * skeleton to hold for.
 */
export function readForAccount<T, A extends AnswerOwner>(
  previous: T | undefined,
  account: A | null,
  signedOut: T,
  read: (account: A, signal: AbortSignal) => Promise<T>,
  memory?: AnswerMemory<T>,
): T | Promise<T> {
  if (account === null) return signedOut;
  const request = new AbortController();
  onCleanup(() => request.abort());
  const skeleton = previous === undefined && memory?.recall(account) === undefined;
  const answer = read(account, request.signal).then((next) =>
    memory === undefined ? keepingUnchanged(previous, next) : memory.keep(account, next),
  );
  return skeleton ? heldForSkeleton(answer) : answer;
}

/** The options of a read that shows what `memory` last knew until its own answer lands. */
export function startingFrom<T>(
  memory: AnswerMemory<T>,
  account: () => AnswerOwner | null,
): { readonly loadingValue: T } | undefined {
  const known = memory.recall(untrack(account));
  return known === undefined ? undefined : { loadingValue: known };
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
