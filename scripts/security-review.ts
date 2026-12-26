import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * A security review bound to the exact diff of every commit that touches the session crypto,
 * the dataplane's session code, account authentication, the wire protocol or tunnel sessions.
 *
 * - `record <file>`: binds a review (the `security-review` skill's report, or a read-only
 *   Codex review) to the staged diff of those paths, by the diff's SHA-256.
 * - `check-staged` (`.githooks/pre-commit`): refuses a commit whose staged diff of those paths
 *   has no review recorded for it.
 * - `attach` (`.githooks/post-commit`): writes the review onto the new commit as a note in
 *   `refs/notes/security-review`, which goes out with `git push origin refs/notes/security-review`.
 * - `verify <base> <head>` (CI): every commit in the range that touches those paths carries a
 *   note naming its own diff. A commit is judged by the paths its parent lists and those it lists
 *   itself: a widening binds the commit that makes it and every later one and asks nothing of
 *   earlier ones, and no commit drops a path from review in the same step as it changes one.
 *
 * A diff is `git diff` of the paths below in one fixed form (`DIFF_FORM`); the staged diff and
 * the committed one are the same bytes in any clone, so the digest the review was recorded under
 * is the commit's.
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
  // Tunnel sessions: what a flow reaches on the machine (connections, commands, the SSH server),
  // the flows themselves, the box's privileged port watcher, and who the local agent admits.
  'packages/merkur-tunnel/src',
  'packages/merkur-port-watch/src',
  'apps/daemon/dataplane/src/tunnel.rs',
  'apps/daemon/dataplane/src/child.rs',
  'apps/daemon/dataplane/src/ssh_session.rs',
  'apps/daemon/dataplane/src/ports.rs',
  'apps/daemon/dataplane/src/connection.rs',
  'packages/merkur-client-native/src/carrier.rs',
  'apps/tui/src/agent.rs',
  'apps/tui/src/agent',
  'apps/tui/src/exec.rs',
  // What reaches a machine as `<machine>.merkur` (its SSH config, with host-key checking off for
  // those names, and the proxy behind it), and the account store its credentials live in.
  'apps/tui/src/ssh.rs',
  'apps/tui/src/account_store.rs',
  // The Tamarin theories, their proof record and the gate that keeps them proved: a model
  // change, or a confirmation that a code change leaves the model valid, is judged with the
  // code it follows. Every file a theory follows is a review path (`scripts/tamarin.test.ts`).
  // The gate itself: narrowing the list, or what checks it, is reviewed like what it guards.
  'scripts/security-review.ts',
  '.githooks/pre-commit',
  '.githooks/post-commit',
  'tools/tamarin',
  'scripts/tamarin.ts',
  '.github/workflows/tamarin.yml',
  'docs/session-wire-spec.md',
  'apps/daemon/dataplane/src/lib.rs',
  'apps/daemon/dataplane/src/display/recv.rs',
  'apps/daemon/dataplane/src/identity_signer.rs',
  'packages/merkur-client/src/session.rs',
  'packages/merkur-client/src/session/direct.rs',
  'packages/merkur-client/src/renewal.rs',
  'packages/merkur-codec/src/link.rs',
  'packages/merkur-codec/src/link_up.rs',
  'packages/shared/src/user-authorization.ts',
  'packages/merkur-client-native/src/driver.rs',
  'apps/web/src/auth/browser-delegation.ts',
  'apps/web/src/auth/box-link.ts',
  'apps/web/src/auth/daemon-link-workflow.ts',
  'apps/daemon/src/cli/link.ts',
  'apps/web/src/app/connections.ts',
  'apps/web/src/app/box-deliveries.ts',
  'apps/web/src/app/secrets-index.ts',
  'apps/web/src/app/secret-profiles.ts',
  'apps/server/src/services/secret-deliveries.ts',
  'apps/server/src/services/daemon-secrets-store.ts',
  'apps/daemon/src/services/daemon-secrets.ts',
  'apps/daemon/dataplane/src/identity_cli.rs',
  'apps/daemon/src/cli/identity-seal.ts',
];

