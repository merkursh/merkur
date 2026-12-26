import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

/**
 * Keeps the Tamarin theories in `tools/tamarin` proved, and in step with the code they model.
 *
 * `tools/tamarin/proofs.json` records, for each theory: the SHA-256 of the bytes Tamarin proved,
 * every lemma with its quantifier, proof model and verdict, and the SHA-256 of the code that
 * theory follows (`THEORIES`) with its basis: `proof` when a proof run of a changed theory
 * recorded it, or the reason a confirmation gave.
 *
 * - `check [--staged]` (`.githooks/pre-commit` with `--staged`, CI without): refuses a theory
 *   that differs from the one proved, a lemma without a verified proof, followed code that
 *   changed since its theory was last proved or confirmed, a malformed theory, and README
 *   verdict cells that disagree with the record.
 * - `prove [theory...]`: proves every lemma of the theories as staged (default: those that
 *   differ from the record) with the pinned Tamarin and Maude, on a private copy of the staged
 *   bytes, and records only if every lemma verified.
 * - `verify [--shard i/n] [--report file]` (CI): proves the committed theories' lemmas again (one
 *   share of them with `--shard`) and fails unless every one verifies with its recorded
 *   quantifier; `--report` lists each lemma verified, one `theory lemma` per line.
 * - `covered <dir>` (CI): the reports in `dir` together name exactly the record's lemmas, so
 *   no share was left out.
 * - `confirm <reason>`: records the staged followed code as current for every theory whose
 *   followed code changed, without a proof run. The theories must match their proofs; the
 *   reason says why the change leaves the modelled protocol as it was.
 * - `pins`: the pinned prover downloads, one `url sha256 file` per line.
 *
 * A lemma preceded by `// tamarin-prove: -D=EXEC_MIN` is an exists-trace witness proved on the
 * sub-model, whose `#ifdef EXEC_MIN` branches are empty: it only removes rules, so its trace
 * is a trace of the full theory.
 */

export const PINS = {
  tamarin: {
    version: '1.12.0',
    url: 'https://github.com/tamarin-prover/tamarin-prover/releases/download/1.12.0/tamarin-prover-1.12.0-linux64-ubuntu.tar.gz',
    sha256: '201be06f469e47cff554df6ca93db8366fc2c69d70c61fcbd1370a1074b469c6',
    file: 'tamarin.tar.gz',
  },
  maude: {
    version: '3.5.1',
    url: 'https://github.com/maude-lang/Maude/releases/download/Maude3.5.1/Maude-3.5.1-linux-x86_64.zip',
    sha256: '72ed1ca87e3b3d0dfc6ee1436baf154bf04c45ff97d521bec040c5e8dfc8f92c',
    file: 'maude.zip',
  },
} as const;

const DIR = 'tools/tamarin';
const RECORD = `${DIR}/proofs.json`;
const README = `${DIR}/README.md`;
const SCRIPT = 'scripts/tamarin.ts';

/**
 * Each theory and the code and spec it models: every file its abstractions cite and every file
 * holding a message, derivation, MAC or receiver check of the protocol it states.
 */
