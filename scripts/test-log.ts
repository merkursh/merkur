/**
 * What failed, read out of a Bazel, Playwright or GitHub Actions log.
 *
 * A red run's log is tens of thousands of lines, nearly all of them progress and compiler notes.
 * `failureExcerpt` keeps each failing test's own output, so `ci:watch` and `preflight` print the
 * failure and nothing around it.
 */

const ESCAPE = String.fromCharCode(27);
const COLOUR = new RegExp(`${ESCAPE}\\[[0-9;]*[A-Za-z]`, 'g');
/** The time GitHub puts before every line of a job's log. */
const STAMP = /^\uFEFF?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d+Z ?/;
const TEST_OUTPUT = /^=+ Test output for (\/\/\S+?):?$/;
const RULE = /^=+$/;
/** Progress, GitHub's step markers and the cases that passed. */
const NOISE =
  /^(?:\[[\d,]+ \/ [\d,]+\]|Analyzing: |Computing main repo|Loading:|\s+currently loading:|INFO: |\(pass\)|test \S+ \.\.\. ok$|##\[(?:start-action|end-action|endgroup)|(?:Get|Hit|Ign):\d+ |Received \d+ of )/;
/** The command line GitHub prints as a step starts. */
const STEP = /^##\[group\]Run /;
const PLAYWRIGHT_FAILURE = /^\s{2}\d+\) .*\.e2e\.ts:\d+/;
const PLAYWRIGHT_SUMMARY = /^\s{2}\d+ (?:failed|flaky|skipped|passed|did not run)\b/;
const ERROR = /^(?:ERROR: |##\[error\])/;
/** The runner tidying up after the last step. */
const CLEANUP = 'Post job cleanup.';

const LINES_PER_FAILURE = 60;
const LINES_AFTER_ERROR = 20;

function plainLines(log: string): string[] {
  return log.split('\n').map((line) => line.replace(STAMP, '').replace(COLOUR, '').trimEnd());
}

/** The head and tail of a long failure: its first error and its summary. */
function clipped(lines: readonly string[]): string[] {
  if (lines.length <= LINES_PER_FAILURE) return [...lines];
  const half = LINES_PER_FAILURE / 2;
  return [
    ...lines.slice(0, half),
    `… ${lines.length - LINES_PER_FAILURE} lines …`,
    ...lines.slice(-half),
  ];
}

/** Each failing Bazel test's output, under its label; a retried or repeated block counts once. */
function bazelFailures(lines: readonly string[]): string[] {
  const blocks = new Map<string, string[]>();
  let open: string[] | undefined;
  for (const line of lines) {
    const label = TEST_OUTPUT.exec(line)?.[1];
    if (label !== undefined) {
      open = blocks.has(label) ? undefined : [];
      if (open !== undefined) blocks.set(label, open);
    } else if (RULE.test(line)) open = undefined;
    else if (open !== undefined && line !== '' && !NOISE.test(line)) open.push(line);
  }
  return [...blocks].flatMap(([label, output]) => [`FAILED ${label}`, ...clipped(output), '']);
}

/** Playwright's list of failures, from the first to the count that ends it. */
function playwrightFailures(lines: readonly string[]): string[] {
  const start = lines.findIndex((line) => PLAYWRIGHT_FAILURE.test(line));
  if (start < 0) return [];
  const length = lines.slice(start).findIndex((line) => PLAYWRIGHT_SUMMARY.test(line));
  return clipped(
    lines.slice(start, length < 0 ? undefined : start + length + 1).filter((line) => line !== ''),
  );
}

/** A log that names no failing test: the step that failed, through its first error. */
function failedStep(lines: readonly string[]): string[] {
  const end = lines.indexOf(CLEANUP);
  const kept = lines
    .slice(0, end < 0 ? undefined : end)
    .filter((line) => line !== '' && !NOISE.test(line));
  const error = kept.findIndex((line) => ERROR.test(line));
  if (error < 0) return clipped(kept);
  const step = kept.slice(0, error).findLastIndex((line) => STEP.test(line));
  return clipped(kept.slice(Math.max(0, step), error + LINES_AFTER_ERROR));
}

export function failureExcerpt(log: string): string {
  const lines = plainLines(log);
  for (const read of [bazelFailures, playwrightFailures, failedStep]) {
    const found = read(lines);
    if (found.length > 0) return found.join('\n').trimEnd();
  }
  return '';
}
