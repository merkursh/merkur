import { describe, expect, test } from 'bun:test';

import { followed, recordedFiles } from './check-module-lock';

const HASH = 'c00cb805c9f6240e28879faa0ffe2ed07b73d0da648566fd140aa969802d62fc';

function lock(recordedInputs: string[]): string {
  return JSON.stringify({
    lockFileVersion: 28,
    moduleExtensions: {
      '@@rules_rust+//crate_universe:extensions.bzl%crate': {
        general: { bzlTransitiveDigest: 'digest', recordedInputs },
      },
    },
  });
}

describe('recordedFiles', () => {
  test("the repository's files, each with the hash Bazel recorded", () => {
    const recorded = recordedFiles(
      lock([
        'ENV:CARGO_BAZEL_REPIN \\0',
        `FILE:@@//Cargo.lock ${HASH}`,
        `FILE:@@//apps/edge/Cargo.toml ${HASH}`,
        `FILE:@@rules_rust+//crate_universe/defaults.json ${HASH}`,
        'REPO_MAPPING:rules_cc+,bazel_skylib bazel_skylib+',
      ]),
    );
    expect([...recorded]).toEqual([
      ['Cargo.lock', HASH],
      ['apps/edge/Cargo.toml', HASH],
    ]);
  });

  test('a lockfile that records none of them is no answer', () => {
    expect(() => recordedFiles(lock(['ENV:REPIN \\0']))).toThrow('records no repository file');
  });
});

describe('followed', () => {
  const links: [string, string][] = [
    ['tools/bazel/sim/vendored/quinn-patch', 'packages/quinn-patch'],
    ['packages/alias', 'tools/bazel/sim/vendored/quinn-patch'],
  ];

  test('a path through a symlink is the file the link names', () => {
    expect(followed('tools/bazel/sim/vendored/quinn-patch/Cargo.toml', links)).toBe(
      'packages/quinn-patch/Cargo.toml',
    );
    expect(followed('packages/alias/src/lib.rs', links)).toBe('packages/quinn-patch/src/lib.rs');
  });

  test('a path through none is itself', () => {
    expect(followed('packages/quinn-patch/Cargo.toml', links)).toBe(
      'packages/quinn-patch/Cargo.toml',
    );
  });
});