export const THEORIES = new Map([
  [
    'merkur_session.spthy',
    [
      'apps/daemon/dataplane/src/auth.rs',
      'apps/daemon/dataplane/src/identity_signer.rs',
      'apps/daemon/dataplane/src/lib.rs',
      'apps/daemon/dataplane/src/session/auth_flow.rs',
      'apps/daemon/dataplane/src/session/authorization_epoch.rs',
      'apps/web/src/auth/browser-delegation.ts',
      'docs/session-wire-spec.md',
      'packages/merkur-authorization/src/canonical.rs',
      'packages/merkur-authorization/src/lib.rs',
      'packages/merkur-authorization/src/records.rs',
      'packages/merkur-authorization/src/session_capability.rs',
      'packages/e2e-wasm/src/client_session.rs',
      'packages/merkur-client/src/auth.rs',
      'packages/merkur-client/src/renewal.rs',
      'packages/merkur-client/src/session.rs',
      'packages/merkur-client-native/src/driver.rs',
      'packages/merkur-e2e/src/hybrid.rs',
      'packages/merkur-e2e/src/identity.rs',
      'packages/merkur-e2e/src/lib.rs',
      'packages/merkur-e2e/src/renewal.rs',
      'packages/shared/src/user-authorization.ts',
    ],
  ],
  [
    'merkur_rebind.spthy',
    [
      'apps/daemon/dataplane/src/lib.rs',
      'apps/daemon/dataplane/src/session/auth_flow.rs',
      'apps/daemon/dataplane/src/session/rebind_flow.rs',
      'apps/daemon/dataplane/src/session/reconcile_flow.rs',
      'apps/daemon/dataplane/src/session/wt_upgrade_flow.rs',
      'docs/session-wire-spec.md',
      'packages/merkur-client/src/rebind.rs',
      'packages/merkur-client/src/session.rs',
      'packages/merkur-client/src/session/direct.rs',
      'packages/merkur-e2e/src/lib.rs',
      'packages/merkur-e2e/src/rebind.rs',
      'packages/merkur-e2e/src/rebind_commit.rs',
      'packages/merkur-e2e/src/rebind_keeper.rs',
    ],
  ],
  [
    'merkur_record.spthy',
    [
      'apps/daemon/dataplane/src/connection.rs',
      'apps/daemon/dataplane/src/display/recv.rs',
      'apps/daemon/dataplane/src/lib.rs',
      'docs/session-wire-spec.md',
      'packages/merkur-client/src/session.rs',
      'packages/merkur-codec/src/link.rs',
      'packages/merkur-codec/src/link_up.rs',
      'packages/merkur-e2e/src/lib.rs',
    ],
  ],
  [
    'merkur_box_link.spthy',
    [
      'apps/daemon/src/cli/link.ts',
      'apps/web/src/auth/box-link.ts',
      'apps/web/src/auth/daemon-link-workflow.ts',
      'packages/e2e-wasm/src/lib.rs',
      'packages/merkur-authorization/src/link.rs',
      'packages/merkur-e2e/src/box_link.rs',
      'packages/merkur-e2e/src/connector_channel.rs',
      'packages/shared/src/user-authorization.ts',
    ],
  ],
  [
    'merkur_connector_channel.spthy',
    [
      'apps/web/src/app/connections.ts',
      'apps/web/src/auth/box-link.ts',
      'packages/e2e-wasm/src/lib.rs',
      'packages/merkur-e2e/src/box_link.rs',
      'packages/merkur-e2e/src/connector_channel.rs',
    ],
  ],
  [
    'merkur_secret_delivery.spthy',
    [
      'apps/daemon/dataplane/src/identity_cli.rs',
      'apps/daemon/src/cli/identity-seal.ts',
      'apps/daemon/src/services/daemon-secrets.ts',
      'apps/web/src/app/box-deliveries.ts',
      'apps/web/src/app/secret-profiles.ts',
      'apps/web/src/app/secrets-index.ts',
      'packages/e2e-wasm/src/authorization.rs',
      'packages/merkur-e2e/src/secret_delivery.rs',
      'packages/shared/src/user-authorization.ts',
    ],
  ],
]);

export const FOLLOWED = [...new Set([...THEORIES.values()].flat())].sort();

export type Kind = 'all-traces' | 'exists-trace';

export interface Lemma {
  readonly name: string;
  readonly kind: Kind;
  readonly execMin: boolean;
  /** The theory carries its proof, which Tamarin checks step by step instead of searching. */
  readonly stored: boolean;
}

export interface Proof extends Lemma {
  readonly steps: number;
  readonly seconds: number;
}

export interface Followed {
  readonly sha256: string;
  /** `proof`, or the reason a confirmation gave. */
  readonly basis: string;
}

export interface TheoryRecord {
  readonly sha256: string;
  readonly lemmas: readonly Proof[];
  readonly followed: Followed;
}

export interface ProofRecord {
  readonly tamarin: string;
  readonly maude: string;
  readonly theories: Readonly<Record<string, TheoryRecord>>;
}

const MARKER = /^\s*\/\/\s*tamarin-prove:\s*(.*)$/;

/** One line with its comments removed, and whether a block comment is still open after it. */
function uncomment(raw: string, open: boolean) {
  let text = '';
  let rest = raw;
  let block = open;
  while (rest.length > 0) {
    if (block) {
      const end = rest.indexOf('*/');
      block = end === -1;
      rest = block ? '' : rest.slice(end + 2);
      continue;
    }
    const start = rest.indexOf('/*');
    const comment = rest.indexOf('//');
    if (comment !== -1 && (start === -1 || comment < start)) {
      return { text: text + rest.slice(0, comment), open: false };
    }
    if (start === -1) return { text: text + rest, open: false };
    text += rest.slice(0, start);
    block = true;
    rest = rest.slice(start + 2);
  }
  return { text, open: block };
}

type Branch = 'none' | 'then' | 'else';

// A preprocessor line, not a formula's `#i` timepoint continuing onto a new line.
const DIRECTIVE = /^#(ifdef|ifndef|if|else|elif|endif|define|include)\b\s*(.*)$/;

/** The branch a preprocessor line leads to, or null when the gate does not allow it. */
function nextBranch(word: string, argument: string, branch: Branch): Branch | null {
  if (word === 'ifdef' && argument === 'EXEC_MIN' && branch === 'none') return 'then';
  if (word === 'else' && branch === 'then') return 'else';
  if (word === 'endif' && branch !== 'none') return 'none';
  return null;
}

/**
 * Collects lemma headers line by line: the name, the marker above it, the quantifier, and
 * whether a stored proof (`simplify` or `induction` right after the formula) follows.
 */