export const NOTES_REF = 'refs/notes/security-review';
const DIGEST_LINE = /^Security-Review-Diff: sha256:([0-9a-f]{64})$/m;

/**
 * Every option a user's Git config or environment could otherwise choose. Full blob ids, because
 * Git abbreviates them by how many objects a clone holds; no external diff or textconv, whose
 * output would stand in for the diff, and empty output would read as no change at all.
 */
const DIFF_FORM = [
  '--binary',
  '--full-index',
  '--no-ext-diff',
  '--no-textconv',
  '--no-color',
  '--no-renames',
  '--src-prefix=a/',
  '--dst-prefix=b/',
  '--unified=3',
] as const;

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

/** The staged diff over the paths `HEAD` lists and those the staged copy of this file lists. */
async function stagedDiff(cwd: string): Promise<string> {
  const head = (
    await git(['rev-parse', '--verify', '--quiet', 'HEAD'], cwd).catch(() => '')
  ).trim();
  const staged = await git(['ls-files', '--', LIST_FILE], cwd);
  const paths = union(
    head === '' ? [] : await pathsAt(head, cwd),
    staged.trim() === '' ? [] : listedPaths(await git(['show', `:${LIST_FILE}`], cwd)),
  );
  if (paths.length === 0) return '';
  return git(['diff', '--cached', ...DIFF_FORM, '--', ...paths], cwd);
}

function union(first: readonly string[], second: readonly string[]): string[] {
  return [...new Set([...first, ...second])];
}

/** The paths `commit` is judged by: its first parent's and its own. */
async function judgedPaths(commit: string, cwd: string): Promise<readonly string[]> {
  const parents = (await git(['rev-list', '--parents', '-n', '1', commit], cwd)).trim().split(' ');
  const parent = parents[1];
  return union(parent === undefined ? [] : await pathsAt(parent, cwd), await pathsAt(commit, cwd));
}

async function commitDiff(commit: string, paths: readonly string[], cwd: string): Promise<string> {
  if (paths.length === 0) return '';
  const parents = (await git(['rev-list', '--parents', '-n', '1', commit], cwd)).trim().split(' ');
  // A merge is reviewed against its first parent: what it brings onto the branch.
  const base = parents[1] ?? '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
  return git(['diff', ...DIFF_FORM, base, commit, '--', ...paths], cwd);
}

/** Wire fact: this file, whose list at a commit is the gate that commit was made under. */
const LIST_FILE = 'scripts/security-review.ts';
const LIST_OPENS = 'export const SECURITY_REVIEW_PATHS: readonly string[] = [';

/** The paths a copy of this file lists, one quoted entry a line. A line of the list that is no
 * entry, comment or blank is refused, so no entry written another way drops out of review. */
export function listedPaths(source: string): string[] {
  const start = source.indexOf(LIST_OPENS);
  const end = source.indexOf('\n];', start);
  if (start < 0 || end < 0) throw new Error(`${LIST_FILE} holds no review path list`);
  const paths: string[] = [];
  for (const line of source.slice(start + LIST_OPENS.length, end).split('\n')) {
    const entry = /^ {2}'([^']+)',$/.exec(line)?.[1];
    if (entry !== undefined) paths.push(entry);
    else if (line.trim() !== '' && !line.trim().startsWith('//')) {
      throw new Error(`${LIST_FILE}: a review path list line that is no entry: ${line}`);
    }
  }
  return paths;
}

/** The review paths as `commit` lists them; none before the gate existed. */
async function pathsAt(commit: string, cwd: string): Promise<readonly string[]> {
  const listed = await git(['ls-tree', '--name-only', commit, '--', LIST_FILE], cwd);
  if (listed.trim() === '') return [];
  return listedPaths(await git(['show', `${commit}:${LIST_FILE}`], cwd));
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
  const diff = await commitDiff('HEAD', await judgedPaths('HEAD', cwd), cwd);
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
    const diff = await commitDiff(commit, await judgedPaths(commit, cwd), cwd);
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
