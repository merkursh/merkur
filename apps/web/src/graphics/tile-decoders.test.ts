import { expect, test } from 'bun:test';
import type { GraphicsWorkerAnswer, TileObject } from './tile-decoder-protocol';
import { decoderCount, TileDecoders } from './tile-decoders';

interface Tile {
  readonly key: string;
  readonly bytes: Uint8Array<ArrayBuffer>;
}

class FakeWorker {
  onmessage: ((event: MessageEvent<GraphicsWorkerAnswer>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  readonly objects: TileObject[] = [];
  terminated = false;
  postMessage(object: TileObject, transfer: Transferable[]): void {
    // What a transfer does to the sender's copy.
    this.objects.push({ id: object.id, bytes: structuredClone(object.bytes, { transfer }) });
  }
  terminate(): void {
    this.terminated = true;
  }
  /** Answer the oldest object with its own bytes, or with null as an object that codes nothing. */
  answer(sound = true): void {
    const object = this.objects.shift();
    if (object === undefined) throw new Error('worker holds no object');
    this.say({ kind: 'decoded', id: object.id, pixels: sound ? object.bytes : null });
  }
  say(data: GraphicsWorkerAnswer): void {
    this.onmessage?.(new MessageEvent('message', { data }));
  }
}

function harness(workers = 2) {
  const started: FakeWorker[] = [];
  const settled: [string, number | null][] = [];
  const failures: string[] = [];
  const unwanted = new Set<string>();
  const state = { space: 32 };
  const decoders = new TileDecoders<Tile>({
    workers,
    startWorker() {
      const worker = new FakeWorker();
      started.push(worker);
      return worker;
    },
    wanted: (tile) => !unwanted.has(tile.key),
    space: () => state.space,
    settled: (tile, pixels) => settled.push([tile.key, pixels?.[0] ?? null]),
    failed: (error) => failures.push(error.message),
  });
  const tile = (key: string, value = 1): Tile => ({ key, bytes: new Uint8Array([value, value]) });
  return { decoders, started, settled, failures, unwanted, state, tile };
}

test('the first tile starts a worker, and each worker decodes before any holds two', () => {
  const h = harness();
  expect(h.started).toHaveLength(0);
  for (const key of ['a', 'b', 'c', 'd', 'e']) h.decoders.push(h.tile(key, key.charCodeAt(0)));
  expect(h.started.map((worker) => worker.objects.length)).toEqual([2, 2]);
  // An idle worker is reused; no third is started.
  h.started[1]?.answer();
  expect(h.settled).toEqual([['b', 98]]);
  expect(h.started.map((worker) => worker.objects.length)).toEqual([2, 2]);
  while (h.started.some((worker) => worker.objects.length > 0))
    for (const worker of h.started) if (worker.objects.length > 0) worker.answer();
  expect(h.settled.map(([key]) => key).sort()).toEqual(['a', 'b', 'c', 'd', 'e']);
  expect(h.started).toHaveLength(2);
});

test('no more tiles decode than the compositor has room for, and freed room resumes them', () => {
  const h = harness();
  h.state.space = 1;
  for (const key of ['a', 'b', 'c']) h.decoders.push(h.tile(key));
  const held = () => h.started.reduce((sum, worker) => sum + worker.objects.length, 0);
  expect(held()).toBe(1);
  h.state.space = 0;
  h.started[0]?.answer();
  expect(held()).toBe(0);
  h.decoders.pump();
  expect(held()).toBe(0);
  h.state.space = 2;
  h.decoders.pump();
  expect(held()).toBe(2);
});

test('a tile its scene no longer asks for is wiped and dropped without a decode', () => {
  const h = harness(1);
  const tiles = ['a', 'b', 'c', 'd'].map((key) => h.tile(key));
  for (const tile of tiles) h.decoders.push(tile);
  h.unwanted.add('c');
  h.started[0]?.answer();
  expect(h.settled).toEqual([
    ['a', 1],
    ['c', null],
  ]);
  expect(tiles[2]?.bytes).toEqual(new Uint8Array(2));
  expect(h.started[0]?.objects).toHaveLength(2);
});

test('clearing settles what waits; what a worker holds settles when it returns', () => {
  const h = harness(1);
  for (const key of ['a', 'b', 'c']) h.decoders.push(h.tile(key));
  h.decoders.clear();
  expect(h.settled).toEqual([['c', null]]);
  h.started[0]?.answer();
  h.started[0]?.answer(false);
  expect(h.settled).toEqual([
    ['c', null],
    ['a', 1],
    ['b', null],
  ]);
});

test('destroying ends the workers and settles every tile once; a later tile starts afresh', () => {
  const h = harness(1);
  for (const key of ['a', 'b', 'c']) h.decoders.push(h.tile(key));
  h.decoders.destroy();
  expect(h.settled.map(([key]) => key).sort()).toEqual(['a', 'b', 'c']);
  expect(h.started[0]?.terminated).toBe(true);
  h.decoders.push(h.tile('d'));
  expect(h.started).toHaveLength(2);
});

test('a worker that cannot start or crashes is reported', () => {
  const h = harness();
  h.decoders.push(h.tile('a'));
  h.started[0]?.say({ kind: 'failed', error: 'no module' });
  h.started[0]?.onerror?.(new ErrorEvent('error', { message: 'trap' }));
  expect(h.failures).toEqual([
    'graphics worker failed to start: no module',
    'graphics worker failed: trap',
  ]);
});

test('half the machine decodes, between one worker and four', () => {
  expect([1, 2, 3, 4, 8, 32].map(decoderCount)).toEqual([1, 1, 1, 2, 4, 4]);
});