class LemmaReader {
  readonly lemmas: Lemma[] = [];
  readonly problems: string[] = [];
  private marked: number | null = null;
  private pending: { name: string; execMin: boolean; head: string } | null = null;
  /** Inside a formula whose closing quote has not come yet. */
  private formula = false;
  /** The formula just closed: the next line says whether a proof is stored. */
  private formulaClosed = false;

  mark(index: number, value: string): void {
    if (value.trim() !== '-D=EXEC_MIN')
      this.problems.push(`line ${index + 1}: unknown marker ${value}`);
    this.marked = index;
  }

  /** A line of theory text, comments removed and not blank. */
  line(text: string, index: number): void {
    if (this.formula) {
      this.formula = !text.includes('"');
      this.formulaClosed = !this.formula;
      return;
    }
    if (this.formulaClosed) this.storedProof(text);
    const head = /^lemma\s+(\w+)(.*)$/.exec(text);
    if (head?.[1] === undefined) {
      this.detached();
      this.extend(text);
      return;
    }
    this.close();
    const execMin = this.marked === index - 1;
    if (!execMin) this.detached();
    this.marked = null;
    this.pending = { name: head[1], execMin, head: '' };
    this.extend(head[2] ?? '');
  }

  finish(): void {
    this.close();
    this.detached();
    if (this.lemmas.length === 0) this.problems.push('no lemmas');
  }

  private detached(): void {
    if (this.marked !== null) {
      this.problems.push(`line ${this.marked + 1}: the marker must sit directly above a lemma`);
    }
    this.marked = null;
  }

  private storedProof(text: string): void {
    this.formulaClosed = false;
    const last = this.lemmas.at(-1);
    if (last !== undefined && /^(simplify|induction)\b/.test(text)) {
      this.lemmas[this.lemmas.length - 1] = { ...last, stored: true };
    }
  }

  /** Header text up to the formula's opening quote, which ends the header. */
  private extend(text: string): void {
    if (this.pending === null) return;
    const quote = text.indexOf('"');
    this.pending.head += quote === -1 ? text : text.slice(0, quote);
    if (quote === -1) return;
    this.close();
    this.formula = !text.slice(quote + 1).includes('"');
    this.formulaClosed = !this.formula;
  }

  private close(): void {
    const pending = this.pending;
    if (pending === null) return;
    const kind: Kind = /\bexists-trace\b/.test(pending.head) ? 'exists-trace' : 'all-traces';
    if (pending.execMin && kind !== 'exists-trace') {
      this.problems.push(`${pending.name}: -D=EXEC_MIN proves only an exists-trace witness`);
    }
    this.lemmas.push({ name: pending.name, kind, execMin: pending.execMin, stored: false });
    this.pending = null;
  }
}

/**
 * Every lemma of a theory in file order, with its quantifier and proof model, and everything
 * that makes the theory unfit to prove: a marker that is not `-D=EXEC_MIN` directly above an
 * exists-trace lemma, an `#ifdef` other than `EXEC_MIN`, an `EXEC_MIN` branch that adds
 * anything, nesting, and `#include`. Comments are ignored, so a commented-out lemma is none.
 */
export function parseTheory(theory: string) {
  const reader = new LemmaReader();
  let open = false;
  let branch: Branch = 'none';
  for (const [index, raw] of theory.split('\n').entries()) {
    const stripped = uncomment(raw, open);
    open = stripped.open;
    const text = stripped.text.trim();
    const marker = open ? null : MARKER.exec(raw);
    if (marker !== null && text === '') reader.mark(index, marker[1] ?? '');
    if (text === '') continue;
    const directive = DIRECTIVE.exec(text);
    if (directive !== null) {
      const next = nextBranch(directive[1] ?? '', directive[2] ?? '', branch);
      if (next === null) {
        reader.problems.push(
          `line ${index + 1}: only an unnested #ifdef EXEC_MIN / #else / #endif is allowed`,
        );
      } else branch = next;
      continue;
    }
    if (branch === 'then') {
      reader.problems.push(
        `line ${index + 1}: an #ifdef EXEC_MIN branch must be empty, so EXEC_MIN only removes`,
      );
    }
    reader.line(text, index);
  }
  reader.finish();
  if (branch !== 'none') reader.problems.push('an #ifdef EXEC_MIN is not closed');
  return { lemmas: reader.lemmas, problems: reader.problems };
}

export function sha256(content: string): string {
  return new Bun.CryptoHasher('sha256').update(content).digest('hex');
}

/** One digest over files: each path with its content's digest, in path order. */
export function digestFiles(files: ReadonlyMap<string, string>, paths: readonly string[]): string {
  const lines = [...paths].sort().map((file) => `${file}\0${sha256(files.get(file) ?? '')}`);
  return sha256(`${lines.join('\n')}\n`);
}

/** Every Tamarin summary line: `  name (kind): verdict`. */
export function parseSummary(output: string): { name: string; kind: Kind; verdict: string }[] {
  const out: { name: string; kind: Kind; verdict: string }[] = [];
  for (const match of output.matchAll(/^ {2}(\w+) \((all-traces|exists-trace)\): (.+)$/gm)) {
    const [, name, kind, verdict] = match;
    if (name === undefined || verdict === undefined) continue;
    out.push({ name, kind: kind === 'exists-trace' ? 'exists-trace' : 'all-traces', verdict });
  }
  return out;
}

