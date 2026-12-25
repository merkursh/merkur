/**
 * How the repository's toolchain releases are written: `scripts/llvm-distribution.ts` and
 * `scripts/emscripten-distribution.ts` each cut an official release to the files Bazel uses, and
 * a repository rule fetches the result by the SHA-256 `MODULE.bazel` pins.
 *
 * An archive is a function of its files and the zstd version: entries in byte order, every time
 * zero, every owner root, modes reduced to executable or not, compressed at level 19 by zstd
 * `ZSTD_VERSION`. A rerun writes the same bytes, and `--publish` uploads them only when every
 * archive is the one pinned. The toolchain workflow (`.github/workflows/toolchain.yml`) runs it.
 */

import { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync } from 'node:fs';
import path from 'node:path';

const ZSTD_VERSION = '1.5.7';

export async function run(
  command: readonly string[],
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const child = Bun.spawn([...command], { env, stdin: 'ignore', stderr: 'inherit' });
  const code = await child.exited;
  if (code !== 0) throw new Error(`${command.join(' ')} exited ${code}`);
}

/** Another zstd release can pack the same files into other bytes than the pins hold. */
async function requireZstd(): Promise<void> {
  const child = Bun.spawn(['zstd', '--version'], { stdin: 'ignore', stderr: 'inherit' });
  const version = await new Response(child.stdout).text();
  if ((await child.exited) !== 0 || !version.includes(` v${ZSTD_VERSION},`)) {
    throw new Error(`the archives are packed by zstd ${ZSTD_VERSION}, not ${version.trim()}`);
  }
}

/** Each platform's archive SHA-256, as `MODULE.bazel`'s list of `rule` repositories pins it. */
export function pinnedDigests(module: string, rule: string): Map<string, string> {
  const [, list = ''] = module.split(`\n[${rule}(\n`);
  const [tuples = ''] = list.split('\n]]');
  const pins = new Map<string, string>();
  for (const [, platform, digest] of tuples.matchAll(
    /\("[a-z0-9_-]+", "([A-Za-z0-9-]+)", "([0-9a-f]{64})"\)/g,
  )) {
    if (platform !== undefined && digest !== undefined) pins.set(platform, digest);
  }
  return pins;
}

async function sha256(file: string): Promise<string> {
  const hasher = new Bun.CryptoHasher('sha256');
  for await (const chunk of Bun.file(file).stream()) hasher.update(chunk);
  return hasher.digest('hex');
}

/** `url`'s bytes at `file`, held to `expected`; a file already there with those bytes is kept. */
export async function fetchVerified(url: string, expected: string, file: string): Promise<void> {
  if (existsSync(file) && (await sha256(file)) === expected) return;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  await Bun.write(file, response);
  const digest = await sha256(file);
  if (digest !== expected) throw new Error(`${url} is ${digest}, not ${expected}`);
}

/** Unpacks a tar.xz whose one top directory is `top` into `directory`, without that directory. */
export async function unpack(
  archive: string,
  directory: string,
  top: string,
  { members, exclude = [] }: { members?: readonly string[]; exclude?: readonly string[] } = {},
): Promise<void> {
  mkdirSync(directory, { recursive: true });
  await run([
    'bash',
    '-o',
    'pipefail',
    '-c',
    'archive="$1"; shift; xz -T0 -dc "$archive" | tar -xf - "$@"',
    'unpack',
    archive,
    '-C',
    directory,
    '--strip-components=1',
    ...exclude.map((pattern) => `--exclude=${pattern}`),
    ...(members ?? []).map((member) => `${top}/${member}`),
  ]);
}

/** Every file and link under `root`, as paths relative to it, in byte order. */
function entries(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)))
    .sort();
}

const BLOCK = 512;
const encoder = new TextEncoder();

function field(header: Uint8Array, offset: number, length: number, text: string): void {
  const bytes = encoder.encode(text);
  if (bytes.length > length) throw new Error(`${text} does not fit a ${length}-byte tar field`);
  header.set(bytes, offset);
}

