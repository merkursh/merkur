import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { runTestProcess } from '../test-process';
import {
  detectHarness,
  runRepositoryHook,
  sessionStatePath,
  systemMessageOutput,
  truncateOnLine,
  writeStdout,
} from './hook-io';
import { editedFiles, uncommittedEdits } from './session-edits';

/**
 * Stop entry: what is wrong with this session's uncommitted files, told to the agent.
 *
 * Sessions share the checkout, so the working tree's diff is everyone's. The hook speaks only
 * about the files this session edited (`session-edits.ts`) that still differ from `HEAD`; a
 * session that edited nothing, or has committed what it edited, gets silence, and so does one
 * whose files have nothing wrong.
 *
 * Three checks, started together, each over those files alone:
 *
 * - `scripts/check-types.ts --files …`: the type errors in them.
 * - `scripts/check-ui.ts …`: the UI contract over the components and stylesheets among them.
 * - `scripts/doc-drift.ts --since HEAD --files …`: prose still naming identifiers, paths, script
 *   names and literal values they removed or changed.
 *
 * Under Claude Code the hook is `asyncRewake` (`.claude/settings.json`): it runs after the turn
 * has ended, and exit 2 wakes the agent with what stderr holds. Codex has no such hook, so there
 * the findings are a `systemMessage`. The same findings are said once a session: an agent that
 * leaves one for later is not woken by it at every stop.
 */

const CHECK_TIMEOUT_MS = 50_000;
const SECTION_BUDGET_BYTES = 4096;

interface Check {
  readonly title: string;
  readonly script: string;
  readonly args: (files: readonly string[]) => readonly string[];
}

export const CHECKS: readonly Check[] = [
  {
    title: 'Type errors in the files this session edited',
    script: 'scripts/check-types.ts',
    args: (files) => ['--files', files.join(',')],
  },
  {
    title: 'UI contract (scripts/check-ui.ts) on the files this session edited',
    script: 'scripts/check-ui.ts',
    args: (files) => files,
  },
  {
    title: 'Doc drift (scripts/doc-drift.ts --since HEAD)',
    script: 'scripts/doc-drift.ts',
    args: (files) => ['--since', 'HEAD', '--files', files.join(','), '--fail'],
  },
];

/** Exit 1 is how each script says it found something; any other exit is no finding. */
export function findingsSection(title: string, exitCode: number, output: string): string | null {
  const trimmed = output.trim();
  if (exitCode !== 1 || trimmed === '') return null;
  return `${title}:\n${truncateOnLine(trimmed, SECTION_BUDGET_BYTES)}`;
}

/** Whether `findings` differ from the last this session was told, which they then replace. */
export function isNews(record: string | null, findings: string): boolean {
  if (record === null) return true;
  mkdirSync(path.dirname(record), { recursive: true, mode: 0o700 });
  // `a+` opens a record no stop has written yet as an empty one.
  if (readFileSync(record, { encoding: 'utf8', flag: 'a+' }) === findings) return false;
  writeFileSync(record, findings, { mode: 0o600 });
  return true;
}

async function runCheck(
  root: string,
  check: Check,
  files: readonly string[],
): Promise<string | null> {
  if (!existsSync(path.join(root, check.script))) return null;
  const { exitCode, stdout, stderr } = await runTestProcess(
    ['bun', check.script, ...check.args(files)],
    { cwd: root, timeout: CHECK_TIMEOUT_MS },
  );
  return findingsSection(check.title, exitCode, `${stdout}${stderr}`);
}

if (import.meta.main) {
  await runRepositoryHook(async (input, root) => {
    const files = uncommittedEdits(root, editedFiles(input.sessionId));
    if (files.length === 0) return 0;
    const sections = await Promise.all(CHECKS.map((check) => runCheck(root, check, files)));
    const findings = sections.filter((section) => section !== null).join('\n\n');
    if (findings === '') return 0;
    if (!isNews(sessionStatePath('stop-findings', input.sessionId), findings)) return 0;
    if (detectHarness() === 'codex') {
      writeStdout(systemMessageOutput(findings));
      return 0;
    }
    process.stderr.write(`${findings}\n`);
    return 2;
  });
}
