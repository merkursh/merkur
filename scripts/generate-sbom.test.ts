import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  ASSETS,
  bundledPackageDirectories,
  type CargoMetadata,
  type Closure,
  cyclonedx,
  javascriptClosure,
  merge,
  rustClosure,
  sbomIdentity,
  sbomName,
} from './generate-sbom';

const CRATES_IO = 'registry+https://github.com/rust-lang/crates.io-index';

function crate(
  name: string,
  options: { path?: string; license?: string; procMacro?: boolean } = {},
): CargoMetadata['packages'][number] {
  return {
    id: name,
    name,
    version: '1.0.0',
    license: options.license ?? 'MIT',
    manifest_path: `${options.path ?? `/registry/${name}`}/Cargo.toml`,
    source: options.path === undefined ? CRATES_IO : null,
    targets: [{ kind: [options.procMacro === true ? 'proc-macro' : 'lib'] }],
  };
}

function node(id: string, deps: Readonly<Record<string, string | null>>) {
  return {
    id,
    deps: Object.entries(deps).map(([pkg, kind]) => ({ pkg, dep_kinds: [{ kind }] })),
  };
}

const metadata: CargoMetadata = {
  packages: [
    crate('app', { path: '/repo/apps/app', license: 'AGPL-3.0-only' }),
    crate('own', { path: '/repo/packages/own', license: 'AGPL-3.0-only' }),
    crate('linked', { license: 'Apache-2.0 / MIT' }),
    crate('quinn', { path: '/repo/packages/quinn-patch' }),
    crate('derive', { procMacro: true }),
    crate('syn'),
    crate('builder'),
    crate('tester'),
  ],
  resolve: {
    nodes: [
      node('app', { own: null, derive: null, builder: 'build' }),
      node('own', { linked: null, quinn: null }),
      node('linked', { tester: 'dev' }),
      node('quinn', { linked: null }),
      node('derive', { syn: null }),
      node('syn', {}),
      node('builder', {}),
      node('tester', {}),
    ],
  },
};

test('a Rust closure names what links, what only builds, and neither tests nor own crates', () => {
  const closure = rustClosure(metadata, new Map([['linked 1.0.0', 'ab'.repeat(32)]]), ['app']);
  const byName = new Map(closure.libraries.map((library) => [library.name, library]));

  expect([...byName.keys()].sort()).toEqual(['builder', 'derive', 'linked', 'quinn', 'syn']);
  // Reached through Merkur's own crate, which is no component itself.
  expect(closure.direct).toEqual([
    'pkg:cargo/builder@1.0.0',
    'pkg:cargo/derive@1.0.0',
    'pkg:cargo/linked@1.0.0',
    'pkg:cargo/quinn@1.0.0',
  ]);
  expect(byName.get('linked')).toMatchObject({
    buildOnly: false,
    license: 'Apache-2.0 OR MIT',
    hash: { alg: 'SHA-256', content: 'ab'.repeat(32) },
    vendored: null,
    dependsOn: [],
  });
  // A vendored crate is upstream's release with patches: no registry checksum describes it.
  expect(byName.get('quinn')).toMatchObject({
    buildOnly: false,
    hash: null,
    vendored: 'quinn-patch',
    dependsOn: ['pkg:cargo/linked@1.0.0'],
  });
  // The compiler runs a procedural macro, what it depends on, and a build script's crates.
  for (const name of ['derive', 'syn', 'builder']) expect(byName.get(name)?.buildOnly).toBe(true);
});

test('a Rust closure refuses an unknown root and a crate from another registry', () => {
  expect(() => rustClosure(metadata, new Map(), ['absent'])).toThrow('0 workspace packages');
  const foreign: CargoMetadata = {
    ...metadata,
    packages: metadata.packages.map((entry) =>
      entry.name === 'linked' ? { ...entry, source: 'registry+https://example.test/index' } : entry,
    ),
  };
  expect(() => rustClosure(foreign, new Map(), ['app'])).toThrow('not crates.io');
});

