import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { CHECKS, findingsSection, isNews } from './stop';

let scratch: string;

beforeEach(() => {
  scratch = mkdtempSync(path.join(tmpdir(), 'stop-hook-'));
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

test('a check speaks only when it exits 1 with something to say, labelled and bounded', () => {
  expect(findingsSection('Doc drift', 0, 'doc-drift: 0 removed identifiers\n')).toBeNull();
  expect(findingsSection('Doc drift', 1, '  \n')).toBeNull();
  expect(findingsSection('Doc drift', 2, 'fatal: bad revision\n')).toBeNull();
  expect(findingsSection('Doc drift', 1, 'docs/x.md:3 fooBar\n')).toBe(
    'Doc drift:\ndocs/x.md:3 fooBar',
  );
  const long = Array.from({ length: 300 }, (_, index) => `docs/x.md:${index} token${index}`);
  const bounded = findingsSection('Doc drift', 1, long.join('\n')) ?? '';
  expect(Buffer.byteLength(bounded, 'utf8')).toBeLessThanOrEqual(4096 + 'Doc drift:\n'.length);
});

test('every check is given the edited files and nothing else to read', () => {
  const files = ['apps/web/src/a.tsx', 'docs/b.md'];
  for (const check of CHECKS) expect(check.args(files).join(' ')).toContain('apps/web/src/a.tsx');
});

test('the same findings are news once; changed ones are news again', () => {
  const record = path.join(scratch, 'stop-findings', 'session');
  expect(isNews(record, 'a.ts: error')).toBe(true);
  expect(isNews(record, 'a.ts: error')).toBe(false);
  expect(isNews(record, 'b.ts: error')).toBe(true);
  expect(isNews(null, 'b.ts: error')).toBe(true);
});
