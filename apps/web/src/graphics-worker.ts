/// <reference lib="webworker" />

/**
 * Decodes image tiles for the terminal worker, so a tile's milliseconds never hold a keystroke
 * or a frame. The transport worker's session verified each object before it reached here.
 */
import loadGraphics, { TileDecoder } from '../../../packages/graphics-wasm/pkg/graphics_wasm.js';
import type { GraphicsWorkerAnswer, TileObject } from './graphics/tile-decoder-protocol';

declare const self: DedicatedWorkerGlobalScope;

async function start(): Promise<{ memory: WebAssembly.Memory; decoder: TileDecoder }> {
  try {
    const { memory } = await loadGraphics();
    return { memory, decoder: new TileDecoder() };
  } catch (error) {
    self.postMessage({ kind: 'failed', error: String(error) } satisfies GraphicsWorkerAnswer);
    throw error;
  }
}

const runtime = start();

self.onmessage = (event: MessageEvent<TileObject>): void => {
  const { id, bytes } = event.data;
  void runtime.then(({ memory, decoder }) => {
    let pixels: Uint8Array<ArrayBuffer> | null = null;
    if (bytes.length <= decoder.object_capacity()) {
      new Uint8Array(memory.buffer, decoder.object_ptr(), bytes.length).set(bytes);
      const length = decoder.decode(bytes.length);
      if (length > 0) pixels = new Uint8Array(memory.buffer, decoder.pixels_ptr(), length).slice();
      decoder.wipe();
    }
    bytes.fill(0);
    self.postMessage(
      { kind: 'decoded', id, pixels } satisfies GraphicsWorkerAnswer,
      pixels === null ? [] : [pixels.buffer],
    );
  });
};
