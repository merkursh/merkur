/**
 * What a commit proves on this machine before it is pushed to `main`.
 *
 *   bun run preflight             HEAD
 *   bun run preflight <commit>
 *   bun run scripts/preflight.ts pushed    the pre-push hook: refuses a commit with no pass, or
 *                                          whose security reviews are not pushed with it
 *
 * It runs CI's `bazel test //...` on this platform, or the documentation gate for a change to
 * prose alone, and CodeQL over the scripts and workflows the commit changes, under the commit's
 * own analysis settings. Bazel reruns only what the change reaches.
 *
 * The commit is checked out in a worktree of its own (`~/.cache/merkur-preflight`), so the
 * verdict is the commit's: no other session's edits, no ignored or untracked file. That worktree
 * keeps its Bazel server and outputs from one run to the next. It compiles Rust without the
 * workstation's incremental state, whose actions no cache holds, so CI's results answer it. One
 * preflight runs at a time, on half the CPUs and below everything else's priority.
 *
 * A pass is recorded under the commit's tree, so the same content is proved once whatever
 * commit carries it.
 */

import { Database } from 'bun:sqlite';
import { existsSync, lstatSync, mkdirSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { isProse } from './gate-policy';
import { NOTES_REF, verify } from './security-review';
import { failureExcerpt } from './test-log';
import { runTestProcess } from './test-process';

const MAIN = 'refs/heads/main';
const NO_COMMIT = /^0+$/;
/** Longer than any queue of preflights; SQLite takes the wait in milliseconds, as a 32-bit int. */
const LOCK_WAIT_MS = 2 ** 31 - 1;

const BAZEL_FLAGS = [
  '--config=remote-cache',
  '--@rules_rust//rust/settings:incremental=false',
  '--local_resources=cpu=HOST_CPUS*.5',
  '--keep_going',
  '--curses=no',
  '--noshow_progress',
];

const say = (line: string) => process.stdout.write(`${line}\n`);

async function git(args: readonly string[], cwd = process.cwd()): Promise<string> {
  const { exitCode, stdout, stderr } = await runTestProcess(['git', ...args], { cwd });
  if (exitCode !== 0)
    throw new Error(`git ${args.join(' ')} failed (${exitCode}): ${stderr.trim()}`);
  return stdout.trim();
}

interface Update {
  readonly commit: string;
  /** What the remote ref holds, or nothing when the push creates it. */
  readonly before: string | undefined;
}

/** What a push puts on the remote's `ref`, from the lines Git writes to the pre-push hook. */
export function updatesOf(ref: string, refs: string): Update[] {
  return refs.split('\n').flatMap((line) => {
    // The local ref comes first, as the pusher spelled it, spaces included.
    const [commit, remote, before] = line.split(' ').slice(-3);
    if (commit === undefined || before === undefined || remote !== ref || NO_COMMIT.test(commit))
      return [];
    return [{ commit, before: NO_COMMIT.test(before) ? undefined : before }];
  });
}

/** The Bazel targets a change to `files` earns: everything, or prose's one gate. */
export function targetsFor(files: readonly string[]): string {
  const prose = (file: string) => file.endsWith('.md') && isProse(file);
  return files.length > 0 && files.every(prose) ? '//:check_docs' : '//...';
}

/** The repository's shared Git directory, one for all its worktrees. */
async function commonDirectory(): Promise<string> {
  return path.resolve(await git(['rev-parse', '--git-common-dir']));
}

async function passOf(commit: string, common: string): Promise<string> {
  return path.join(common, 'merkur-preflight', await git(['rev-parse', `${commit}^{tree}`]));
}

/**
 * Runs `body` while no other preflight runs. The lock is SQLite's on its own database file, which
 * the kernel drops with the process that holds it.
 */
async function alone<Result>(directory: string, body: () => Promise<Result>): Promise<Result> {
  const lock = new Database(path.join(directory, 'lock.sqlite'), { create: true });
  try {
    lock.run('PRAGMA busy_timeout = 0');
    try {
      lock.run('BEGIN EXCLUSIVE');
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'SQLITE_BUSY')) throw error;
      say('preflight: waiting for the one that is running');
      lock.run(`PRAGMA busy_timeout = ${LOCK_WAIT_MS}`);
      lock.run('BEGIN EXCLUSIVE');
    }
    return await body();
  } finally {
    lock.close();
  }
}

/** The preflight worktree at `commit`, holding the commit's files and nothing else's. */
async function checkOut(commit: string, worktree: string, common: string): Promise<void> {
  if (existsSync(path.join(worktree, '.git'))) {
    await git(['checkout', '--quiet', '--force', '--detach', commit], worktree);
    await git(['clean', '--quiet', '-ffdx'], worktree);
  } else {
    await git(['worktree', 'prune']);
    await git(['worktree', 'add', '--quiet', '--detach', worktree, commit]);
  }
  // The machine's own Bazel settings: the cache key's header and the shared repository caches.
  const local = path.join(path.dirname(common), '.bazelrc.local');
  const link = path.join(worktree, '.bazelrc.local');
  if (existsSync(local) && lstatSync(link, { throwIfNoEntry: false }) === undefined)
    symlinkSync(local, link);
}

