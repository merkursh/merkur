import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('./terminal-worker.ts', import.meta.url), 'utf8');

/** The production declaration that starts with `head`, up to its closing line. */
function declaration(head: string, close: string): string {
  const start = source.indexOf(head);
  const end = source.indexOf(close, start);
  if (start < 0 || end < start) throw new Error(`missing production declaration ${head}`);
  return source.slice(start, end + close.length);
}

const program = new Bun.Transpiler({ loader: 'ts' })
  .transformSync(
    [
      declaration('function currentGraphicsAsset(', '\n}'),
      declaration('const graphicsTiles = new TileDecoders', '\n});'),
      declaration('function acceptClientGraphicsAsset(', '\n}'),
      declaration('function consumeClientGraphicsAsset(', '\n}'),
    ].join('\n'),
  )
  // A script has no `import.meta`; the stand-in pool never starts a worker.
  .replaceAll('import.meta.url', '""')
  .concat('\nglobalThis.accept = acceptClientGraphicsAsset;');

interface Asset {
  readonly lineage: number;
  readonly frameFenceToken: number;
  readonly epoch: number;
  readonly asset: number;
  readonly key: string;
  readonly bytes: Uint8Array;
}
interface Host {
  wanted(asset: Asset): boolean;
  space(): number;
  settled(asset: Asset, pixels: Uint8Array | null): void;
}

function harness() {
  const messages: { key: string; taken: boolean }[] = [];
  const pushed: Asset[] = [];
  const offered: string[] = [];
  const counts = { manifests: 0, wakes: 0 };
  const hosts: Host[] = [];
  const context = {
    TileDecoders: class {
      constructor(given: Host) {
        hosts.push(given);
      }
      push(asset: Asset): void {
        pushed.push(asset);
      }
    },
    decoderCount: () => 1,
    navigator: { hardwareConcurrency: 2 },
    reportFatal() {},
    wasmTerminal: { viewer: { graphics_manifest: () => counts.manifests++ } },
    renderer: {
      wantsGraphicsTile: (key: string) => key === 'tile',
      graphicsTileSpace: () => 7,
      offerGraphicsTile: (key: string) => {
        offered.push(key);
        return key === 'tile';
      },
    },
    activeSessionEpoch: 1,
    activeFrameFenceToken: 1,
    graphicsEpoch: 1,
    ringWakePort: {
      postMessage: ({ key, taken }: { key: string; taken: boolean }) =>
        messages.push({ key, taken }),
    },
    viewerNowMs: () => 0,
    observeViewerPresentation() {},
    drainViewerOutputs() {},
    wakeGraphics: () => counts.wakes++,
    armViewerDeadline() {},
    accept: (_asset: Asset): void => {},
  };
  runInNewContext(program, context);
  const host = hosts[0];
  if (host === undefined) throw new Error('no decoder pool was made');
  const asset = (over: Partial<Asset> = {}): Asset => ({
    lineage: 1,
    frameFenceToken: 1,
    epoch: 1,
    asset: 0,
    key: 'tile',
    bytes: new Uint8Array([1, 2, 3]),
    ...over,
  });
  return { context, host, messages, pushed, offered, counts, asset };
}

test('a tile goes to the decoders at once and settles as the renderer takes it', () => {
  const h = harness();
  const tile = h.asset();
  h.context.accept(tile);
  expect(h.pushed).toEqual([tile]);
  expect(h.messages).toEqual([]);
  expect(h.host.space()).toBe(7);
  h.host.settled(tile, new Uint8Array(4));
  expect(h.messages).toEqual([{ key: 'tile', taken: true }]);
  expect(h.counts.wakes).toBe(1);
  h.host.settled(h.asset({ key: 'other' }), new Uint8Array(4));
  h.host.settled(tile, null);
  expect(h.messages.slice(1).map(({ taken }) => taken)).toEqual([false, false]);
  expect(h.offered).toEqual(['tile', 'other']);
  expect(h.counts.wakes).toBe(1);
});

test('a tile of another lineage, fence or renderer is neither wanted nor offered', () => {
  const h = harness();
  expect(h.host.wanted(h.asset())).toBe(true);
  expect(h.host.wanted(h.asset({ key: 'other' }))).toBe(false);
  for (const stale of [{ lineage: 2 }, { frameFenceToken: 2 }, { epoch: 2 }]) {
    expect(h.host.wanted(h.asset(stale))).toBe(false);
    h.host.settled(h.asset(stale), new Uint8Array(4));
  }
  Object.assign(h.context, { renderer: null });
  expect(h.host.wanted(h.asset())).toBe(false);
  expect(h.host.space()).toBe(0);
  h.host.settled(h.asset(), new Uint8Array(4));
  expect(h.offered).toEqual([]);
  expect(h.messages.map(({ taken }) => taken)).toEqual([false, false, false, false]);
});

test('a manifest goes to the viewer, a stale one nowhere, and both are wiped and settled', () => {
  const h = harness();
  const current = h.asset({ asset: 1, key: 'moving' });
  const stale = h.asset({ asset: 1, key: 'old', lineage: 0 });
  h.context.accept(current);
  h.context.accept(stale);
  expect(h.counts.manifests).toBe(1);
  expect(h.messages).toEqual([
    { key: 'moving', taken: true },
    { key: 'old', taken: false },
  ]);
  for (const { bytes } of [current, stale]) expect(bytes).toEqual(new Uint8Array(3));
  expect(h.pushed).toEqual([]);
});
