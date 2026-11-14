/**
 * The archives a release ships (`//tools/bazel/release`: `daemon_archive`, `directory_archive`),
 * written by the Bun the build pins and by nothing of the host's.
 *
 * An archive is a function of its entries alone: ustar headers with owner root, no names and no
 * dates, in path order, then gzip whose header names no time and no operating system. A tar or a
 * gzip the host installs would put its own version, and a zlib's choices, into bytes the release
 * signs.
 *
 *   bun scripts/release-archive.ts files <out> (<name> <file>)...          each entry 0755
 *   bun scripts/release-archive.ts directory <out> <root> <executable>...  `./` paths, 0644 but
 *                                                                           the executables
 */

import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';

const BLOCK = 512;
/** A tar ends on a whole record of twenty blocks, zero-filled. */
const RECORD = 20 * BLOCK;

export type Entry = {
  readonly name: string;
  readonly mode: number;
  readonly body: Uint8Array;
};

/**
 * Where a path divides into ustar's `prefix` and `name`: at a slash, 155 bytes before it at most
 * and 100 after.
 */
function divide(file: Uint8Array): number {
  if (file.length <= 100) return 0;
  for (let slash = Math.min(155, file.length - 2); slash > 0; slash -= 1)
    if (file[slash] === 0x2f && file.length - slash - 1 <= 100) return slash;
  throw new Error(`${new TextDecoder().decode(file)} is too long for a ustar header`);
}

/** One entry's ustar header. */
function header({ name, mode, body }: Entry): Uint8Array {
  const block = new Uint8Array(BLOCK);
  const text = new TextEncoder();
  const put = (field: string, at: number) => block.set(text.encode(field), at);
  const octal = (value: number, digits: number) => value.toString(8).padStart(digits, '0');
  const file = text.encode(name);
  const slash = divide(file);
  block.set(slash === 0 ? file : file.subarray(slash + 1), 0);
  put(octal(mode, 7), 100);
  put(octal(0, 7), 108);
  put(octal(0, 7), 116);
  put(octal(body.length, 11), 124);
  put(octal(0, 11), 136);
  // The checksum sums the header with its own field read as spaces.
  put('        ', 148);
  put('0', 156);
  put('ustar\u000000', 257);
  if (slash !== 0) block.set(file.subarray(0, slash), 345);
  const sum = block.reduce((total, byte) => total + byte, 0);
  put(`${octal(sum, 6)}\u0000 `, 148);
  return block;
}

/** The entries as a tar, in path order. */
export function tar(entries: readonly Entry[]): Uint8Array {
  const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const blocks = (bytes: number) => Math.ceil(bytes / BLOCK) * BLOCK;
  const size = sorted.reduce((sum, entry) => sum + BLOCK + blocks(entry.body.length), 0);
  const archive = new Uint8Array(Math.ceil((size + 2 * BLOCK) / RECORD) * RECORD);
  let at = 0;
  for (const entry of sorted) {
    archive.set(header(entry), at);
    archive.set(entry.body, at + BLOCK);
    at += BLOCK + blocks(entry.body.length);
  }
  return archive;
}

/** `data` as a gzip member whose header holds nothing but the format. */
export function gzip(data: Uint8Array): Uint8Array {
  const deflated = deflateRawSync(data, { level: 9 });
  const member = new Uint8Array(10 + deflated.length + 8);
  // Magic, deflate, no flags, no time, no extra flags, operating system unknown.
  member.set([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 255], 0);
  member.set(deflated, 10);
  const trailer = new DataView(member.buffer, 10 + deflated.length);
  trailer.setUint32(0, Bun.hash.crc32(data), true);
  trailer.setUint32(4, data.length % 2 ** 32, true);
  return member;
}

/** Every file under `root`, by its path from it. */
function filesUnder(root: string, within = ''): string[] {
  return readdirSync(path.join(root, within), { withFileTypes: true }).flatMap((entry) => {
    const file = within === '' ? entry.name : `${within}/${entry.name}`;
    return entry.isDirectory() ? filesUnder(root, file) : [file];
  });
}

if (import.meta.main) {
  const [kind, out, ...rest] = process.argv.slice(2);
  if (out === undefined) throw new Error('usage: release-archive.ts files|directory <out> ...');
  const entries: Entry[] = [];
  if (kind === 'files') {
    for (let index = 0; index + 1 < rest.length; index += 2) {
      const [name, file] = [rest[index], rest[index + 1]];
      if (name === undefined || file === undefined) throw new Error('files: <name> <file> pairs');
      entries.push({ name, mode: 0o755, body: readFileSync(file) });
    }
  } else if (kind === 'directory') {
    const [root, ...executables] = rest;
    if (root === undefined) throw new Error('directory: <root> <executable>...');
    for (const file of filesUnder(root))
      entries.push({
        name: `./${file}`,
        mode: executables.includes(file) ? 0o755 : 0o644,
        body: readFileSync(path.join(root, file)),
      });
  } else {
    throw new Error(`release-archive.ts: ${kind} is neither files nor directory`);
  }
  writeFileSync(out, gzip(tar(entries)));
}
