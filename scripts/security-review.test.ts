import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  attach,
  checkStaged,
  diffDigest,
  NOTES_REF,
  noteBody,
  noteDigest,
  record,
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
  await git(repo, 'add', 'README');
  await git(repo, 'commit', '-q', '-m', 'root');
});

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
