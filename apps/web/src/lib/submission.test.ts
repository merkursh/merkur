import { describe, expect, test } from 'bun:test';
import { createRoot, flush } from 'solid-js';

import { ABANDONED, type Answer, createSubmission, DONE, done, refused } from './submission';

/** A send the test answers by hand. */
function controllable<F, V>() {
  const sent: Array<(answer: Answer<F, V>) => void> = [];
  return {
    sent,
    send: (_label: string) => new Promise<Answer<F, V>>((resolve) => sent.push(resolve)),
  };
}

/** Built under a root and driven from outside its body, as a form's handlers drive it. */
function owned<F, V>(send: (label: string) => Promise<Answer<F, V>>) {
  let dispose = (): void => undefined;
  const submission = createRoot((disposeRoot) => {
    dispose = disposeRoot;
    return createSubmission(send);
  });
  return { submission, dispose };
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 3; turn += 1) await Promise.resolve();
  flush();
}

describe('createSubmission', () => {
  test('busy from the press until the attempt settles, done carrying its value', async () => {
    const remote = controllable<string, number>();
    const { submission, dispose } = owned(remote.send);
    const answered = submission.submit('a');
    flush();
    expect(submission.pending()).toBe(true);
    remote.sent[0]?.(done(7));
    expect(await answered).toEqual({ kind: 'done', value: 7 });
    await settle();
    expect(submission.pending()).toBe(false);
    expect(submission.failure()).toBeNull();
    expect(submission.attempt()).toBe(1);
    dispose();
  });

  test('a refusal shows once the attempt settles, and none while the next one runs', async () => {
    const remote = controllable<string, undefined>();
    const { submission, dispose } = owned(remote.send);
    void submission.submit('a');
    remote.sent[0]?.(refused('no'));
    await settle();
    expect(submission.pending()).toBe(false);
    expect(submission.failure()).toBe('no');
    expect(submission.attempt()).toBe(1);

    const retried = submission.submit('b');
    flush();
    expect(submission.failure()).toBeNull();
    remote.sent[1]?.(DONE);
    await retried;
    await settle();
    expect(submission.failure()).toBeNull();
    expect(submission.attempt()).toBe(2);
    dispose();
  });

  test('an abandoned attempt releases the busy state and says nothing', async () => {
    const remote = controllable<string, undefined>();
    const { submission, dispose } = owned(remote.send);
    submission.refuse('earlier');
    flush();
    const answered = submission.submit('a');
    remote.sent[0]?.(ABANDONED);
    expect((await answered).kind).toBe('abandoned');
    await settle();
    expect(submission.pending()).toBe(false);
    expect(submission.failure()).toBe('earlier');
    expect(submission.attempt()).toBe(1);
    dispose();
  });

  test('a refusal found before sending counts as an attempt, and clearing withdraws it', () => {
    const { submission, dispose } = owned(controllable<string, undefined>().send);
    submission.refuse('empty');
    submission.refuse('empty');
    flush();
    expect(submission.failure()).toBe('empty');
    expect(submission.attempt()).toBe(2);
    submission.clear();
    flush();
    expect(submission.failure()).toBeNull();
    dispose();
  });
});
