import { describe, expect, test } from 'bun:test';

import { targetsFor, updatesOf } from './preflight';

const commit = '1'.repeat(40);
const other = '2'.repeat(40);
const none = '0'.repeat(40);

describe('updatesOf', () => {
  const main = 'refs/heads/main';

  test('a push to main names its commit and the one it replaces', () => {
    expect(updatesOf(main, `refs/heads/main ${commit} refs/heads/main ${other}\n`)).toEqual([
      { commit, before: other },
    ]);
  });

  test('the local name does not matter, the remote one does', () => {
    const refs = [
      `HEAD ${commit} refs/heads/main ${other}`,
      `refs/heads/main ${other} refs/heads/topic ${none}`,
      `refs/tags/v1.2.3 ${other} refs/tags/v1.2.3 ${none}`,
      `refs/notes/security-review ${other} refs/notes/security-review ${none}`,
    ].join('\n');
    expect(updatesOf(main, refs)).toEqual([{ commit, before: other }]);
    expect(updatesOf('refs/notes/security-review', refs)).toEqual([
      { commit: other, before: undefined },
    ]);
  });

  test('a local ref spelled with spaces hides nothing', () => {
    const line = `HEAD@{1 day ago} ${commit} refs/heads/main ${other}`;
    expect(updatesOf(main, line)).toEqual([{ commit, before: other }]);
  });

  test('a deletion and an empty push hold no commit', () => {
    expect(updatesOf(main, `(delete) ${none} refs/heads/main ${other}\n`)).toEqual([]);
    expect(updatesOf(main, '')).toEqual([]);
  });
});

describe('targetsFor', () => {
  test('prose alone earns the documentation gate', () => {
    expect(targetsFor(['AGENTS.md', 'docs/build.md'])).toBe('//:check_docs');
  });

  test('a commit main already holds earns every test', () => {
    expect(targetsFor([])).toBe('//...');
  });

  test('one file that is not prose earns every test', () => {
    expect(targetsFor(['docs/build.md', 'tests/e2e/terminal.e2e.ts'])).toBe('//...');
    expect(targetsFor(['.claude/settings.json'])).toBe('//...');
  });
});
