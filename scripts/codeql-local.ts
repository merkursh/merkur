/**
 * The JavaScript and Actions analyses `.github/workflows/codeql.yml` runs on `main`, run here over
 * what a range of commits changes, before a push:
 *
 *   bun run setup:codeql                  install the CLI bundle the workflow's pinned
 *                                         codeql-action installs
 *   bun run check:codeql <base> <commit>  analyze the JavaScript and TypeScript <commit> changes
 *                                         since <base>, and every workflow and composite action
 *                                         when it changes one; any finding <base> lacks fails
 *
 * `bun run preflight` runs it over what `origin/main` lacks. Each analysis is the workflow's: the bundle its pinned
 * action names, the suite the workflow names for the language, and for JavaScript Merkur's
 * models, which `database create` reads from `.github/codeql/extensions` under the code-scanning
 * config, whose `paths-ignore` also applies. Only the changed JavaScript and TypeScript are
 * extracted, so a flow that runs through another file is the workflow's to find.
 *
 * A finding fails when the range introduces it, as on a pull request: the same files are analyzed
 * at <base> once <commit> has findings, and one that is there too, by the fingerprint code scanning
 * tracks an alert with, is an open alert the change did not write.
 */
import { createReadStream, existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { Schema } from 'effect';

import { runTestProcess } from './test-process';

// The checkout it runs in, so preflight's analyses take a commit's own settings and models.
const root = process.cwd();
const workflow = path.join(root, '.github/workflows/codeql.yml');
const config = path.join(root, '.github/codeql/codeql-config.yml');
// Each suite as the workflow's matrix names it; CodeQL resolves a path from the repository root.
const javascriptSuite = './tools/codeql/javascript/src/merkur-javascript.qls';
const javascriptModels = path.join(root, 'tools/codeql/javascript/models');
const actionsSuite = 'security-extended';
const SOURCES = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const WORKFLOWS = /^\.github\/(?:workflows|actions)\/.+\.ya?ml$/;

/** The codeql-action commit the workflow pins; its bundle is the one installed here. */
async function actionCommit(): Promise<string> {
  const match = (await readFile(workflow, 'utf8')).match(
    /github\/codeql-action\/init@([0-9a-f]{40})/,
  );
  if (match?.[1] === undefined) throw new Error(`${workflow} pins no codeql-action commit`);
  return match[1];
}

/** Where the bundle for `commit` lives: one directory per pinned action commit. */
function installation(commit: string): string {
  const cache =
    process.platform === 'darwin'
      ? path.join(homedir(), 'Library/Caches')
      : (process.env.XDG_CACHE_HOME ?? path.join(homedir(), '.cache'));
  return path.join(cache, 'merkur-codeql', commit);
}

function bundleAsset(): string {
  if (process.platform === 'darwin') return 'codeql-bundle-osx64.tar.gz';
  if (process.platform === 'linux' && process.arch === 'x64') return 'codeql-bundle-linux64.tar.gz';
  if (process.platform === 'linux' && process.arch === 'arm64')
    return 'codeql-bundle-linux-arm64.tar.gz';
  throw new Error(`no CodeQL bundle for ${process.platform} ${process.arch}`);
}

async function run(command: string[], cwd = root): Promise<string> {
  const { exitCode, stdout, stderr } = await runTestProcess(command, { cwd });
  if (exitCode !== 0) throw new Error(`${command.join(' ')} failed (${exitCode}):\n${stderr}`);
  return stdout;
}

const Defaults = Schema.Struct({ bundleVersion: Schema.String, cliVersion: Schema.String });
const Release = Schema.Struct({
  assets: Schema.Array(
    Schema.Struct({ name: Schema.String, digest: Schema.NullOr(Schema.String) }),
  ),
});

async function setup(): Promise<void> {
  const commit = await actionCommit();
  const target = installation(commit);
  const defaults = Schema.decodeUnknownSync(Defaults)(
    JSON.parse(
      await run([
        'curl',
        '-fsSL',
        `https://raw.githubusercontent.com/github/codeql-action/${commit}/src/defaults.json`,
      ]),
    ),
  );
  const { bundleVersion, cliVersion } = defaults;
  if (!/^codeql-bundle-v\d+\.\d+\.\d+$/.test(bundleVersion) || !/^\d+\.\d+\.\d+$/.test(cliVersion))
    throw new Error(`codeql-action ${commit} names no bundle release`);
  const asset = bundleAsset();
  const release = Schema.decodeUnknownSync(Release)(
    JSON.parse(
      await run([
        'curl',
        '-fsSL',
        `https://api.github.com/repos/github/codeql-action/releases/tags/${bundleVersion}`,
      ]),
    ),
  );
  const digest = release.assets.find(({ name }) => name === asset)?.digest;
  if (digest === undefined || digest === null || !/^sha256:[0-9a-f]{64}$/.test(digest))
    throw new Error(`${bundleVersion} publishes no SHA-256 for ${asset}`);
  const scratch = await mkdtemp(path.join(tmpdir(), 'merkur-codeql-setup-'));
  try {
    const archive = path.join(scratch, asset);
    process.stdout.write(`downloading ${bundleVersion} ${asset}\n`);
    await run([
      'curl',
      '-fsSL',
      '-o',
      archive,
      `https://github.com/github/codeql-action/releases/download/${bundleVersion}/${asset}`,
    ]);
    const hasher = new Bun.CryptoHasher('sha256');
    for await (const chunk of createReadStream(archive)) hasher.update(chunk);
    if (`sha256:${hasher.digest('hex')}` !== digest)
      throw new Error(`${asset} does not match the release's ${digest}`);
    await rm(target, { recursive: true, force: true });
    await mkdir(target, { recursive: true });
    await run(['tar', '-xzf', archive, '-C', target]);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  const version = await run([path.join(target, 'codeql/codeql'), 'version', '--format=terse']);
  if (version.trim() !== cliVersion)
    throw new Error(`installed CodeQL ${version.trim()}, not ${cliVersion}`);
  process.stdout.write(`CodeQL ${cliVersion} for codeql-action ${commit} in ${target}\n`);
}

const Config = Schema.Struct({ 'paths-ignore': Schema.optional(Schema.Array(Schema.String)) });
const Sarif = Schema.Struct({
  runs: Schema.Array(
    Schema.Struct({
      results: Schema.Array(
        Schema.Struct({
          ruleId: Schema.String,
          message: Schema.Struct({ text: Schema.String }),
          partialFingerprints: Schema.Struct({ primaryLocationLineHash: Schema.String }),
          // Present when a `// codeql[<id>]` comment answers the result (js/alert-suppression).
          suppressions: Schema.optional(Schema.Array(Schema.Unknown)),
          locations: Schema.Array(
            Schema.Struct({
              physicalLocation: Schema.Struct({
                artifactLocation: Schema.Struct({ uri: Schema.String }),
                region: Schema.Struct({ startLine: Schema.Number }),
              }),
            }),
          ),
        }),
      ),
    }),
  ),
});

/** The files `commit` changes since `base` and all it holds, less what code scanning ignores. */
async function filesOf(
  base: string,
  commit: string,
): Promise<{ changed: string[]; held: string[] }> {
  const ignored = (
    Schema.decodeUnknownSync(Config)(Bun.YAML.parse(await readFile(config, 'utf8')))[
      'paths-ignore'
    ] ?? []
  ).map((pattern) => new Bun.Glob(pattern.endsWith('/**') ? pattern : `${pattern}{,/**}`));
  const kept = (output: string) =>
    output.split('\0').filter((file) => file !== '' && !ignored.some((glob) => glob.match(file)));
  return {
    changed: kept(
      await run(['git', 'diff', '--name-only', '--diff-filter=ACMR', '-z', base, commit]),
    ),
    held: kept(await run(['git', 'ls-tree', '-r', '--name-only', '-z', commit])),
  };
}

interface Finding {
  /** The rule, the file and the hash of the lines it names, which other edits leave as they are. */
  readonly identity: string;
  readonly report: string;
}

/**
 * One language's analysis of `files` as `commit` holds them, driven as the workflow's action
 * drives it: the code-scanning config with the job's suite written into it, which is everything
 * the analysis then runs, and the language's models where the workflow installs them. A suite
 * the CLI resolves differently from a named one, or leaves queries out of, does so here too.
 */
async function analyze(
  codeql: string,
  commit: string,
  language: string,
  files: readonly string[],
  suite: string,
  models: string | undefined,
): Promise<Finding[]> {
  const scratch = await mkdtemp(path.join(tmpdir(), `merkur-codeql-${language}-`));
  try {
    const source = path.join(scratch, 'src');
    for (const file of files) {
      await mkdir(path.dirname(path.join(source, file)), { recursive: true });
      await writeFile(path.join(source, file), await run(['git', 'show', `${commit}:${file}`]));
    }
    // Where the workflow puts its one language's model pack, which `database create` stores.
    if (models !== undefined)
      await cp(models, path.join(source, '.github/codeql/extensions/models'), { recursive: true });
    const base = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(
      Bun.YAML.parse(await readFile(config, 'utf8')),
    );
    const augmented = path.join(scratch, 'config.json');
    await writeFile(augmented, JSON.stringify({ ...base, queries: [{ uses: suite }] }));
    const database = path.join(scratch, 'db');
    await run([
      codeql,
      'database',
      'create',
      database,
      `--language=${language}`,
      `--source-root=${source}`,
      `--codescanning-config=${augmented}`,
    ]);
    const sarif = path.join(scratch, 'results.sarif');
    await run([
      codeql,
      'database',
      'analyze',
      database,
      '--format=sarif-latest',
      `--output=${sarif}`,
    ]);
    return Schema.decodeUnknownSync(Sarif)(JSON.parse(await readFile(sarif, 'utf8')))
      .runs.flatMap(({ results }) => results)
      .filter(({ suppressions }) => suppressions === undefined || suppressions.length === 0)
      .map(({ ruleId, message, locations, partialFingerprints }) => {
        const where = locations[0]?.physicalLocation;
        const file = where?.artifactLocation.uri;
        return {
          identity: `${ruleId} ${file} ${partialFingerprints.primaryLocationLineHash}`,
          report: `${file}:${where?.region.startLine} ${ruleId}: ${message.text}`,
        };
      });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** What `analysis` finds in `files` at `commit` and not at `base`, where each may not exist. */
async function introduced(
  base: string,
  commit: string,
  files: readonly string[],
  analysis: (commit: string, files: readonly string[]) => Promise<Finding[]>,
): Promise<string[]> {
  if (files.length === 0) return [];
  const findings = await analysis(commit, files);
  if (findings.length === 0) return [];
  const before = new Set(
    (await run(['git', 'ls-tree', '-r', '--name-only', '-z', base])).split('\0'),
  );
  const present = files.filter((file) => before.has(file));
  const known = new Set(
    present.length === 0 ? [] : (await analysis(base, present)).map(({ identity }) => identity),
  );
  return findings.flatMap(({ identity, report }) => (known.has(identity) ? [] : [report]));
}

async function check(base: string, commit: string): Promise<void> {
  const { changed, held } = await filesOf(base, commit);
  const sources = changed.filter((file) => SOURCES.test(file));
  // A workflow reads the actions and reusable workflows it names, so a change to one is analyzed
  // with every workflow and action the commit holds.
  const workflows = changed.some((file) => WORKFLOWS.test(file))
    ? held.filter((file) => WORKFLOWS.test(file))
    : [];
  if (sources.length === 0 && workflows.length === 0) return;
  const codeql = path.join(installation(await actionCommit()), 'codeql/codeql');
  if (!existsSync(codeql))
    throw new Error('CodeQL for the pinned codeql-action is missing: bun run setup:codeql');
  const findings = [
    ...(await introduced(base, commit, sources, (at, files) =>
      analyze(codeql, at, 'javascript', files, javascriptSuite, javascriptModels),
    )),
    ...(await introduced(base, commit, workflows, (at, files) =>
      analyze(codeql, at, 'actions', files, actionsSuite, undefined),
    )),
  ];
  if (findings.length > 0) {
    process.stdout.write(`check:codeql: FAIL, new to code scanning:\n${findings.join('\n')}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(
    `check:codeql: pass (${sources.length} changed sources, ${workflows.length} workflow files)\n`,
  );
}

const [mode, base, commit] = process.argv.slice(2);
if (mode === 'setup') await setup();
else if (mode === 'range' && base !== undefined && commit !== undefined) await check(base, commit);
else throw new Error('Usage: bun scripts/codeql-local.ts setup | range <base> <commit>');