// The walk follows links to real paths, and the directory `tmpdir()` names may be a link.
const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), 'merkur-sbom-')));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** The dependency tables of a `package.json`. */
interface Tables {
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly optionalDependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
}

/** A package in pnpm's layout: its own `node_modules`, with its dependencies linked beside it. */
function install(
  name: string,
  manifest: Tables,
  links: Readonly<Record<string, string>>,
  source = '',
): string {
  const modules = path.join(scratch, 'node_modules/.pnpm', `${name}@1.0.0`, 'node_modules');
  const directory = path.join(modules, name);
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    path.join(directory, 'package.json'),
    JSON.stringify({ name, version: '1.0.0', license: 'MIT', ...manifest }),
  );
  writeFileSync(path.join(directory, 'index.js'), source);
  for (const [dependency, target] of Object.entries(links))
    symlinkSync(target, path.join(modules, dependency));
  return directory;
}

test('a JavaScript closure follows declared, installed and imported dependencies only', () => {
  const declared = install('declared', {}, {});
  const peer = install('peer', {}, {});
  const types = install('types', {}, {});
  const root = install(
    'root',
    {
      dependencies: { declared: '1.0.0' },
      optionalDependencies: { 'other-platform': '1.0.0' },
      peerDependencies: { peer: '1.0.0', types: '1.0.0', absent: '1.0.0' },
    },
    // pnpm links a platform package it skipped to the workspace root.
    { declared, peer, types, 'other-platform': scratch },
    "import 'peer'; import 'absent';",
  );

  const integrity = `sha512-${Buffer.alloc(64, 7).toString('base64')}`;
  const closure = javascriptClosure([root], new Map([['root@1.0.0', integrity]]));

  expect(closure.direct).toEqual(['pkg:npm/root@1.0.0']);
  expect(closure.libraries.map((library) => library.purl)).toEqual([
    'pkg:npm/declared@1.0.0',
    'pkg:npm/peer@1.0.0',
    'pkg:npm/root@1.0.0',
  ]);
  expect(closure.libraries.at(-1)).toMatchObject({
    dependsOn: ['pkg:npm/declared@1.0.0', 'pkg:npm/peer@1.0.0'],
    hash: { alg: 'SHA-512', content: '07'.repeat(64) },
    license: 'MIT',
  });
});

test('a JavaScript closure refuses a declared dependency that is not installed', () => {
  const root = install('incomplete', { dependencies: { missing: '1.0.0' } }, {});
  expect(() => javascriptClosure([root], new Map())).toThrow('missing, which is not installed');
});

test('a bundle names what its own workspace packages import, and no package it only types against', () => {
  const nested = install('nested', {}, {});
  const reached = install('reached', { dependencies: { nested: '1.0.0' } }, { nested });
  const typed = install('typed', {}, {});
  const unused = install('unused', {}, {});
  const checkout = path.join(scratch, 'checkout');
  const app = path.join(checkout, 'apps/app');
  const own = path.join(checkout, 'packages/own');
  for (const directory of [app, own])
    mkdirSync(path.join(directory, 'node_modules'), { recursive: true });
  symlinkSync(typed, path.join(app, 'node_modules/typed'));
  symlinkSync(unused, path.join(app, 'node_modules/unused'));
  symlinkSync(reached, path.join(own, 'node_modules/reached'));
  writeFileSync(
    path.join(app, 'index.ts'),
    "import type { Shape } from 'typed';\nimport { helper } from '../../packages/own/index';\nexport const shape: Shape = helper;\n",
  );
  writeFileSync(path.join(own, 'index.ts'), "import 'reached';\nexport const helper = 1;\n");

  // The entry's own package names neither: the workspace package it imports brings them.
  expect(bundledPackageDirectories(['apps/app/index.ts'], checkout)).toEqual([nested, reached]);
});

function library(purl: string, overrides: Partial<Closure['libraries'][number]> = {}) {
  return {
    purl,
    name: purl,
    version: '1.0.0',
    license: 'MIT',
    hash: null,
    vendored: null,
    buildOnly: false,
    dependsOn: [],
    ...overrides,
  };
}

