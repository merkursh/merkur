import { beforeAll, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import * as graphics from './pkg/graphics_wasm.js';

// Written by `tile-codec-bench --vector`: 96x64 tiles, one for each way the codec spells a tile
// out, and the pixels the native decoder makes of them, which every build must match to the byte.
const WIDTH = 96;
const HEIGHT = 64;
const STYLES = ['few', 'mixed', 'smooth'] as const;
type Vector = { object: Uint8Array; expected: Uint8Array };
let memory: WebAssembly.Memory;

async function file(path: string): Promise<Uint8Array> {
  return new Uint8Array(await readFile(new URL(path, import.meta.url)));
}

async function vector(style: (typeof STYLES)[number]): Promise<Vector> {
  const object = await file(`./test-vectors/${style}.object`);
  const expected = await file(`./test-vectors/${style}.rgba`);
  for (let at = 0; at < expected.length; at += 4) {
    const alpha = expected[at + 3] ?? 0;
    for (let channel = at; channel < at + 3; channel++)
      expected[channel] = Math.round(((expected[channel] ?? 0) * alpha) / 255);
  }
  return { object, expected };
}

beforeAll(async () => {
  memory = graphics.initSync({ module: await file('./pkg/graphics_wasm_bg.wasm') }).memory;
});

function decode(owner: graphics.TileDecoder, bytes: Uint8Array): Uint8Array {
  new Uint8Array(memory.buffer, owner.object_ptr(), bytes.length).set(bytes);
  const length = owner.decode(bytes.length);
  return new Uint8Array(memory.buffer, owner.pixels_ptr(), length).slice();
}

test.each(STYLES)('a native %s tile decodes to the native pixels, premultiplied', async (style) => {
  const { object, expected } = await vector(style);
  const owner = new graphics.TileDecoder();
  try {
    expect(expected.length).toBe(WIDTH * HEIGHT * 4);
    expect(owner.object_capacity()).toBeGreaterThanOrEqual(258 * 258 * 4);
    const size = memory.buffer.byteLength;
    for (let pass = 0; pass < 3; pass++) {
      expect(decode(owner, object)).toEqual(expected);
      owner.wipe();
      expect(
        new Uint8Array(memory.buffer, owner.pixels_ptr(), expected.length).some((v) => v !== 0),
      ).toBe(false);
    }
    expect(memory.buffer.byteLength).toBe(size);
  } finally {
    owner.free();
  }
});

test.each(STYLES)(
  'a damaged %s tile never traps, and a truncated one codes no tile',
  async (style) => {
    const { object, expected } = await vector(style);
    const owner = new graphics.TileDecoder();
    try {
      for (let at = 0; at < object.length; at += Math.ceil(object.length / 400)) {
        const damaged = object.slice();
        damaged[at] = (damaged[at] ?? 0) ^ 0x55;
        decode(owner, damaged);
      }
      for (const length of [0, 2, 3, object.length - 1])
        expect(decode(owner, object.subarray(0, length))).toHaveLength(0);
      expect(owner.decode(owner.object_capacity() + 1)).toBe(0);
      expect(decode(owner, object)).toEqual(expected);
    } finally {
      owner.free();
    }
  },
);

// Pinned by merkur-graphics/tests/animation.rs. The independent wire construction
// below also catches field offsets, endianness and domain-separation drift.
const ANIMATION_ROOT = Uint8Array.from(
  Buffer.from('bf7be3ae142f2c0a0521012ec78f50c15cfd9affff98e809316d1d9d01ad5b03', 'hex'),
);
function animationManifest(): Uint8Array {
  const bytes = new Uint8Array(64 + 3 * 36);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 2);
  view.setUint32(4, 3);
  view.setUint32(8, 3);
  view.setUint32(12, 3);
  view.setBigUint64(16, 7n);
  view.setBigUint64(24, 100_000n);
  for (const [i, gap] of [0, 40, 25].entries()) {
    bytes.fill(i, 64 + i * 36, 96 + i * 36);
    view.setUint32(96 + i * 36, gap);
  }
  return bytes;
}

test('terminal WASM samples the verified native manifest without tick history', async () => {
  const term = await import('../term-wasm/pkg/term_wasm.js');
  term.initSync({
    module: new Uint8Array(
      await readFile(new URL('../term-wasm/pkg/term_wasm_bg.wasm', import.meta.url)),
    ),
  });
  const bytes = animationManifest();
  const timeline = term.GraphicsAnimation.parse(bytes, ANIMATION_ROOT, 2, 3);
  if (timeline === undefined) throw new Error('valid native manifest rejected');
  try {
    for (const [now, frame, next] of [
      [0, 1, 140_000],
      [139_999, 1, 140_000],
      [140_000, 2, 165_000],
      [165_000, 1, 205_000],
      [6_500_140_000, 2, 6_500_165_000],
    ]) {
      expect(timeline.sample(now ?? 0)).toBe(frame ?? 0);
      expect(timeline.next_us()).toBe(next ?? 0);
    }
    expect(timeline.sample(Number.NaN)).toBe(2);
    expect(term.GraphicsAnimation.parse(bytes, new Uint8Array(32), 2, 3)).toBeUndefined();
    expect(term.GraphicsAnimation.parse(bytes, ANIMATION_ROOT, 3, 2)).toBeUndefined();
  } finally {
    timeline.free();
  }
});
