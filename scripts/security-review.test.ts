import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  attach,
  checkStaged,
  diffDigest,
  listedPaths,
  NOTES_REF,
  noteBody,
  noteDigest,
  record,
  SECURITY_REVIEW_PATHS,
  verify,
} from './security-review';

function git(cwd: string, ...args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, encoding: 'utf8' }, (error, out, err) => {
      if (error === null) resolve(out);
      else reject(new Error(err || error.message));
    });
  });
}

let repo = '';

beforeEach(async () => {
  repo = await mkdtemp(path.join(os.tmpdir(), 'security-review-'));
  await git(repo, 'init', '-q', '-b', 'main');
  await git(repo, 'config', 'user.email', 'test@example.invalid');
  await git(repo, 'config', 'user.name', 'test');
  await git(repo, 'config', 'commit.gpgsign', 'false');
  await writeFile(path.join(repo, 'README'), 'x\n');
  // The gate as this checkout lists it, which `verify` reads at each commit.
  await mkdir(path.join(repo, 'scripts'), { recursive: true });
  await writeFile(
    path.join(repo, LIST),
    await readFile(path.join(__dirname, 'security-review.ts')),
  );
  await git(repo, 'add', 'README', LIST);
  await git(repo, 'commit', '-q', '-m', 'root');
});

const LIST = 'scripts/security-review.ts';

afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

async function stageSensitive(content: string): Promise<void> {
  const file = path.join(repo, 'packages/merkur-e2e/src/lib.rs');
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
  await git(repo, 'add', 'packages/merkur-e2e/src/lib.rs');
}

describe('security review binding', () => {
  test('the list a copy of the gate holds is the gate', async () => {
    const source = await readFile(path.join(__dirname, 'security-review.ts'), 'utf8');
    expect(listedPaths(source)).toEqual([...SECURITY_REVIEW_PATHS]);
  });

  test('a commit is judged by the paths it listed itself', async () => {
    // A change to a path the gate did not list yet, then a commit that lists it.
    const file = path.join(repo, 'apps/later/src/lib.rs');
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, 'fn later() {}\n');
    await git(repo, 'add', 'apps/later/src/lib.rs');
    await git(repo, 'commit', '-q', '-m', 'before the widening');
    const source = await readFile(path.join(repo, LIST), 'utf8');
    await writeFile(
      path.join(repo, LIST),
      source.replace(
        "  'packages/merkur-e2e/src',\n",
        "  'packages/merkur-e2e/src',\n  'apps/later/src',\n",
      ),
    );
    await writeFile(file, 'fn later() { /* changed */ }\n');
    await git(repo, 'add', LIST, 'apps/later/src/lib.rs');
    await git(repo, 'commit', '-q', '-m', 'the widening');
    expect(await verify('HEAD~2', 'HEAD~1', repo)).toBe(0);
    expect(await verify('HEAD~1', 'HEAD', repo)).toBe(1);
  });

  test('no commit drops a path from review while it changes one', async () => {
    const source = await readFile(path.join(repo, LIST), 'utf8');
    await writeFile(path.join(repo, LIST), source.replace("  'packages/merkur-e2e/src',\n", ''));
    const file = path.join(repo, 'packages/merkur-e2e/src/lib.rs');
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, 'fn seal() {}\n');
    await git(repo, 'add', LIST, 'packages/merkur-e2e/src/lib.rs');
    expect(await checkStaged(repo)).toBe(1);
    await git(repo, 'commit', '-q', '-m', 'narrows the gate and changes what it guarded');
    expect(await verify('HEAD~1', 'HEAD', repo)).toBe(1);
  });

  test('a list line that is no entry is refused', () => {
    const opens = 'export const SECURITY_REVIEW_PATHS: readonly string[] = [';
    expect(listedPaths(`${opens}\n  // why\n\n  'a/b',\n];`)).toEqual(['a/b']);
    expect(() => listedPaths(`${opens}\n  "a/b",\n];`)).toThrow();
    expect(() => listedPaths(`${opens}\n  'a/b', // why\n];`)).toThrow();
  });

  test('a note carries the digest it was recorded under', () => {
    const digest = diffDigest('diff');
    expect(noteDigest(noteBody(digest, 'No findings.\n'))).toBe(digest);
    expect(noteDigest('no digest line')).toBeNull();
  });

  test('a commit outside the paths needs no review', async () => {
    await writeFile(path.join(repo, 'README'), 'y\n');
    await git(repo, 'add', 'README');
    expect(await checkStaged(repo)).toBe(0);
  });

  test('an unreviewed staged change is refused, a reviewed one admitted and attached', async () => {
    await stageSensitive('fn seal() {}\n');
    expect(await checkStaged(repo)).toBe(1);

    const report = path.join(repo, '..', `${path.basename(repo)}-review.md`);
    await writeFile(report, 'No findings.\n');
    await record(report, repo);
    expect(await checkStaged(repo)).toBe(0);

    await git(repo, 'commit', '-q', '-m', 'seal');
    await attach(repo);
    const note = await git(repo, 'notes', `--ref=${NOTES_REF}`, 'show', 'HEAD');
    expect(note).toContain('No findings.');
    expect(await verify('HEAD~1', 'HEAD', repo)).toBe(0);
    await rm(report, { force: true });
  });

  test('a clone configured otherwise verifies the same review', async () => {
    // A working checkout holds more objects than CI's clone, so Git abbreviates longer there.
    await git(repo, 'config', 'core.abbrev', '12');
    await git(repo, 'config', 'diff.mnemonicPrefix', 'true');
    await git(repo, 'config', 'diff.context', '7');
    await stageSensitive('fn seal() {}\n');
    const report = path.join(repo, '..', `${path.basename(repo)}-review.md`);
    await writeFile(report, 'No findings.\n');
    await record(report, repo);
    await git(repo, 'commit', '-q', '-m', 'seal');
    await attach(repo);
    await git(repo, 'config', 'core.abbrev', '7');
    await git(repo, 'config', 'diff.noprefix', 'true');
    await git(repo, 'config', 'color.ui', 'always');
    expect(await verify('HEAD~1', 'HEAD', repo)).toBe(0);
    await rm(report, { force: true });
  });

  test('an external diff tool does not hide a staged change', async () => {
    await git(repo, 'config', 'diff.external', 'true');
    await stageSensitive('fn seal() {}\n');
    expect(await checkStaged(repo)).toBe(1);
  });

  test('restaging after the review makes it stale', async () => {
    await stageSensitive('fn seal() {}\n');
    const report = path.join(repo, '..', `${path.basename(repo)}-review.md`);
    await writeFile(report, 'No findings.\n');
    await record(report, repo);
    await stageSensitive('fn seal() { /* changed */ }\n');
    expect(await checkStaged(repo)).toBe(1);
    await rm(report, { force: true });
  });

  test('verify refuses a commit without a note and one whose note names another diff', async () => {
    await stageSensitive('fn a() {}\n');
    await git(repo, 'commit', '-q', '-m', 'unreviewed');
    expect(await verify('HEAD~1', 'HEAD', repo)).toBe(1);

    await git(
      repo,
      'notes',
      `--ref=${NOTES_REF}`,
      'add',
      '-m',
      noteBody(diffDigest('other'), 'ok'),
      'HEAD',
    );
    expect(await verify('HEAD~1', 'HEAD', repo)).toBe(1);
  });
});
