/**
 * Waits for CI's verdict on a pushed commit, and ends as soon as there is one.
 *
 *   bun run ci:watch            HEAD
 *   bun run ci:watch <commit>
 *
 * Red is the first job that fails, in CI or in any other workflow the push started: its failing
 * tests are printed and the command exits 1 while the other jobs are still running. Green is the
 * job `Linux required`, which every Linux job of CI feeds. The macOS jobs still count while the
 * Linux ones run, and `CI required`, which a release needs, waits for both; a macOS job GitHub
 * never found a runner for is named and is no failure, in CI or in a workflow beside it.
 *
 * A newer push to the branch cancels a run that has not finished. The commit's verdict is then
 * the newer run's, whose commit holds this one, and the watch moves to it.
 */

import { Schema } from 'effect';

import { failureExcerpt } from './test-log';
import { runTestProcess } from './test-process';

const CI_WORKFLOW = '.github/workflows/ci.yml';
export const LINUX_VERDICT = 'Linux required';
/** Jobs that only repeat the others' results. */
const AGGREGATES = new Set([LINUX_VERDICT, 'CI required']);
const FAILED = new Set(['failure', 'timed_out', 'startup_failure']);
const POLL_MS = 10_000;
/** Consecutive unanswered polls that end the watch: five minutes without GitHub. */
const UNANSWERED_POLLS = 30;

export const Run = Schema.Struct({
  id: Schema.Number,
  name: Schema.NullOr(Schema.String),
  path: Schema.String,
  event: Schema.String,
  head_sha: Schema.String,
  head_branch: Schema.NullOr(Schema.String),
  status: Schema.NullOr(Schema.String),
  conclusion: Schema.NullOr(Schema.String),
  html_url: Schema.String,
});
export type Run = typeof Run.Type;

export const Job = Schema.Struct({
  id: Schema.Number,
  name: Schema.String,
  status: Schema.String,
  conclusion: Schema.NullOr(Schema.String),
  runner_name: Schema.NullOr(Schema.String),
  labels: Schema.Array(Schema.String),
});
export type Job = typeof Job.Type;

const Runs = Schema.Struct({ workflow_runs: Schema.Array(Run) });
const Jobs = Schema.Struct({ jobs: Schema.Array(Job) });

export type Verdict =
  | { readonly kind: 'waiting'; readonly on: readonly string[] }
  | { readonly kind: 'red'; readonly jobs: readonly Job[]; readonly runs: readonly Run[] }
  | { readonly kind: 'green'; readonly notes: readonly string[] }
  | { readonly kind: 'cancelled' };

function onMacos(job: Job): boolean {
  return job.labels.some((label) => label.startsWith('macos'));
}

/** GitHub ends a job no runner took as cancelled, with no runner's name on it. */
function lostOnMacos(job: Job): boolean {
  return onMacos(job) && job.conclusion === 'cancelled' && (job.runner_name ?? '') === '';
}

function failed(conclusion: string | null): boolean {
  return conclusion !== null && FAILED.has(conclusion);
}

/** Whether a workflow beside CI failed, which its verdict needs the jobs of. */
function failedBeside(run: Run): boolean {
  return run.path !== CI_WORKFLOW && failed(run.conclusion);
}

/**
 * What the runs a push started say of the commit so far, from the jobs of its CI run and of each
 * failed workflow beside it (`besideJobs`, by run).
 */
export function verdictOf(
  runs: readonly Run[],
  ciJobs: readonly Job[],
  besideJobs: ReadonlyMap<number, readonly Job[]> = new Map(),
): Verdict {
  const ci = runs.find((run) => run.path === CI_WORKFLOW);
  const others = runs.filter((run) => run !== ci);
  // GitHub calls a run failed when all that befell it is a job no runner took.
  const lostBeside = others.filter(failedBeside).flatMap((run) => {
    const ended = (besideJobs.get(run.id) ?? []).filter(
      (job) => job.conclusion !== 'success' && job.conclusion !== 'skipped',
    );
    return ended.length > 0 && ended.every(lostOnMacos) ? [run] : [];
  });
  const jobs = ciJobs.filter((job) => !AGGREGATES.has(job.name));
  const red = {
    jobs: jobs.filter((job) => failed(job.conclusion)),
    runs: others.filter((run) => failedBeside(run) && !lostBeside.includes(run)),
  };
  if (red.jobs.length > 0 || red.runs.length > 0) return { kind: 'red', ...red };
  const linux = ciJobs.find((job) => job.name === LINUX_VERDICT);
  const waiting = jobs.filter((job) => job.status !== 'completed' && !onMacos(job));
  // The verdict job cannot need one that only a push runs (`security-review`), so that one is
  // waited for here.
  if (linux?.conclusion === 'success' && waiting.length === 0) {
    const lost = [
      ...jobs.flatMap((job) => (lostOnMacos(job) ? [job.name] : [])),
      ...lostBeside.map((run) => run.name ?? run.path),
    ];
    const running = [
      ...jobs.flatMap((job) => (job.status === 'completed' ? [] : [job.name])),
      ...others.flatMap((run) => (run.status === 'completed' ? [] : [run.name ?? run.path])),
    ];
    return {
      kind: 'green',
      notes: [
        ...lost.map((name) => `${name}: GitHub had no runner for it`),
        ...(running.length > 0 ? [`still running: ${running.join(', ')}`] : []),
      ],
    };
  }
  if (ci?.conclusion === 'cancelled') return { kind: 'cancelled' };
  // No job failed, yet the run ended without the verdict: a job it needs was cancelled by itself.
  if (failed(linux?.conclusion ?? null) || ci?.status === 'completed')
    return {
      kind: 'red',
      jobs: jobs.filter((job) => !onMacos(job) && job.conclusion === 'cancelled'),
      runs: ci === undefined ? [] : [ci],
    };
  return { kind: 'waiting', on: waiting.map((job) => job.name).sort() };
}

