/**
 * The module lockfile a commit carries (`MODULE.bazel.lock`), held to the files it was resolved
 * from.
 *
 * Beside each module extension it stores, Bazel records the SHA-256 of every repository file the
 * extension read: crate_universe's Cargo manifests and locks, the Node toolchain's version file.
 * CI builds with `--lockfile_mode=error`, so a commit whose lockfile records another hash for a
 * file the commit holds fails there. This holds the index to the same, the staged lockfile
 * against the staged files, whatever the working tree holds besides.
 *
 *   bun run check:module-lock    the index (pre-commit)
 */

import path from 'node:path';
import { Schema } from 'effect';

const LOCK = 'MODULE.bazel.lock';

/** A file of this repository an extension read, with the hash Bazel recorded for it. */
const RECORDED = /^FILE:@@\/\/(\S+) ([0-9a-f]{64})$/;

const Lockfile = Schema.Struct({
  moduleExtensions: Schema.Record(
    Schema.String,
    Schema.Record(Schema.String, Schema.Struct({ recordedInputs: Schema.Array(Schema.String) })),
  ),
});

/** A file the index holds, or `undefined` where it holds none at that path. */
function staged(file: string): Uint8Array | undefined {
  const blob = Bun.spawnSync(['git', 'cat-file', 'blob', `:${file}`], {
    stdout: 'pipe',
    stderr: 'ignore',
  });
  return blob.exitCode === 0 ? blob.stdout : undefined;
}

/** The lines Git prints for `args`. */
function lines(args: readonly string[]): string[] {
  const run = Bun.spawnSync(['git', ...args], { stdout: 'pipe', stderr: 'inherit' });
  if (run.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed`);
  return run.stdout.toString().split('\n').filter(Boolean);
}

/** The index's symlinks, by path, with the paths they name. */
function stagedLinks(): [string, string][] {
  return lines(['ls-files', '-s']).flatMap((line): [string, string][] => {
    const [entry = '', link] = line.split('\t');
    const target = entry.startsWith('120000 ') && link !== undefined ? staged(link) : undefined;
    return link === undefined || target === undefined
      ? []
      : [[link, path.posix.join(path.posix.dirname(link), new TextDecoder().decode(target))]];
  });
}

/** `file` with each symlink on its way followed, as Bazel read it. */
export function followed(file: string, links: readonly (readonly [string, string])[]): string {
  const through = links.find(([link]) => file.startsWith(`${link}/`));
  return through === undefined
    ? file
    : followed(`${through[1]}${file.slice(through[0].length)}`, links);
}

/** Each repository file the lockfile records, with its recorded hash. */
export function recordedFiles(lock: string): Map<string, string> {
  const { moduleExtensions } = Schema.decodeUnknownSync(Lockfile)(JSON.parse(lock), {
    onExcessProperty: 'ignore',
  });
  const recorded = new Map<string, string>();
  for (const extension of Object.values(moduleExtensions))
    for (const { recordedInputs } of Object.values(extension))
      for (const input of recordedInputs) {
        const [, file, hash] = RECORDED.exec(input) ?? [];
        if (file !== undefined && hash !== undefined) recorded.set(file, hash);
      }
  // No extension that reads the repository records nothing: the format has moved.
  if (recorded.size === 0) throw new Error(`${LOCK} records no repository file`);
  return recorded;
}

if (import.meta.main) {
  const lock = staged(LOCK);
  const touched = new Set(lines(['diff', '--cached', '--name-only', '--no-renames', 'HEAD']));
  if (lock !== undefined) {
    const recorded = recordedFiles(new TextDecoder().decode(lock));
    // The lockfile and what it records move together or not at all.
    if (touched.has(LOCK) || [...recorded.keys()].some((file) => touched.has(file))) {
      const links = stagedLinks();
      const stale = [...recorded].filter(([file, hash]) => {
        const held = staged(followed(file, links));
        return (
          held === undefined || new Bun.CryptoHasher('sha256').update(held).digest('hex') !== hash
        );
      });
      for (const [file] of stale)
        process.stderr.write(`${LOCK} was resolved from another ${file}\n`);
      if (stale.length > 0) {
        process.stderr.write(
          `check:module-lock: stale for ${stale.length} staged file(s). Any Bazel command rewrites ` +
            `it from the working tree (bazel mod deps); stage it with the files it records\n`,
        );
        process.exitCode = 1;
      } else {
        process.stdout.write(`check:module-lock: pass (${recorded.size} recorded files)\n`);
      }
    }
  }
}