test('a component any closure links is linked, with every dependency either names', () => {
  const merged = merge([
    { direct: ['b'], libraries: [library('b', { buildOnly: true, dependsOn: ['c'] })] },
    { direct: ['a'], libraries: [library('b', { dependsOn: ['a'] }), library('a')] },
  ]);
  expect(merged.direct).toEqual(['a', 'b']);
  expect(merged.libraries).toEqual([library('a'), library('b', { dependsOn: ['a', 'c'] })]);
});

const release = { version: 'v1.2.3', commit: 'a'.repeat(40) };

test('a document names the asset, its units, and only components it defines', () => {
  const units = new Map<string, Closure>([
    [
      'program',
      {
        direct: ['pkg:cargo/linked@1.0.0'],
        libraries: [
          library('pkg:cargo/linked@1.0.0', { dependsOn: ['pkg:cargo/builder@1.0.0'] }),
          library('pkg:cargo/builder@1.0.0', { buildOnly: true, license: 'Custom terms' }),
          library('pkg:cargo/quinn@1.0.0', { vendored: 'quinn-patch', license: null }),
        ],
      },
    ],
  ]);
  const text = cyclonedx('merkur-edge', release, units);
  const document = JSON.parse(text);

  expect(document).toMatchObject({ bomFormat: 'CycloneDX', specVersion: '1.6', version: 1 });
  expect(document.serialNumber).toMatch(/^urn:uuid:[0-9a-f-]{36}$/);
  expect(document.metadata.component).toMatchObject({
    'bom-ref': 'merkur-edge',
    version: 'v1.2.3',
    components: [{ 'bom-ref': 'merkur-edge#program', name: 'program' }],
  });
  const [builder, linked, quinn] = document.components;
  expect(builder).toMatchObject({
    scope: 'excluded',
    licenses: [{ license: { name: 'Custom terms' } }],
  });
  expect(linked).toMatchObject({
    purl: 'pkg:cargo/linked@1.0.0',
    licenses: [{ expression: 'MIT' }],
  });
  expect(linked.scope).toBeUndefined();
  expect(quinn.pedigree.notes).toContain('packages/quinn-patch');
  expect(quinn.licenses).toBeUndefined();

  const defined = new Set([
    'merkur-edge',
    'merkur-edge#program',
    ...document.components.map((entry: { 'bom-ref': string }) => entry['bom-ref']),
  ]);
  for (const { ref, dependsOn } of document.dependencies)
    for (const name of [ref, ...dependsOn]) expect(defined.has(name)).toBe(true);

  // The same content is the same bytes; any other content is another serial number.
  expect(cyclonedx('merkur-edge', release, units)).toBe(text);
  const other = cyclonedx('merkur-edge', { ...release, version: 'v1.2.4' }, units);
  expect(JSON.parse(other).serialNumber).not.toBe(document.serialNumber);
});

test('every asset that holds code has one SBOM, by the name the inventory expects', () => {
  expect(Object.keys(ASSETS).map(sbomName).sort()).toEqual([
    'merkur-daemon-darwin-arm64.cdx.json',
    'merkur-daemon-darwin-x64.cdx.json',
    'merkur-daemon-linux-arm64.cdx.json',
    'merkur-daemon-linux-x64.cdx.json',
    'merkur-deployment.cdx.json',
    'merkur-edge.cdx.json',
    'merkur-keyd.cdx.json',
    'merkur-stun.cdx.json',
    'merkur-verify-linux-arm64.cdx.json',
    'merkur-verify-linux-x64.cdx.json',
  ]);
});

test('an SBOM is written only for an exact release and commit', () => {
  expect(sbomIdentity({ VERSION: 'v1.2.3', COMMIT: 'a'.repeat(40) })).toEqual(release);
  expect(() => sbomIdentity({ VERSION: '1.2.3', COMMIT: 'a'.repeat(40) })).toThrow('VERSION');
  expect(() => sbomIdentity({ VERSION: 'v1.2.3', COMMIT: 'abc' })).toThrow('COMMIT');
});
