import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('./browser-client-session.ts', import.meta.url), 'utf8');

const program = new Bun.Transpiler({ loader: 'ts' })
  .transformSync(
    ['settleJob', 'cancelJobs', 'deliverGraphics']
      .map((name) => {
        const start = source.indexOf(`  function ${name}(`);
        const end = source.indexOf('\n  }', start);
        if (start < 0 || end < start) throw new Error(`missing production function ${name}`);
        return source.slice(start, end + 4);
      })
      .join('\n'),
  )
  .concat('\nObject.assign(globalThis, { settleJob, cancelJobs, deliverGraphics });');

function harness() {
  const posted: string[] = [];
  const jobs: [string, number, boolean][] = [];
  let key = '';
  const context = {
    lineage: 3,
    frameToken: 5,
    deliveredJobs: new Map<string, number>(),
    session: { display_lineage: () => 3, action_metadata: () => key },
    actionBytes: () => new Uint8Array([9]),
    host: {
      peer: { postMessage: (message: { key: string }) => posted.push(message.key) },
      graphicsJob: (phase: string, job: number, _bytes: number, failed: boolean) =>
        jobs.push([phase, job, failed]),
    },
    settleJob: (_key: string, _outcome: string): void => {},
    cancelJobs: (): void => {},
    deliverGraphics: (_kind: number, _words: Uint32Array): void => {},
  };
  runInNewContext(program, context);
  return {
    context,
    posted,
    jobs,
    deliver(name: string, job: number, epoch = 3): void {
      key = name;
      context.deliverGraphics(15, Uint32Array.of(epoch, 0, job, 0));
    },
  };
}

test('every asset is handed over at once: none waits for the one before it', () => {
  const h = harness();
  for (const name of ['a', 'b', 'c']) h.deliver(name, 0);
  h.deliver('stale', 0, 2);
  expect(h.posted).toEqual(['a', 'b', 'c']);
  // Nothing is recorded, so nothing is kept or told.
  h.context.settleJob('a', 'taken');
  expect(h.context.deliveredJobs.size).toBe(0);
  expect(h.jobs).toEqual([]);
});

test('each recorded job ends once, whichever way its asset leaves', () => {
  const h = harness();
  for (const [index, name] of ['a', 'b', 'c', 'd'].entries()) h.deliver(name, index + 1);
  h.context.settleJob('b', 'taken');
  h.context.settleJob('b', 'taken');
  h.context.settleJob('a', 'dropped');
  // Asked for again while the first copy is still held.
  h.deliver('c', 9);
  h.context.cancelJobs();
  expect(h.jobs).toEqual([
    ['consumed', 2, false],
    ['retired', 2, false],
    ['retired', 1, false],
    ['retired', 3, false],
    ['cancelled', 4, false],
    ['retired', 4, true],
    ['cancelled', 9, false],
    ['retired', 9, true],
  ]);
  expect(h.context.deliveredJobs.size).toBe(0);
});
