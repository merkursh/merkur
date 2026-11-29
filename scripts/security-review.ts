import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * A security review bound to the exact diff of every commit that touches the session crypto,
 * the dataplane's session code, account authentication or the wire protocol.
 *
 * - `record <file>`: binds a review (the `security-review` skill's report, or a read-only
 *   Codex review) to the staged diff of those paths, by the diff's SHA-256.
 * - `check-staged` (`.githooks/pre-commit`): refuses a commit whose staged diff of those paths
 *   has no review recorded for it.
 * - `attach` (`.githooks/post-commit`): writes the review onto the new commit as a note in
 *   `refs/notes/security-review`, which goes out with `git push origin refs/notes/security-review`.
 * - `verify <base> <head>` (CI): every commit in the range that touches those paths carries a
 *   note naming its own diff.
 *
 * A diff is `git diff --binary` of the paths below; the staged diff and the committed one are
 * the same bytes, so the digest the review was recorded under is the commit's.
 */

export const SECURITY_REVIEW_PATHS: readonly string[] = [
  'packages/merkur-e2e/src',
  'packages/e2e-wasm/src',
  'packages/merkur-authorization/src',
  'packages/merkur-identity-seal/src',
  'packages/auth/src',
  'packages/protocol/src',
  'packages/merkur-wire/src',
  'packages/merkur-edge-protocol/src',
  'packages/daemon-control-protocol/src',
  'packages/merkur-client/src/auth.rs',
  'packages/merkur-client/src/rebind.rs',
  'apps/daemon/dataplane/src/session',
  'apps/daemon/dataplane/src/auth.rs',
  'apps/daemon/dataplane/src/wt_upgrade.rs',
  'apps/keyd/src',
  'apps/server/src/services/auth-service.ts',
  'apps/server/src/services/auth-flow-store.ts',
  'apps/server/src/http/routes/auth-routes.ts',
  'apps/server/src/http/daemon-request-auth.ts',
  'apps/server/src/http/edge-registration-auth.ts',
  // The Tamarin theories, their proof record and the gate that keeps them proved: a model
  // change, or a confirmation that a code change leaves the model valid, is judged with the
  // code it follows. Every file a theory follows is a review path (`scripts/tamarin.test.ts`).
  'tools/tamarin',
  'scripts/tamarin.ts',
  '.github/workflows/tamarin.yml',
  'docs/session-wire-spec.md',
  'apps/daemon/dataplane/src/lib.rs',
  'apps/daemon/dataplane/src/identity_signer.rs',
  'packages/merkur-client/src/session.rs',
  'packages/merkur-client/src/session/direct.rs',
  'packages/merkur-client/src/renewal.rs',
  'packages/shared/src/user-authorization.ts',
  'packages/merkur-client-native/src/driver.rs',
  'apps/web/src/auth/browser-delegation.ts',
  'apps/web/src/auth/box-link.ts',
  'apps/web/src/auth/daemon-link-workflow.ts',
  'apps/daemon/src/cli/link.ts',
  'apps/web/src/app/connections.ts',
  'apps/web/src/app/box-deliveries.ts',
  'apps/daemon/src/services/daemon-secrets.ts',
  'apps/daemon/dataplane/src/identity_cli.rs',
  'apps/daemon/src/cli/identity-seal.ts',
];

export const NOTES_REF = 'refs/notes/security-review';
const DIGEST_LINE = /^Security-Review-Diff: sha256:([0-9a-f]{64})$/m;

function git(args: readonly string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, maxBuffer: 1 << 30, encoding: 'utf8' }, (error, out, err) => {
      if (error === null) resolve(out);
      else reject(new Error(`git ${args.join(' ')}: ${err || error.message}`));
    });
  });
}

export function diffDigest(diff: string): string {
  return new Bun.CryptoHasher('sha256').update(diff).digest('hex');
}

/** The note a review becomes: the digest it was recorded under, then the review. */
export function noteBody(digest: string, review: string): string {
  return `Security-Review-Diff: sha256:${digest}\n\n${review.trimEnd()}\n`;
}

export function noteDigest(note: string): string | null {
  return DIGEST_LINE.exec(note)?.[1] ?? null;
}

async function stagedDiff(cwd: string): Promise<string> {
  return git(['diff', '--cached', '--binary', '--', ...SECURITY_REVIEW_PATHS], cwd);
}