/** Runs one named part of the preflight and says how it went. */
async function part(name: string, command: readonly string[], cwd: string): Promise<boolean> {
  const started = performance.now();
  // An ambient toolchain override would change every Rust action's key.
  const { RUSTUP_TOOLCHAIN: _, ...env } = process.env;
  const { exitCode, stdout, stderr } = await runTestProcess(['nice', '-n', '10', ...command], {
    cwd,
    env,
  });
  const seconds = Math.round((performance.now() - started) / 1000);
  say(`preflight: ${exitCode === 0 ? 'pass' : 'FAIL'} ${name} (${seconds} s)`);
  if (exitCode !== 0) say(failureExcerpt(`${stdout}\n${stderr}`));
  return exitCode === 0;
}

async function prove(requested: string): Promise<number> {
  const commit = await git(['rev-parse', '--verify', `${requested}^{commit}`]);
  const common = await commonDirectory();
  const pass = await passOf(commit, common);
  if (existsSync(pass)) {
    say(`preflight: ${commit.slice(0, 9)} already passed`);
    return 0;
  }
  await git(['fetch', '--quiet', '--no-tags', 'origin', 'main']);
  const main = await git(['rev-parse', 'FETCH_HEAD']);
  const base = await git(['merge-base', main, commit]);
  if (base !== main)
    say('preflight: origin/main has commits this one lacks; a push to main needs them first');
  const files = (await git(['diff', '--name-only', '--no-renames', '-z', base, commit]))
    .split('\0')
    .filter((file) => file !== '');
  const home = path.join(homedir(), '.cache', 'merkur-preflight');
  mkdirSync(home, { recursive: true });
  const passed = await alone(home, async () => {
    const worktree = path.join(home, 'worktree');
    await checkOut(commit, worktree, common);
    const targets = targetsFor(files);
    const parts = await Promise.all([
      part(`bazel test ${targets}`, ['bazel', 'test', ...BAZEL_FLAGS, targets], worktree),
      part(
        'CodeQL',
        ['bun', 'run', path.join(import.meta.dir, 'codeql-local.ts'), 'range', base, commit],
        worktree,
      ),
    ]);
    return parts.every(Boolean);
  });
  if (!passed) return 1;
  mkdirSync(path.dirname(pass), { recursive: true });
  await Bun.write(pass, `${commit}\n`);
  say(`preflight: ${commit.slice(0, 9)} passed; push it, then \`bun run ci:watch\``);
  return 0;
}

/**
 * Whether the reviews of the commits `base..commit` reach the remote no later than they do. CI's
 * `security-review` job reads the notes as the push starts it, so notes pushed after are too late.
 */
async function reviewsGoAlong(base: string, commit: string, refs: string): Promise<boolean> {
  if (updatesOf(NOTES_REF, refs).length > 0) return true;
  const pushed = new Set((await git(['rev-list', `${base}..${commit}`])).split('\n'));
  const notes = await git(['notes', `--ref=${NOTES_REF}`, 'list']);
  if (!notes.split('\n').some((line) => pushed.has(line.split(' ')[1] ?? ''))) return true;
  const [remote] = (await git(['ls-remote', 'origin', NOTES_REF])).split('\t');
  return remote === (await git(['rev-parse', NOTES_REF]));
}

/** The pre-push hook's question, answered from the records alone: a push must not wait on tests. */
async function checkPushed(): Promise<number> {
  const common = await commonDirectory();
  const refs = await Bun.stdin.text();
  const refuse = (why: string) => {
    process.stderr.write(`pre-push: ${why}\n`);
    return 1;
  };
  for (const { commit, before } of updatesOf(MAIN, refs)) {
    const name = commit.slice(0, 9);
    if (!existsSync(await passOf(commit, common)))
      return refuse(
        `${name} has no passing preflight. Run \`bun run preflight\`, then push again.`,
      );
    const base = before ?? `${commit}~1`;
    if ((await verify(base, commit, process.cwd())) !== 0)
      return refuse('CI refuses a commit without its security review.');
    if (!(await reviewsGoAlong(base, commit, refs)))
      return refuse(
        `push the security reviews with the commit: git push origin ${name}:main ${NOTES_REF}`,
      );
  }
  return 0;
}

if (import.meta.main) {
  const [argument = 'HEAD', ...rest] = process.argv.slice(2);
  if (rest.length > 0) throw new Error('usage: bun run preflight [<commit>]');
  process.exit(argument === 'pushed' ? await checkPushed() : await prove(argument));
}