/**
 * What one proof run's output says about `lemma`: its steps, or why it is no proof. The run
 * must report every wellformedness check successful, list exactly the theory's lemmas with
 * their quantifiers, and verify this one.
 */
export function judge(output: string, lemma: Lemma, lemmas: readonly Lemma[]) {
  if (
    !/^\/\* All wellformedness checks were successful\. \*\/$/m.test(output) ||
    /wellformedness checks? failed/i.test(output)
  ) {
    return refused('wellformedness checks did not all succeed');
  }
  const summary = parseSummary(output);
  const listed = summary.map((entry) => `${entry.name}:${entry.kind}`).join(',');
  const expected = lemmas.map((entry) => `${entry.name}:${entry.kind}`).join(',');
  if (listed !== expected) return refused(`Tamarin lists the lemmas as ${listed || 'none'}`);
  const verdict = summary.find((entry) => entry.name === lemma.name)?.verdict ?? 'no verdict';
  const steps = /^verified \((\d+) steps?\)$/.exec(verdict.trim())?.[1];
  return steps === undefined ? refused(verdict) : { verified: true as const, steps: Number(steps) };
}

function refused(reason: string) {
  return { verified: false as const, reason };
}

function cells(proof: Proof): string {
  const model = [proof.execMin ? '`EXEC_MIN`' : '', proof.stored ? 'stored proof' : '']
    .filter((part) => part !== '')
    .join(', ');
  const kind = model === '' ? proof.kind : `${proof.kind}, ${model}`;
  return `| ${kind} | verified (${proof.steps} steps) | ${proof.seconds} s |`;
}

/**
 * The README with each theory table's last three cells (kind, verdict, time) taken from the
 * record. A table belongs to the theory its heading names; every lemma needs exactly one row.
 */