async function commitDiff(commit: string, cwd: string): Promise<string> {
  const parents = (await git(['rev-list', '--parents', '-n', '1', commit], cwd)).trim().split(' ');
  // A merge is reviewed against its first parent: what it brings onto the branch.
  const base = parents[1] ?? '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
  return git(['diff', '--binary', base, commit, '--', ...SECURITY_REVIEW_PATHS], cwd);
}

async function reviewStore(cwd: string): Promise<string> {
  const common = (await git(['rev-parse', '--git-common-dir'], cwd)).trim();
  return path.resolve(cwd, common, 'merkur-security-reviews');
}

export async function record(reviewFile: string, cwd: string): Promise<void> {
  const diff = await stagedDiff(cwd);
  if (diff === '') throw new Error('No staged change touches the security review paths.');
  const review = await readFile(reviewFile, 'utf8');
  if (review.trim() === '') throw new Error(`${reviewFile} is empty.`);
  const digest = diffDigest(diff);
  const store = await reviewStore(cwd);
  await mkdir(store, { recursive: true });
  await writeFile(path.join(store, `${digest}.md`), noteBody(digest, review));
  process.stdout.write(`security review recorded for staged diff sha256:${digest}\n`);
}

export async function checkStaged(cwd: string): Promise<number> {
  const diff = await stagedDiff(cwd);
  if (diff === '') return 0;
  const digest = diffDigest(diff);
  if (await Bun.file(path.join(await reviewStore(cwd), `${digest}.md`)).exists()) return 0;
  process.stderr.write(
    [
      `pre-commit: the staged change touches the security review paths (sha256:${digest})`,
      'and no review is recorded for it. Review exactly what is staged, then bind it:',
      '  Claude Code: run the security-review skill on the staged diff and save its report;',
      '  Codex: review `git diff --cached` read-only and save the report;',
      '  bun run security-review record <report.md>',
      'Restaging anything under those paths changes the digest and needs a new review.',
      '',
    ].join('\n'),
  );
  return 1;
}

export async function attach(cwd: string): Promise<void> {
  const diff = await commitDiff('HEAD', cwd);
  if (diff === '') return;
  const digest = diffDigest(diff);
  const file = path.join(await reviewStore(cwd), `${digest}.md`);
  if (!(await Bun.file(file).exists())) {
    process.stderr.write(
      `post-commit: no recorded review for sha256:${digest}; nothing attached\n`,
    );
    return;
  }
  await git(['notes', `--ref=${NOTES_REF}`, 'add', '-f', '-F', file, 'HEAD'], cwd);
  process.stderr.write(
    `post-commit: security review attached; push it with the commit: git push origin main ${NOTES_REF}\n`,
  );
}

export async function verify(base: string, head: string, cwd: string): Promise<number> {
  const commits = (await git(['rev-list', '--reverse', `${base}..${head}`], cwd))
    .split('\n')
    .filter((line) => line !== '');
  const failures: string[] = [];
  for (const commit of commits) {
    const diff = await commitDiff(commit, cwd);
    if (diff === '') continue;
    const digest = diffDigest(diff);
    let note = '';
    try {
      note = await git(['notes', `--ref=${NOTES_REF}`, 'show', commit], cwd);
    } catch {
      failures.push(`${commit}: touches the security review paths and has no review note`);
      continue;
    }
    if (noteDigest(note) !== digest) {
      failures.push(`${commit}: its review note names another diff than sha256:${digest}`);
    }
  }
  for (const failure of failures) process.stderr.write(`${failure}\n`);
  return failures.length === 0 ? 0 : 1;
}

if (import.meta.main) {
  const [mode, first, second] = process.argv.slice(2);
  const cwd = process.cwd();
  if (mode === 'record' && first !== undefined) await record(first, cwd);
  else if (mode === 'check-staged') process.exitCode = await checkStaged(cwd);
  else if (mode === 'attach') await attach(cwd);
  else if (mode === 'verify' && first !== undefined && second !== undefined) {
    process.exitCode = await verify(first, second, cwd);
  } else {
    throw new Error(
      'Usage: bun scripts/security-review.ts record <review.md> | check-staged | attach | verify <base> <head>',
    );
  }
}
