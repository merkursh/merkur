/**
 * `brotli --quality=11`, for the `.br` twins the server serves. Run as
 * `bun scripts/brotli.ts <file> <twin>` it writes one, which `//tools/bazel/release` does for
 * each voice model.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { brotliCompressSync, constants } from 'node:zlib';

export function writeBrotliTwin(file: string, twin: string): void {
  writeFileSync(
    twin,
    brotliCompressSync(readFileSync(file), {
      params: {
        [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
        [constants.BROTLI_PARAM_LGWIN]: 24,
      },
    }),
  );
}

if (import.meta.main) {
  const [file, twin] = process.argv.slice(2);
  if (file === undefined || twin === undefined) throw new Error('usage: <file> <twin>');
  writeBrotliTwin(file, twin);
}