export function renderReadme(readme: string, record: ProofRecord): string {
  const names = [...THEORIES.keys()];
  const rows = new Map<string, Map<string, number>>();
  let theory: string | null = null;
  const lines = readme.split('\n');
  for (const [index, line] of lines.entries()) {
    if (/^#{2,3} /.test(line)) theory = names.find((name) => line.includes(name)) ?? null;
    const row = /^\| `(\w+)` \|/.exec(line);
    if (theory === null || row?.[1] === undefined) continue;
    const seen = rows.get(theory) ?? new Map<string, number>();
    if (seen.has(row[1])) throw new Error(`${README}: ${theory} lists ${row[1]} twice`);
    seen.set(row[1], index);
    rows.set(theory, seen);
  }
  for (const name of names) {
    const proofs = record.theories[name]?.lemmas ?? [];
    const seen = rows.get(name) ?? new Map<string, number>();
    const extra = [...seen.keys()].filter((lemma) => !proofs.some((p) => p.name === lemma));
    if (extra.length > 0) throw new Error(`${README}: ${name} has no lemma ${extra.join(', ')}`);
    for (const proof of proofs) {
      const index = seen.get(proof.name);
      if (index === undefined) throw new Error(`${README}: ${name} has no row for ${proof.name}`);
      const prefix = /^(.*)\|[^|]*\|[^|]*\|[^|]*\|$/.exec(lines[index] ?? '')?.[1];
      if (prefix === undefined) throw new Error(`${README}: the ${proof.name} row has no cells`);
      lines[index] = `${prefix}${cells(proof)}`;
    }
  }
  return lines.join('\n');
}

/** Source paths the README cites (`dir/file.rs`, with or without a line) that no theory follows. */
export function unfollowedCitations(readme: string): string[] {
  const start = readme.indexOf('\n## What is modelled');
  const end = readme.indexOf('\n## What is not modelled');
  const modelled = start === -1 ? '' : readme.slice(start, end === -1 ? undefined : end);
  const cited = new Set<string>();
  for (const match of modelled.matchAll(/(?<![\w./-])([\w.-]+(?:\/[\w.-]+)*\.(?:rs|ts))\b/g)) {
    if (match[1] !== undefined) cited.add(match[1]);
  }
  const follows = (file: string) =>
    FOLLOWED.some((path) => path === file || path.endsWith(`/${file}`));
  return [...cited].filter((file) => !follows(file)).sort();
}

export interface Snapshot {
  /** Every `.spthy` file in `tools/tamarin`, by file name. */
  readonly theories: ReadonlyMap<string, string>;
  readonly followed: ReadonlyMap<string, string>;
  readonly readme: string;
  readonly record: ProofRecord | null;
}

const PROVE = '`bun run tamarin:prove`';

/**
 * Everything wrong with a snapshot, each with the command that puts it right. Without
 * `followed` the followed code is not compared: the proofs alone.
 */
export function findings(snapshot: Snapshot, followed = true): string[] {
  const { record } = snapshot;
  const out: string[] = [];
  const names = [...THEORIES.keys()];
  const present = [...snapshot.theories.keys()].sort();
  if (present.join(',') !== [...names].sort().join(',')) {
    out.push(
      `${DIR} holds ${present.join(', ') || 'no theory'}; THEORIES in ${SCRIPT} names ${names.join(', ')}`,
    );
  }
  for (const name of names) {
    for (const problem of parseTheory(snapshot.theories.get(name) ?? '').problems) {
      out.push(`${DIR}/${name}: ${problem}`);
    }
  }
  const unfollowed = unfollowedCitations(snapshot.readme);
  if (unfollowed.length > 0) {
    out.push(
      `${README} cites code no theory follows (THEORIES in ${SCRIPT}): ${unfollowed.join(', ')}`,
    );
  }
  if (record === null) return [...out, `${RECORD} is missing: run ${PROVE}`];
  if (record.tamarin !== PINS.tamarin.version || record.maude !== PINS.maude.version) {
    out.push(
      `${RECORD} was proved with Tamarin ${record.tamarin} and Maude ${record.maude}, not the pinned ${PINS.tamarin.version} and ${PINS.maude.version}: run ${PROVE}`,
    );
  }
  const stale: string[] = [];
  for (const name of names) {
    const theory = snapshot.theories.get(name) ?? '';
    const proved = record.theories[name];
    if (proved === undefined || proved.sha256 !== sha256(theory)) {
      out.push(`${DIR}/${name} differs from the theory proved: run ${PROVE}`);
      continue;
    }
    const meta = (lemma: Lemma) => `${lemma.name}:${lemma.kind}:${lemma.execMin}:${lemma.stored}`;
    if (parseTheory(theory).lemmas.map(meta).join(',') !== proved.lemmas.map(meta).join(',')) {
      out.push(`${RECORD} does not list ${name}'s lemmas as the theory states them: run ${PROVE}`);
    }
    if (
      followed &&
      proved.followed.sha256 !== digestFiles(snapshot.followed, THEORIES.get(name) ?? [])
    ) {
      stale.push(name);
    }
  }
  if (stale.length > 0) {
    const files = [...new Set(stale.flatMap((name) => THEORIES.get(name) ?? []))].sort();
    out.push(
      [
        `The code ${stale.join(' and ')} models changed since it was last proved or confirmed:`,
        `  ${files.join('\n  ')}`,
        `Bring the theory in step and run ${PROVE}, or, if the change leaves the modelled`,
        'protocol as it was, run `bun run tamarin:confirm "<why>"`.',
      ].join('\n'),
    );
  }
  try {
    if (renderReadme(snapshot.readme, record) !== snapshot.readme) {
      out.push(`${README}'s verdict cells disagree with ${RECORD}: run ${PROVE}`);
    }
  } catch (error) {
    out.push(error instanceof Error ? error.message : String(error));
  }
  return out;
}

/** Which of `n` shares (0-based) each lemma falls in: heaviest first, onto the lightest share. */
export function shard(
  tasks: readonly { readonly key: string; readonly weight: number }[],
  n: number,
): Map<string, number> {
  const load = Array.from({ length: n }, () => 0);
  const out = new Map<string, number>();
  const order = [...tasks].sort((a, b) => b.weight - a.weight || a.key.localeCompare(b.key));
  for (const task of order) {
    const lightest = load.indexOf(Math.min(...load));
    out.set(task.key, lightest);
    load[lightest] = (load[lightest] ?? 0) + Math.max(task.weight, 1);
  }
  return out;
}

interface Ran {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

function run(
  command: string,
  args: readonly string[],
  cwd: string,
  timeoutSeconds = 0,
): Promise<Ran> {
  return new Promise((resolve, reject) => {
    // The theories are UTF-8; Tamarin reads them in the locale's encoding, POSIX on a bare runner.
    const env = { ...process.env, LC_ALL: 'C.UTF-8' };
    execFile(
      command,
      args,
      { cwd, env, maxBuffer: 1 << 28, encoding: 'utf8', timeout: timeoutSeconds * 1000 },
      (error, stdout, stderr) => {
        if (error !== null && error.code === 'ENOENT') {
          reject(new Error(`${command} is not on PATH`));
          return;
        }
        // An exit status, or 1 when a signal or the timeout ended the process.
        const exit = error === null ? 0 : Number(error.code ?? 1);
        const code = Number.isInteger(exit) ? exit : 1;
        resolve({ code, stdout, stderr });
      },
    );
  });
}

async function git(args: readonly string[], cwd: string): Promise<string> {
  const { code, stdout, stderr } = await run('git', args, cwd);
  if (code !== 0) throw new Error(`git ${args.join(' ')}: ${stderr}`);
  return stdout;
}

/** The working tree, or with `staged` the index: exactly what a commit carries. */
async function snapshot(cwd: string, staged: boolean): Promise<Snapshot> {
  const read = async (file: string): Promise<string | null> => {
    if (staged) {
      const { code, stdout } = await run('git', ['show', `:${file}`], cwd);
      return code === 0 ? stdout : null;
    }
    const absolute = path.join(cwd, file);
    return existsSync(absolute) ? await readFile(absolute, 'utf8') : null;
  };
  const listed = await git(
    staged
      ? ['ls-files', '--cached', DIR]
      : ['ls-files', '--cached', '--others', '--exclude-standard', DIR],
    cwd,
  );
  const theories = new Map<string, string>();
  for (const file of new Set(listed.split('\n').filter((entry) => entry.endsWith('.spthy')))) {
    const content = await read(file);
    if (content !== null) theories.set(path.posix.basename(file), content);
  }
  const followed = new Map<string, string>();
  for (const file of FOLLOWED) {
    const content = await read(file);
    if (content === null) {
      throw new Error(`${file} is gone: name what the theories follow now in THEORIES (${SCRIPT})`);
    }
    followed.set(file, content);
  }
  const recordText = await read(RECORD);
  return {
    theories,
    followed,
    readme: (await read(README)) ?? '',
    // SAFETY: only `writeRecord` writes the record, from a ProofRecord. A record edited into
    // another shape fails `findings`: a missing field throws or compares unequal, never passes.
    record: recordText === null ? null : (JSON.parse(recordText) as ProofRecord),
  };
}

async function versions(cwd: string): Promise<{ tamarin: string; maude: string }> {
  const { stdout, stderr } = await run('tamarin-prover', ['--version'], cwd);
  const out = `${stdout}${stderr}`;
  const tamarin = /^Tamarin version (\S+)$/m.exec(out)?.[1];
  const maude = /^Maude version (\S+)$/m.exec(out)?.[1];
  if (tamarin !== PINS.tamarin.version || maude !== PINS.maude.version) {
    throw new Error(
      `tamarin-prover reports Tamarin ${tamarin ?? '?'} and Maude ${maude ?? '?'}; the proofs pin ${PINS.tamarin.version} and ${PINS.maude.version}`,
    );
  }
  return { tamarin, maude };
}

interface Options {
  readonly jobs: number;
  readonly threads: number;
  readonly heap: number;
  readonly timeout: number;
  readonly shard: { readonly index: number; readonly count: number } | null;
  readonly report: string | null;
}

interface Task {
  readonly theory: string;
  readonly lemma: Lemma;
  readonly lemmas: readonly Lemma[];
  readonly order: number;
  readonly weight: number;
}

/**
 * Proves each task's lemma on a private copy of the theory bytes it was given, `jobs` at a
 * time, heaviest first. Returns the proofs in file order and every failure.
 */
async function proveTasks(
  copies: ReadonlyMap<string, string>,
  tasks: readonly Task[],
  options: Options,
): Promise<{ proofs: Map<string, Proof[]>; failures: string[] }> {
  const scratch = await mkdtemp(path.join(tmpdir(), 'tamarin-'));
  try {
    for (const [name, text] of copies) await writeFile(path.join(scratch, name), text);
    const queue = [...tasks].sort((a, b) => b.weight - a.weight);
    const results = new Map<Task, Proof>();
    const failures: string[] = [];
    const worker = async (): Promise<void> => {
      for (let task = queue.shift(); task !== undefined; task = queue.shift()) {
        const args = [
          task.theory,
          ...(task.lemma.execMin ? ['-D=EXEC_MIN'] : []),
          // A stored proof is checked as it stands; --prove would search on top of it.
          ...(task.lemma.stored ? [] : [`--prove=${task.lemma.name}`]),
          '--derivcheck-timeout=0',
          '+RTS',
          `-N${options.threads}`,
          `-M${options.heap}G`,
          '-RTS',
        ];
        const started = performance.now();
        const ran = await run('tamarin-prover', args, scratch, options.timeout);
        const seconds = Math.round((performance.now() - started) / 1000);
        const verdict =
          ran.code !== 0 && parseSummary(ran.stdout).length === 0
            ? refused(`no verdict (exit ${ran.code} after ${seconds} s)`)
            : judge(ran.stdout, task.lemma, task.lemmas);
        const label = `${task.theory} ${task.lemma.name}`;
        if (verdict.verified) {
          results.set(task, { ...task.lemma, steps: verdict.steps, seconds });
          process.stdout.write(
            `ok    ${label}: verified (${verdict.steps} steps) [${seconds} s]\n`,
          );
        } else {
          failures.push(`${label}: ${verdict.reason}`);
          process.stdout.write(`FAIL  ${label}: ${verdict.reason}\n`);
        }
      }
    };
    await Promise.all(Array.from({ length: options.jobs }, worker));
    const proofs = new Map<string, Proof[]>();
    for (const task of [...tasks].sort((a, b) => a.order - b.order)) {
      const proof = results.get(task);
      if (proof !== undefined) proofs.set(task.theory, [...(proofs.get(task.theory) ?? []), proof]);
    }
    return { proofs, failures };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

function tasksOf(
  theories: ReadonlyMap<string, string>,
  names: readonly string[],
  previous: ProofRecord | null,
): Task[] {
  const tasks: Task[] = [];
  for (const theory of names) {
    const { lemmas } = parseTheory(theories.get(theory) ?? '');
    const before = previous?.theories[theory]?.lemmas ?? [];
    for (const lemma of lemmas) {
      const weight = before.find((proof) => proof.name === lemma.name)?.seconds ?? 0;
      tasks.push({ theory, lemma, lemmas, order: tasks.length, weight });
    }
  }
  return tasks;
}

async function writeRecord(record: ProofRecord, cwd: string): Promise<void> {
  await writeFile(path.join(cwd, RECORD), `${JSON.stringify(record, null, 2)}\n`);
}

/** Refuses when a theory's staged bytes are not its working-tree bytes: prove what is staged. */
async function requireStaged(staged: Snapshot, cwd: string): Promise<void> {
  const tree = await snapshot(cwd, false);
  for (const name of [...THEORIES.keys()]) {
    if (tree.theories.get(name) !== staged.theories.get(name)) {
      throw new Error(`${DIR}/${name} has unstaged edits: stage it, then prove`);
    }
  }
}

async function prove(requested: readonly string[], options: Options, cwd: string): Promise<number> {
  const names = [...THEORIES.keys()];
  const unknown = requested.filter((name) => !names.includes(name));
  if (unknown.length > 0) throw new Error(`no theory ${unknown.join(', ')} in THEORIES`);
  const pinned = await versions(cwd);
  const current = await snapshot(cwd, true);
  await requireStaged(current, cwd);
  const structural = names.flatMap((name) =>
    parseTheory(current.theories.get(name) ?? '').problems.map((p) => `${DIR}/${name}: ${p}`),
  );
  const changed = names.filter(
    (name) => current.record?.theories[name]?.sha256 !== sha256(current.theories.get(name) ?? ''),
  );
  const chosen = requested.length > 0 ? requested : changed.length > 0 ? changed : names;
  const unproved = changed.filter((name) => !chosen.includes(name));
  if (unproved.length > 0) throw new Error(`${unproved.join(', ')} changed too: prove it as well`);
  if (structural.length > 0) {
    for (const problem of structural) process.stderr.write(`${problem}\n`);
    return 1;
  }
  const { proofs, failures } = await proveTasks(
    current.theories,
    tasksOf(current.theories, chosen, current.record),
    options,
  );
  if (failures.length > 0) {
    process.stderr.write(`${failures.length} lemma(s) without a proof; nothing recorded\n`);
    return 1;
  }
  const entries = names.flatMap((name) => {
    const kept = current.record?.theories[name];
    const lemmas = proofs.get(name);
    if (lemmas === undefined) return kept === undefined ? [] : [[name, kept] as const];
    // A proof run vouches for the followed code only when it proved a changed theory; an
    // unchanged theory proved again says nothing new about the code, which `confirm` covers.
    const followed =
      changed.includes(name) || kept?.followed === undefined
        ? { sha256: digestFiles(current.followed, THEORIES.get(name) ?? []), basis: 'proof' }
        : kept.followed;
    const theory = { sha256: sha256(current.theories.get(name) ?? ''), lemmas, followed };
    return [[name, theory] as const];
  });
  const record = { ...pinned, theories: Object.fromEntries(entries) } satisfies ProofRecord;
  await writeRecord(record, cwd);
  const readme = await readFile(path.join(cwd, README), 'utf8');
  await writeFile(path.join(cwd, README), renderReadme(readme, record));
  process.stdout.write(
    `every lemma of ${chosen.join(', ')} verified; ${RECORD} and ${README} updated\n`,
  );
  return 0;
}

async function verify(options: Options, cwd: string): Promise<number> {
  await versions(cwd);
  const current = await snapshot(cwd, false);
  // The record matches the theories lemma for lemma, so a run without failures reproduces it.
  const problems = findings(current, false);
  for (const problem of problems) process.stderr.write(`${problem}\n`);
  if (problems.length > 0) return 1;
  let tasks = tasksOf(current.theories, [...THEORIES.keys()], current.record);
  if (options.shard !== null) {
    const { index, count } = options.shard;
    const shares = shard(
      tasks.map((task) => ({ key: `${task.theory} ${task.lemma.name}`, weight: task.weight })),
      count,
    );
    tasks = tasks.filter((task) => shares.get(`${task.theory} ${task.lemma.name}`) === index - 1);
  }
  const { proofs, failures } = await proveTasks(current.theories, tasks, options);
  for (const failure of failures) process.stderr.write(`${failure}\n`);
  if (options.report !== null) {
    const lines = [...proofs].flatMap(([theory, list]) => list.map((p) => `${theory} ${p.name}`));
    await writeFile(options.report, lines.map((line) => `${line}\n`).join(''));
  }
  return failures.length === 0 ? 0 : 1;
}

/** The shares' reports together name exactly the record's lemmas, each once. */
async function covered(dir: string, cwd: string): Promise<number> {
  const current = await snapshot(cwd, false);
  const expected = Object.entries(current.record?.theories ?? {})
    .flatMap(([theory, record]) => record.lemmas.map((lemma) => `${theory} ${lemma.name}`))
    .sort();
  const reported: string[] = [];
  for (const file of await readdir(dir)) {
    const text = await readFile(path.join(dir, file), 'utf8');
    reported.push(...text.split('\n').filter((line) => line !== ''));
  }
  reported.sort();
  if (expected.length > 0 && reported.join('\n') === expected.join('\n')) return 0;
  process.stderr.write(
    `the shares verified ${reported.length} lemma(s); the record lists ${expected.length}\n`,
  );
  return 1;
}

async function confirm(reason: string, cwd: string): Promise<number> {
  if (reason.trim().split(/\s+/).length < 4) {
    throw new Error('Say why the change leaves the modelled protocol as it was.');
  }
  const current = await snapshot(cwd, true);
  // A confirmation vouches for the proofs on record, so they must be the staged theories' proofs.
  const stale = findings(current, false);
  if (stale.length > 0 || current.record === null) {
    for (const problem of stale) process.stderr.write(`${problem}\n`);
    return 1;
  }
  const confirmed: string[] = [];
  const entries = Object.entries(current.record.theories).map(([name, proved]) => {
    const digest = digestFiles(current.followed, THEORIES.get(name) ?? []);
    if (proved.followed.sha256 === digest) return [name, proved] as const;
    confirmed.push(name);
    return [name, { ...proved, followed: { sha256: digest, basis: reason.trim() } }] as const;
  });
  const theories = Object.fromEntries(entries);
  if (confirmed.length === 0) {
    process.stdout.write('the staged followed code is already on record; nothing to confirm\n');
    return 0;
  }
  await writeRecord({ ...current.record, theories }, cwd);
  process.stdout.write(`${RECORD}: ${confirmed.join(', ')} confirmed against the staged code\n`);
  return 0;
}

async function check(staged: boolean, cwd: string): Promise<number> {
  const problems = findings(await snapshot(cwd, staged));
  for (const problem of problems) process.stderr.write(`check:tamarin: ${problem}\n`);
  return problems.length === 0 ? 0 : 1;
}

function parseOptions(args: readonly string[]) {
  const value = (flag: string, fallback: number): number => {
    const at = args.indexOf(flag);
    const parsed = at === -1 ? fallback : Number(args[at + 1]);
    if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`${flag} takes a whole number`);
    return parsed;
  };
  const flags = new Set(['--jobs', '--threads', '--heap', '--timeout', '--shard', '--report']);
  const names = args.filter((arg, at) => !arg.startsWith('--') && !flags.has(args[at - 1] ?? ''));
  const shardAt = args.indexOf('--shard');
  let shardOption: Options['shard'] = null;
  if (shardAt !== -1) {
    const [index, count] = (args[shardAt + 1] ?? '').split('/').map(Number);
    if (
      !Number.isInteger(index) ||
      !Number.isInteger(count) ||
      index === undefined ||
      count === undefined ||
      index < 1 ||
      index > count
    ) {
      throw new Error('--shard takes i/n with 1 <= i <= n');
    }
    shardOption = { index, count };
  }
  return {
    names,
    options: {
      jobs: value('--jobs', 3),
      threads: value('--threads', 3),
      heap: value('--heap', 8),
      timeout: value('--timeout', 3600),
      shard: shardOption,
      report: args.includes('--report') ? (args[args.indexOf('--report') + 1] ?? null) : null,
    },
  };
}

if (import.meta.main) {
  const [mode, ...rest] = process.argv.slice(2);
  const cwd = (await git(['rev-parse', '--show-toplevel'], process.cwd())).trim();
  if (mode === 'check') process.exitCode = await check(rest.includes('--staged'), cwd);
  else if (mode === 'prove') {
    const parsed = parseOptions(rest);
    process.exitCode = await prove(parsed.names, parsed.options, cwd);
  } else if (mode === 'verify') process.exitCode = await verify(parseOptions(rest).options, cwd);
  else if (mode === 'confirm' && rest.length > 0) {
    process.exitCode = await confirm(rest.join(' '), cwd);
  } else if (mode === 'covered' && rest[0] !== undefined) {
    process.exitCode = await covered(rest[0], cwd);
  } else if (mode === 'pins') {
    for (const pin of Object.values(PINS)) {
      process.stdout.write(`${pin.url} ${pin.sha256} ${pin.file}\n`);
    }
  } else {
    throw new Error(
      'Usage: bun scripts/tamarin.ts check [--staged] | prove [theory...] [--jobs n] [--threads n] [--heap g] [--timeout s] | verify [--shard i/n] [...] | confirm <reason> | covered <dir> | pins',
    );
  }
}
