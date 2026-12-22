import { existsSync } from 'node:fs';
import path from 'node:path';

import { hasCodegraphIndex, runRepositoryHook, writeStdout } from './hook-io';

/**
 * SessionStart entry: the facts a fresh session needs before its first tool call and
 * cannot cheaply discover — whether it is in a worktree (the MCP server answers for the
 * primary checkout unless told the path), whether the CodeGraph index exists, and which generated
 * artifacts are missing along with the one command that builds each.
 *
 * In a worktree without an index the hook builds it here (about a second) rather than
 * telling the agent to.
 */

export interface GeneratedArtifact {
  readonly path: string;
  readonly command: string;
}

export const GENERATED_ARTIFACTS: readonly GeneratedArtifact[] = [
  { path: 'packages/term-wasm/pkg', command: 'bun run build:wasm' },
  { path: 'apps/web/src/term-wasm/pkg', command: 'bun run build:wasm' },
  { path: 'packages/e2e-wasm/pkg', command: 'bun run build:wasm' },
  { path: 'apps/server/.env', command: 'bun run setup' },
];

/** The models the agent setup was last read against; `close-the-loop` says how, under "A new model". */
const AUDITED_MODELS: readonly string[] = ['claude-opus-5-6'];

/** The Claude model this session runs, when the setup was not audited for it. */
export function unauditedModel(model: string): string | null {
  // Codex runs this hook too and names its own models; `[1m]` is a context size, not a model.
  if (!model.startsWith('claude-')) return null;
  const id = model.replace(/\[.*$/, '');
  return AUDITED_MODELS.includes(id) ? null : id;
}

export interface SessionStartState {
  readonly root: string;
  readonly worktree: boolean;
  readonly indexPresent: boolean;
  /** The index was absent and this hook just built it. */
  readonly indexBuilt: boolean;
  readonly missing: readonly GeneratedArtifact[];
  readonly unauditedModel: string | null;
}

export function isWorktree(cwd: string, gitCommonDir: string | null): boolean {
  if (cwd.includes(`${path.sep}.claude${path.sep}worktrees${path.sep}`)) return true;
  if (gitCommonDir === null) return false;
  const trimmed = gitCommonDir.trim();
  return trimmed !== '' && trimmed !== '.git';
}

export function composeSessionStartContext(state: SessionStartState): string {
  const lines: string[] = [];
  if (state.worktree) {
    lines.push(
      `Worktree checkout at ${state.root}: pass that path to \`codegraph_explore\` as \`projectPath\`, or run \`codegraph explore "<query>"\` here; without it the MCP server answers for the primary checkout.`,
    );
  }
  if (state.indexBuilt) {
    lines.push('CodeGraph index was missing and has been built (`codegraph init .`).');
  } else if (!state.indexPresent) {
    lines.push(
      'CodeGraph index missing: run `codegraph init .` (about a second) before the first code lookup.',
    );
  }
  if (state.missing.length > 0) {
    lines.push('Missing generated artifacts (build before anything executes them):');
    for (const artifact of state.missing) {
      lines.push(`  ${artifact.path}  →  ${artifact.command}`);
    }
  }
  if (state.unauditedModel !== null) {
    lines.push(
      `The agent setup was not audited for ${state.unauditedModel} (last: ${AUDITED_MODELS.join(', ')}). Tell the owner once, in your report; audit only when they ask (skill \`close-the-loop\`, "A new model").`,
    );
  }
  // No standing "remember to verify" line: it fired whether or not the session touched code,
  // and a permanent nudge toward verification is what produced the re-verification loop. The
  // Stop hook reports what is wrong with the session's own files instead.
  return lines.join('\n');
}

function gitCommonDirOf(root: string): string | null {
  const result = Bun.spawnSync(['git', 'rev-parse', '--git-common-dir'], {
    cwd: root,
    stdout: 'pipe',
    stderr: 'ignore',
    timeout: 5_000,
  });
  return result.success ? result.stdout.toString() : null;
}

function buildIndex(root: string): boolean {
  const result = Bun.spawnSync(['codegraph', 'init', '.'], {
    cwd: root,
    stdout: 'ignore',
    stderr: 'ignore',
    timeout: 120_000,
  });
  return result.success && hasCodegraphIndex(root);
}

if (import.meta.main) {
  await runRepositoryHook(async (input, root) => {
    const worktree = isWorktree(root, gitCommonDirOf(root));
    let indexPresent = hasCodegraphIndex(root);
    let indexBuilt = false;
    if (!indexPresent && worktree) {
      indexBuilt = buildIndex(root);
      indexPresent = indexBuilt;
    }
    const missing = GENERATED_ARTIFACTS.filter(
      (artifact) => !existsSync(path.join(root, artifact.path)),
    );
    writeStdout(
      composeSessionStartContext({
        root,
        worktree,
        indexPresent,
        indexBuilt,
        missing,
        unauditedModel: unauditedModel(input.model),
      }),
    );
    return 0;
  });
}
