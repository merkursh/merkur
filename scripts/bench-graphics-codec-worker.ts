// Decodes the corpus as the app's graphics worker does and compares every byte with the
// pixels the native decoder made of the same objects.
import loadGraphics, { TileDecoder } from '../packages/graphics-wasm/pkg/graphics_wasm.js';

interface Fixture {
  name: string;
  kind: string;
  width: number;
  height: number;
}

interface Measurement {
  kind: string;
  tiles: number;
  pixelBytes: number;
  objectBytes: number;
  decodeMs: number;
  maxTileMs: number;
}

/** Decodes of each tile; the first is not counted. */
const PASSES = 4;

async function bytes(path: string): Promise<Uint8Array> {
  return new Uint8Array(await (await fetch(path)).arrayBuffer());
}

function premultiply(rgba: Uint8Array): void {
  for (let at = 0; at < rgba.length; at += 4) {
    const alpha = rgba[at + 3] ?? 0;
    for (let channel = at; channel < at + 3; channel++)
      rgba[channel] = Math.round(((rgba[channel] ?? 0) * alpha) / 255);
  }
}

self.onmessage = async () => {
  try {
    const { memory } = await loadGraphics({ module_or_path: '/graphics_wasm_bg.wasm' });
    const decoder = new TileDecoder();
    const fixtures = (await (await fetch('/fixtures/index.json')).json()) as Fixture[];
    const results = new Map<string, Measurement>();
    for (const { name, kind, width, height } of fixtures) {
      const [object, expected] = await Promise.all([
        bytes(`/fixtures/${name}.tile`),
        bytes(`/fixtures/${name}.rgba`),
      ]);
      premultiply(expected);
      const result = results.get(kind) ?? {
        kind,
        tiles: 0,
        pixelBytes: 0,
        objectBytes: 0,
        decodeMs: 0,
        maxTileMs: 0,
      };
      results.set(kind, result);
      result.tiles += 1;
      result.pixelBytes += expected.length;
      result.objectBytes += object.length;
      for (let pass = 0; pass < PASSES; pass++) {
        const start = performance.now();
        new Uint8Array(memory.buffer, decoder.object_ptr(), object.length).set(object);
        const length = decoder.decode(object.length);
        const pixels = new Uint8Array(memory.buffer, decoder.pixels_ptr(), length).slice();
        decoder.wipe();
        const elapsed = performance.now() - start;
        if (pass > 0) {
          result.decodeMs += elapsed / (PASSES - 1);
          result.maxTileMs = Math.max(result.maxTileMs, elapsed);
        }
        if (
          pixels.length !== width * height * 4 ||
          pixels.some((value, at) => value !== expected[at])
        )
          throw new Error(`${name} decodes to other pixels than the native decoder's`);
      }
    }
    decoder.free();
    self.postMessage({ results: [...results.values()], userAgent: navigator.userAgent });
  } catch (error) {
    self.postMessage({ error: String(error) });
  }
};