async function output(command: readonly string[]): Promise<string> {
  const { exitCode, stdout, stderr } = await runTestProcess(command);
  if (exitCode !== 0)
    throw new Error(`${command.slice(0, 3).join(' ')} failed (${exitCode}): ${stderr}`);
  return stdout;
}

async function isAncestor(commit: string, of: string): Promise<boolean> {
  return (await runTestProcess(['git', 'merge-base', '--is-ancestor', commit, of])).exitCode === 0;
}

const api = (path: string) => output(['gh', 'api', `repos/{owner}/{repo}/${path}`]);

/** The newest run of each workflow a push or a pull request started for `commit`. */
async function runsOf(commit: string): Promise<Run[]> {
  const listed = Schema.decodeUnknownSync(Runs)(
    JSON.parse(await api(`actions/runs?head_sha=${commit}&per_page=100`)),
  ).workflow_runs.filter((run) => run.event === 'push' || run.event === 'pull_request');
  const newest = new Map<string, Run>();
  for (const run of listed) {
    const known = newest.get(run.path);
    if (known === undefined || known.id < run.id) newest.set(run.path, run);
  }
  return [...newest.values()];
}

async function jobsOf(run: Run): Promise<readonly Job[]> {
  return Schema.decodeUnknownSync(Jobs)(
    JSON.parse(await api(`actions/runs/${run.id}/jobs?per_page=100`)),
  ).jobs;
}

/** The commit of the newest CI run on `run`'s branch whose history holds `run`'s commit. */
async function successorOf(run: Run): Promise<string | undefined> {
  const listed = Schema.decodeUnknownSync(Runs)(
    JSON.parse(
      await api(`actions/workflows/ci.yml/runs?branch=${run.head_branch}&event=push&per_page=30`),
    ),
  ).workflow_runs.filter((candidate) => candidate.id > run.id);
  if (listed.length === 0) return undefined;
  await output(['git', 'fetch', '--quiet', '--no-tags', 'origin']);
  for (const candidate of listed.sort((a, b) => b.id - a.id))
    if (await isAncestor(run.head_sha, candidate.head_sha)) return candidate.head_sha;
  return undefined;
}

const say = (line: string) => process.stdout.write(`${line}\n`);

async function reportFailures(jobs: readonly Job[], runs: readonly Run[]): Promise<void> {
  for (const run of runs) say(`FAIL ${run.name ?? run.path}: ${run.html_url}`);
  const inRuns = (await Promise.all(runs.map(jobsOf)))
    .flat()
    .filter((job) => failed(job.conclusion));
  for (const job of [...jobs, ...inRuns]) {
    say(`FAIL ${job.name}`);
    say(failureExcerpt(await api(`actions/jobs/${job.id}/logs`)));
  }
}

async function watch(requested: string): Promise<number> {
  let commit = (await output(['git', 'rev-parse', '--verify', `${requested}^{commit}`])).trim();
  await output(['git', 'fetch', '--quiet', '--no-tags', 'origin']);
  const holders = await output(['git', 'branch', '--remotes', '--contains', commit]);
  if (holders.trim() === '') throw new Error(`${commit.slice(0, 9)} is not pushed to origin`);
  let shown = '';
  let unanswered = 0;
  for (;;) {
    let verdict: Verdict;
    let ci: Run | undefined;
    try {
      const runs = await runsOf(commit);
      ci = runs.find((run) => run.path === CI_WORKFLOW);
      const beside = await Promise.all(
        runs.filter(failedBeside).map(async (run) => [run.id, await jobsOf(run)] as const),
      );
      verdict = verdictOf(runs, ci === undefined ? [] : await jobsOf(ci), new Map(beside));
      unanswered = 0;
    } catch (error) {
      unanswered += 1;
      if (unanswered === UNANSWERED_POLLS) throw error;
      say(
        `GitHub did not answer: ${error instanceof Error ? error.message.trim() : String(error)}`,
      );
      await Bun.sleep(POLL_MS);
      continue;
    }
    if (verdict.kind === 'red') {
      say(`RED ${commit.slice(0, 9)} ${ci?.html_url ?? ''}`);
      await reportFailures(verdict.jobs, verdict.runs);
      return 1;
    }
    if (verdict.kind === 'green') {
      say(`GREEN ${commit.slice(0, 9)} ${ci?.html_url ?? ''}`);
      for (const note of verdict.notes) say(`  ${note}`);
      return 0;
    }
    if (verdict.kind === 'cancelled' && ci !== undefined) {
      const successor = await successorOf(ci);
      if (successor === undefined) {
        say(`CANCELLED ${commit.slice(0, 9)}, and no newer run holds it: ${ci.html_url}`);
        return 1;
      }
      say(`${commit.slice(0, 9)} was superseded; watching ${successor.slice(0, 9)}`);
      commit = successor;
      continue;
    }
    const state = verdict.kind === 'waiting' ? verdict.on.join(', ') : '';
    if (state !== shown) say(state === '' ? 'waiting for CI to start' : `running: ${state}`);
    shown = state;
    await Bun.sleep(POLL_MS);
  }
}

if (import.meta.main) {
  const [commit = 'HEAD', ...rest] = process.argv.slice(2);
  if (rest.length > 0) throw new Error('usage: bun run ci:watch [<commit>]');
  try {
    process.exit(await watch(commit));
  } catch (error) {
    process.stderr.write(`ci:watch: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  }
}
