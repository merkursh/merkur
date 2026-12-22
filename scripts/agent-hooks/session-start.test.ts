import { expect, test } from 'bun:test';

import {
  composeSessionStartContext,
  GENERATED_ARTIFACTS,
  isWorktree,
  unauditedModel,
} from './session-start';

test('a worktree is detected by path or by a foreign git common dir', () => {
  expect(isWorktree('/Users/u/repo/.claude/worktrees/probe', '.git')).toBe(true);
  expect(isWorktree('/Users/u/repo', '/Users/u/repo/.git\n')).toBe(true);
  expect(isWorktree('/Users/u/repo', '.git\n')).toBe(false);
  expect(isWorktree('/Users/u/repo', null)).toBe(false);
});

test('a ready primary checkout says nothing at all', () => {
  const context = composeSessionStartContext({
    root: '/repo',
    worktree: false,
    indexPresent: true,
    indexBuilt: false,
    missing: [],
    unauditedModel: null,
  });
  // No standing verification nudge: the Stop hook reports the diff's real gate state, and a
  // permanent reminder to verify is what drove the re-verification loop.
  expect(context).toBe('');
  expect(context).not.toContain('gates');
});

test('a worktree names its own path for lookups and reports a built index', () => {
  const context = composeSessionStartContext({
    root: '/repo/.claude/worktrees/probe',
    worktree: true,
    indexPresent: true,
    indexBuilt: true,
    missing: [],
    unauditedModel: null,
  });
  expect(context).toContain('/repo/.claude/worktrees/probe: pass that path');
  expect(context).toContain('`projectPath`');
  expect(context).toContain('has been built');
});

test('a missing index in the primary checkout is a request to build it', () => {
  const context = composeSessionStartContext({
    root: '/repo',
    worktree: false,
    indexPresent: false,
    indexBuilt: false,
    missing: [],
    unauditedModel: null,
  });
  expect(context).toContain('run `codegraph init .`');
});

test('missing artifacts are listed with their build command', () => {
  const context = composeSessionStartContext({
    root: '/repo',
    worktree: false,
    indexPresent: true,
    indexBuilt: false,
    missing: GENERATED_ARTIFACTS,
    unauditedModel: null,
  });
  expect(context).toContain('packages/term-wasm/pkg  →  bun run build:wasm');
  expect(context).toContain('apps/web/src/term-wasm/pkg  →  bun run build:wasm');
  expect(context).toContain('packages/e2e-wasm/pkg  →  bun run build:wasm');
  expect(context).toContain('apps/server/.env  →  bun run setup');
  expect(context.endsWith('apps/server/.env  →  bun run setup')).toBe(true);
});

test('only a Claude model the setup was not audited for is named', () => {
  expect(unauditedModel('claude-opus-5-6')).toBeNull();
  expect(unauditedModel('claude-opus-5-6[1m]')).toBeNull();
  expect(unauditedModel('gpt-5-codex')).toBeNull();
  expect(unauditedModel('')).toBeNull();
  expect(unauditedModel('claude-fable-9[1m]')).toBe('claude-fable-9');
});

test('an unaudited model is reported to the owner and starts no audit', () => {
  const context = composeSessionStartContext({
    root: '/repo',
    worktree: false,
    indexPresent: true,
    indexBuilt: false,
    missing: [],
    unauditedModel: 'claude-fable-9',
  });
  expect(context).toContain('not audited for claude-fable-9');
  expect(context).toContain('only when they ask');
});