function octal(header: Uint8Array, offset: number, length: number, value: number): void {
  field(header, offset, length, `${value.toString(8).padStart(length - 1, '0')}\0`);
}

/** A ustar header: a name past 100 bytes splits at a slash into the 155-byte prefix. */
function header(name: string, mode: number, size: number, link: string): Uint8Array {
  const block = new Uint8Array(BLOCK);
  let prefix = '';
  let base = name;
  if (encoder.encode(name).length > 100) {
    const cut = name.lastIndexOf('/', 155);
    prefix = name.slice(0, cut);
    base = name.slice(cut + 1);
  }
  field(block, 0, 100, base);
  octal(block, 100, 8, mode);
  octal(block, 108, 8, 0);
  octal(block, 116, 8, 0);
  octal(block, 124, 12, size);
  octal(block, 136, 12, 0);
  block.fill(0x20, 148, 156);
  field(block, 156, 1, link === '' ? '0' : '2');
  field(block, 157, 100, link);
  field(block, 257, 8, 'ustar\x0000');
  field(block, 265, 32, 'root');
  field(block, 297, 32, 'root');
  field(block, 345, 155, prefix);
  const checksum = block.reduce((sum, byte) => sum + byte, 0);
  field(block, 148, 8, `${checksum.toString(8).padStart(6, '0')}\0 `);
  return block;
}

export async function pack(root: string, output: string): Promise<void> {
  const zstd = Bun.spawn(['zstd', '-19', '-T0', '-q', '-f', '-o', output], {
    stdin: 'pipe',
    stderr: 'inherit',
  });
  for (const name of entries(root)) {
    const file = path.join(root, name);
    const stats = lstatSync(file);
    if (stats.isSymbolicLink()) {
      zstd.stdin.write(header(name, 0o777, 0, readlinkSync(file)));
      continue;
    }
    const mode = (stats.mode & 0o111) === 0 ? 0o644 : 0o755;
    zstd.stdin.write(header(name, mode, stats.size, ''));
    zstd.stdin.write(await Bun.file(file).bytes());
    zstd.stdin.write(new Uint8Array((BLOCK - (stats.size % BLOCK)) % BLOCK));
    await zstd.stdin.flush();
  }
  zstd.stdin.write(new Uint8Array(2 * BLOCK));
  await zstd.stdin.end();
  const code = await zstd.exited;
  if (code !== 0) throw new Error(`zstd exited ${code}`);
}

export interface Distribution {
  /** The repository rule whose list in `MODULE.bazel` pins the archives. */
  readonly rule: string;
  readonly tag: string;
  readonly title: string;
  readonly notes: string;
  /** Writes every platform's archive into `directory` and answers each one's path. */
  build(directory: string): Promise<ReadonlyMap<string, string>>;
}

/** The command line both scripts share: `<directory> [--publish]`. */
export async function distribute(distribution: Distribution): Promise<void> {
  const [directory, flag] = process.argv.slice(2);
  if (directory === undefined || (flag !== undefined && flag !== '--publish')) {
    throw new Error('usage: <directory> [--publish]');
  }
  await requireZstd();
  mkdirSync(directory, { recursive: true });
  const module = await Bun.file(path.join(import.meta.dir, '..', 'MODULE.bazel')).text();
  const pins = pinnedDigests(module, distribution.rule);
  const archives = await distribution.build(path.resolve(directory));
  const unpinned: string[] = [];
  for (const [platform, archive] of archives) {
    const digest = await sha256(archive);
    if (pins.get(platform) !== digest) unpinned.push(platform);
    process.stdout.write(`${platform} ${digest} ${archive}\n`);
  }
  if (flag !== '--publish') return;
  if (unpinned.length > 0) {
    throw new Error(`MODULE.bazel pins other bytes for ${unpinned.join(', ')}; nothing published`);
  }
  await run([
    'gh',
    'release',
    'create',
    distribution.tag,
    '--repo',
    'merkursh/merkur',
    '--latest=false',
    '--title',
    distribution.title,
    '--notes',
    distribution.notes,
    ...archives.values(),
  ]);
}
