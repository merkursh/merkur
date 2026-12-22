import { expect, test } from 'bun:test';

import { errorsIn, projectsOf } from './check-types';

const projects = [
  'apps/server/scripts/tsconfig.json',
  'apps/server/tsconfig.json',
  'apps/web/tsconfig.json',
  'scripts/tsconfig.json',
];

test('a file is checked by the nearest project above it, each project once', () => {
  expect(
    projectsOf(
      ['apps/server/scripts/backup.ts', 'apps/web/src/a.ts', 'apps/web/src/b.tsx'],
      projects,
    ),
  ).toEqual(['apps/server/scripts/tsconfig.json', 'apps/web/tsconfig.json']);
  expect(projectsOf(['apps/server/src/index.ts'], projects)).toEqual(['apps/server/tsconfig.json']);
  expect(projectsOf(['playwright.config.mjs'], projects)).toEqual([]);
});

test("only the named files' errors are kept, with their explanations", () => {
  const output = [
    "scripts/a.ts(3,1): error TS2322: Type 'A' is not assignable to type 'B'.",
    "  Types of property 'x' are incompatible.",
    'scripts/ab.ts(9,1): error TS2304: Cannot find name.',
    '  another file explains itself',
    '',
  ].join('\n');
  expect(errorsIn(['scripts/a.ts'], output)).toEqual(output.split('\n').slice(0, 2));
  expect(errorsIn(['scripts/c.ts'], output)).toEqual([]);
});
