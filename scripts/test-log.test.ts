import { describe, expect, test } from 'bun:test';

import { failureExcerpt } from './test-log';

const stamp = (lines: readonly string[]) =>
  lines.map((line) => `2026-12-13T17:40:36.1234567Z ${line}`).join('\n');

describe('failureExcerpt', () => {
  test('a Bazel log yields each failing test once, without progress or passes', () => {
    const block = [
      '==================== Test output for //:check_ratchet:',
      '[16,309 / 16,480] 628 / 798 tests, 2 failed; Testing //apps/server:x; 7s remote-cache',
      'FAIL  exact clones beyond fallow-baselines/dupes.json:',
      '(pass) an unrelated case [1.00ms]',
      'test grid::tests::another_case ... ok',
      '  clone (8 lines): a.ts:1-8, b.ts:1-8',
      '================================================================================',
    ];
    const log = stamp([
      "external/openssl+/ssl/ssl_init.c:23:12: warning: variable 'x' set but not used",
      ...block,
      'Analyzing: 798 targets (1944 packages loaded)',
      ...block,
    ]);
    expect(failureExcerpt(log)).toBe(
      [
        'FAILED //:check_ratchet',
        'FAIL  exact clones beyond fallow-baselines/dupes.json:',
        '  clone (8 lines): a.ts:1-8, b.ts:1-8',
      ].join('\n'),
    );
  });

  test('a Playwright log yields its failures and their count', () => {
    const log = stamp([
      '[WebServer] listening',
      '  1) tests/e2e/tui-headless.e2e.ts:124:1 › the echo confirms them',
      '',
      '    Error: the echo did not confirm the typed line',
      '  1 failed',
      '    tests/e2e/tui-headless.e2e.ts:124:1',
    ]);
    expect(failureExcerpt(log)).toBe(
      [
        '  1) tests/e2e/tui-headless.e2e.ts:124:1 › the echo confirms them',
        '    Error: the echo did not confirm the typed line',
        '  1 failed',
      ].join('\n'),
    );
  });

  test('a log that names no test yields the step that failed, through its error', () => {
    const log = stamp([
      '##[group]Run pnpm install',
      'Done in 2.8s',
      '##[group]Run bazel test //...',
      'Loading: 53 packages loaded',
      '\u001B[31mERROR: \u001B[0mpackage contains errors: apps/web',
      'Post job cleanup.',
      '[command]/usr/bin/git version',
    ]);
    expect(failureExcerpt(log)).toBe(
      ['##[group]Run bazel test //...', 'ERROR: package contains errors: apps/web'].join('\n'),
    );
  });

  test('a long failure keeps its head and its tail', () => {
    const body = Array.from({ length: 100 }, (_, index) => `line ${index}`);
    const lines = failureExcerpt(
      ['==================== Test output for //a:b:', ...body, '=========='].join('\n'),
    ).split('\n');
    expect(lines[1]).toBe('line 0');
    expect(lines).toContain('… 40 lines …');
    expect(lines.at(-1)).toBe('line 99');
  });
});
