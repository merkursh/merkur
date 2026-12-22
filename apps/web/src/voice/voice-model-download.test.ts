import { describe, expect, test } from 'bun:test';
import type { VoiceModel } from '@merkur/whisper-wasm/model';
import { downloadModel, InstallError, type ModelFile } from './voice-model-download';

const CONTENT = crypto.getRandomValues(new Uint8Array(1_000));
const MODEL: VoiceModel = {
  file: 'whisper-test.bin',
  sha256: new Bun.CryptoHasher('sha256').update(CONTENT).digest('hex'),
  bytes: CONTENT.length,
  upstream: 'https://example.invalid/model.bin',
};

function bytesOf(source: AllowSharedBufferSource): Uint8Array {
  return ArrayBuffer.isView(source)
    ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
    : new Uint8Array(source);
}

function memoryFile(initial = new Uint8Array(0)): ModelFile & { bytes(): Uint8Array } {
  let bytes = initial.slice();
  return {
    bytes: () => bytes,
    getSize: () => bytes.length,
    flush: () => undefined,
    truncate(size) {
      bytes = bytes.slice(0, size);
    },
    read(into, options) {
      const at = options?.at ?? 0;
      const target = bytesOf(into);
      const part = bytes.subarray(at, at + target.length);
      target.set(part);
      return part.length;
    },
    write(from, options) {
      const at = options?.at ?? 0;
      const source = bytesOf(from);
      const grown = new Uint8Array(Math.max(bytes.length, at + source.length));
      grown.set(bytes);
      grown.set(source, at);
      bytes = grown;
      return source.length;
    },
  };
}

/** A server whose nth answer breaks off after `cuts[n]` bytes. */
function server(cuts: readonly number[], content = CONTENT) {
  const asked: number[] = [];
  const request = async (from: number): Promise<Response> => {
    const cut = cuts[asked.length];
    asked.push(from);
    const rest = content.subarray(from);
    let sent = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sent && cut !== 0) {
          sent = true;
          controller.enqueue(rest.slice(0, cut));
          return;
        }
        if (cut === undefined) controller.close();
        else controller.error(new TypeError('connection lost'));
      },
    });
    return new Response(body, { status: from === 0 ? 200 : 206 });
  };
  return { asked, request };
}

async function reasonOf(attempt: Promise<void>): Promise<string> {
  try {
    await attempt;
  } catch (error) {
    if (error instanceof InstallError) return error.reason;
    throw error;
  }
  return 'installed';
}

describe('a voice model download', () => {
  test('continues where a broken response stopped', async () => {
    const file = memoryFile();
    const { asked, request } = server([300, 450]);
    const seen: number[] = [];
    await downloadModel(MODEL, file, request, (received) => seen.push(received));
    expect(asked).toEqual([0, 300, 750]);
    expect(seen).toEqual([0, 300, 750, 1_000]);
    expect(file.bytes()).toEqual(CONTENT);
  });

  test('keeps what arrived when the network gives nothing more, and the next attempt asks only for the rest', async () => {
    const file = memoryFile();
    expect(
      await reasonOf(downloadModel(MODEL, file, server([400, 0]).request, () => undefined)),
    ).toBe('network');
    expect(file.getSize()).toBe(400);
    const next = server([]);
    await downloadModel(MODEL, file, next.request, () => undefined);
    expect(next.asked).toEqual([400]);
    expect(file.bytes()).toEqual(CONTENT);
  });

  test('verifies a file that is already whole without asking for anything', async () => {
    const { asked, request } = server([]);
    await downloadModel(MODEL, memoryFile(CONTENT), request, () => undefined);
    expect(asked).toEqual([]);
  });

  test('discards a file whose kept bytes were damaged', async () => {
    const damaged = CONTENT.slice(0, 500);
    damaged[10] = (damaged[10] ?? 0) ^ 1;
    const file = memoryFile(damaged);
    expect(await reasonOf(downloadModel(MODEL, file, server([]).request, () => undefined))).toBe(
      'integrity',
    );
    expect(file.getSize()).toBe(0);
  });

  test('refuses more bytes than the model has', async () => {
    const long = new Uint8Array(1_200);
    long.set(CONTENT);
    const file = memoryFile();
    expect(
      await reasonOf(downloadModel(MODEL, file, server([], long).request, () => undefined)),
    ).toBe('integrity');
    expect(file.getSize()).toBe(0);
  });

  test('never appends a whole answer to a part', async () => {
    const file = memoryFile(CONTENT.slice(0, 500));
    const whole = async (): Promise<Response> => new Response(CONTENT, { status: 200 });
    expect(await reasonOf(downloadModel(MODEL, file, whole, () => undefined))).toBe('network');
    expect(file.getSize()).toBe(500);
  });
});
