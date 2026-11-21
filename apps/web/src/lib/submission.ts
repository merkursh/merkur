import { type Accessor, action, createOptimistic, createSignal } from 'solid-js';

/** How one attempt ended: done with its result, refused with what to say, or abandoned. */
export type Answer<F, V = undefined> =
  | { readonly kind: 'done'; readonly value: V }
  | { readonly kind: 'refused'; readonly failure: F }
  /** The form closed, or its screen left, before the answer: nothing to say. */
  | { readonly kind: 'abandoned' };

export const DONE = { kind: 'done', value: undefined } as const;
export const ABANDONED = { kind: 'abandoned' } as const;

export function done<V>(value: V) {
  return { kind: 'done' as const, value };
}

export function refused<F>(failure: F) {
  return { kind: 'refused' as const, failure };
}

export interface Submission<Args extends readonly unknown[], F, V> {
  /** True from the press until the attempt settles; reverts by itself, however it ends. */
  readonly pending: Accessor<boolean>;
  /** The last attempt's refusal; none from a press until that attempt settles. */
  readonly failure: Accessor<F | null>;
  /** Counts attempts, so a refusal that repeats the last one is announced again. */
  readonly attempt: Accessor<number>;
  /** A refusal found before anything was sent: shown, and counted as an attempt. */
  refuse(failure: F): void;
  /** Withdraws the refusal on screen: what it described has changed. */
  clear(): void;
  /** Sends one attempt and resolves how it ended. A repeated press is the caller's to refuse. */
  submit(...args: Args): Promise<Answer<F, V>>;
}

/**
 * A form's submission, as a Solid action.
 *
 * The busy flag is an optimistic write the action makes as it starts, so it
 * shows at the press, reads as busy to a second press, and reverts when the
 * attempt settles without a `finally` to put it back. The refusal is written
 * inside the action, so it lands with the settle; until then the slot shows
 * none, since the attempt that would replace it is running. A write the caller
 * makes after `submit` resolves (closing the form, moving focus) lands in the
 * same task as the settle, before the next frame.
 */
export function createSubmission<Args extends readonly unknown[], F, V = undefined>(
  send: (...args: Args) => Promise<Answer<F, V>>,
): Submission<Args, F, V> {
  const [pending, setPending] = createOptimistic(false);
  const [last, setLast] = createSignal<F | null>(null);
  const [attempt, setAttempt] = createSignal(0);

  const run = action(function* (...args: Args) {
    setPending(true);
    const answer: Answer<F, V> = yield send(...args);
    if (answer.kind === 'abandoned') return answer;
    setLast(() => (answer.kind === 'refused' ? answer.failure : null));
    setAttempt((count) => count + 1);
    return answer;
  });

  return {
    pending,
    failure: () => (pending() ? null : last()),
    attempt,
    refuse(failure) {
      setLast(() => failure);
      setAttempt((count) => count + 1);
    },
    clear: () => setLast(null),
    submit: (...args) => run(...args),
  };
}
