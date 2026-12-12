/**
 * Writes one CycloneDX SBOM beside each release asset that holds code, naming what that asset
 * is built from.
 *
 *   bun run scripts/generate-sbom.ts <absolute output directory>
 *
 * It reads `VERSION` and `COMMIT`, as the release build sets them. Nothing here is a hand-kept
 * list of dependencies:
 *
 * - A Rust executable's crates are the closure `cargo metadata --locked` resolves for its
 *   target triple, from the executable's own package: its normal dependencies are what links,
 *   and its build dependencies and procedural macros, which run while it compiles and are not
 *   in it, carry the scope `excluded`. Merkur's own crates are part of the executable and are
 *   no component; a vendored patch crate (`packages/*-patch`) is upstream's release with
 *   Merkur's patches, and says so.
 * - A JavaScript bundle's packages are the ones its entry points import, followed through
 *   Merkur's own modules as Bun resolves them, and from there each package's installed
 *   dependencies. A package the bundler then drops as unused is still listed.
 * - A WebAssembly package a bundle imports brings the crates its own workspace
 *   (`tools/bazel/wasm/<package>`) resolves for `wasm32-unknown-unknown`. One built from C, with
 *   no Cargo workspace there, brings the `http_archive` sources its `BUILD.bazel` names, and
 *   those their own build files name, at the commit or release and SHA-256 `MODULE.bazel` pins,
 *   and the Emscripten release it pins as `emsdk`.
 * - Bun, which a compiled executable embeds, and the Rust standard library are components at
 *   the releases `.bun-version` and `rust-toolchain.toml` pin.
 *
 * A package that installs one binary per platform (an optional dependency) is listed for the
 * machine this runs on, which the release build makes Linux x64, the server's platform.
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { Schema } from 'effect';
import { RELEASE_PLATFORMS, type ReleasePlatform } from '../packages/shared/src/release';
import { namedReferences } from './bazel-modules';
import { runCargo } from './cargo-graph';
import { DAEMON_CLI_ENTRIES } from './compile-daemon-cli';
import { outputArgument } from './output-argument';
import { workspaceLockfile } from './pnpm-lockfile';

const ROOT = path.resolve(import.meta.dir, '..');

const TRIPLES: Readonly<Record<ReleasePlatform, string>> = {
  'darwin-arm64': 'aarch64-apple-darwin',
  'darwin-x64': 'x86_64-apple-darwin',
  'linux-arm64': 'aarch64-unknown-linux-gnu',
  'linux-x64': 'x86_64-unknown-linux-gnu',
};
const WASM_TRIPLE = 'wasm32-unknown-unknown';
const CRATES_IO = 'registry+https://github.com/rust-lang/crates.io-index';

/** A component's checksum, as its lockfile pins it. */
interface Hash {
  readonly alg: 'SHA-256' | 'SHA-512';
  readonly content: string;
}

/** One third-party component, by its package URL. */
export interface Library {
  readonly purl: string;
  readonly name: string;
  readonly version: string;
  readonly license: string | null;
  readonly hash: Hash | null;
  /** The directory of Merkur's patched copy, for a vendored crate. */
  readonly vendored: string | null;
  /** It runs while the asset is built and is not in it. */
  readonly buildOnly: boolean;
  readonly dependsOn: readonly string[];
}

/** What one executable or bundle of an asset is built from. */
export interface Closure {
  /** The components it names itself. */
  readonly direct: readonly string[];
  readonly libraries: readonly Library[];
}

/** Several closures as one: a component any of them links is linked. */
export function merge(closures: readonly Closure[]): Closure {
  const libraries = new Map<string, Library>();
  for (const library of closures.flatMap((closure) => closure.libraries)) {
    const known = libraries.get(library.purl);
    libraries.set(
      library.purl,
      known === undefined
        ? library
        : {
            ...known,
            buildOnly: known.buildOnly && library.buildOnly,
            dependsOn: [...new Set([...known.dependsOn, ...library.dependsOn])].sort(),
          },
    );
  }
  return {
    direct: [...new Set(closures.flatMap((closure) => closure.direct))].sort(),
    libraries: [...libraries.values()].sort((a, b) => a.purl.localeCompare(b.purl)),
  };
}

// ---------------------------------------------------------------------------------------------
// Rust
// ---------------------------------------------------------------------------------------------

const CargoMetadata = Schema.Struct({
  packages: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      version: Schema.String,
      license: Schema.NullOr(Schema.String),
      manifest_path: Schema.String,
      source: Schema.NullOr(Schema.String),
      targets: Schema.Array(Schema.Struct({ kind: Schema.Array(Schema.String) })),
    }),
  ),
  resolve: Schema.Struct({
    nodes: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        deps: Schema.Array(
          Schema.Struct({
            pkg: Schema.String,
            dep_kinds: Schema.Array(Schema.Struct({ kind: Schema.NullOr(Schema.String) })),
          }),
        ),
      }),
    ),
  }),
});
export type CargoMetadata = typeof CargoMetadata.Type;

const CargoLock = Schema.Struct({
  package: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      version: Schema.String,
      checksum: Schema.optional(Schema.String),
    }),
  ),
});

const VendoredManifest = Schema.Struct({ package: Schema.Struct({ license: Schema.String }) });

/** The directory of a vendored patch crate, or null for any other package. */
function vendoredDirectory(manifestPath: string): string | null {
  const directory = path.basename(path.dirname(manifestPath));
  return directory.endsWith('-patch') ? directory : null;
}

/**
 * The crates `roots` are built from, in one resolved graph. `checksums` are the lockfile's, by
 * `<name> <version>`.
 */
export function rustClosure(
  metadata: CargoMetadata,
  checksums: ReadonlyMap<string, string>,
  roots: readonly string[],
): Closure {
  const packages = new Map(metadata.packages.map((entry) => [entry.id, entry]));
  const nodes = new Map(metadata.resolve.nodes.map((node) => [node.id, node]));
  const start = roots.map((name) => {
    const found = metadata.packages.filter((entry) => entry.name === name && entry.source === null);
    const [only] = found;
    if (only === undefined || found.length !== 1)
      throw new Error(`cargo metadata names ${found.length} workspace packages ${name}`);
    return only.id;
  });

  const required = (id: string) => {
    const entry = packages.get(id);
    if (entry === undefined) throw new Error(`cargo metadata resolves no package ${id}`);
    return entry;
  };
  const procMacro = (id: string) =>
    required(id).targets.some((target) => target.kind.includes('proc-macro'));
  /** A registry crate or a vendored one: anything Merkur did not write. */
  const thirdParty = (id: string) => {
    const entry = required(id);
    return entry.source !== null || vendoredDirectory(entry.manifest_path) !== null;
  };
  const edges = (id: string, kinds: readonly (string | null)[]) =>
    (nodes.get(id)?.deps ?? []).flatMap((dep) =>
      dep.dep_kinds.some((kind) => kinds.includes(kind.kind)) ? [dep.pkg] : [],
    );
  const reach = (follow: (id: string) => readonly string[]) => {
    const seen = new Set<string>();
    const pending = [...start];
    for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
      if (seen.has(id)) continue;
      seen.add(id);
      pending.push(...follow(id));
    }
    return seen;
  };

  // Dev-dependencies exist only for `cargo test`.
  const built = reach((id) => edges(id, [null, 'build']));
  // What links: normal dependencies, stopping at a procedural macro, which the compiler runs.
  const linked = reach((id) => (procMacro(id) ? [] : edges(id, [null])));

  const purl = (id: string) => {
    const entry = required(id);
    return `pkg:cargo/${entry.name}@${entry.version}`;
  };
  /** A package's third-party dependencies, reached through any of Merkur's own crates. */
  const thirdPartyOf = (id: string, seen = new Set<string>()): string[] =>
    edges(id, [null, 'build']).flatMap((dep) => {
      if (thirdParty(dep)) return [purl(dep)];
      if (seen.has(dep)) return [];
      seen.add(dep);
      return thirdPartyOf(dep, seen);
    });
  const unique = (values: readonly string[]) => [...new Set(values)].sort();

  const libraries = [...built].flatMap((id): Library[] => {
    if (!thirdParty(id)) return [];
    const entry = required(id);
    if (entry.source !== null && entry.source !== CRATES_IO)
      throw new Error(`${entry.name} ${entry.version} comes from ${entry.source}, not crates.io`);
    const checksum = checksums.get(`${entry.name} ${entry.version}`);
    return [
      {
        purl: purl(id),
        name: entry.name,
        version: entry.version,
        // Cargo's manifests may still spell a choice of licences with a slash.
        license: entry.license?.split(/\s*\/\s*/).join(' OR ') ?? null,
        hash:
          entry.source === null || checksum === undefined
            ? null
            : { alg: 'SHA-256', content: checksum },
        vendored: entry.source === null ? vendoredDirectory(entry.manifest_path) : null,
        buildOnly: !linked.has(id) || procMacro(id),
        dependsOn: unique(thirdPartyOf(id)),
      },
    ];
  });
  return {
    direct: unique(start.flatMap((id) => thirdPartyOf(id))),
    libraries: libraries.sort((a, b) => a.purl.localeCompare(b.purl)),
  };
}

/** A workspace's resolved graph for one target triple, with its lockfile's checksums. */
interface CargoGraph {
  readonly metadata: CargoMetadata;
  readonly checksums: ReadonlyMap<string, string>;
}

const graphs = new Map<string, CargoGraph>();

function cargoGraph(workspace: string, triple: string): CargoGraph {
  const key = `${workspace} ${triple}`;
  const known = graphs.get(key);
  if (known !== undefined) return known;
  const resolved = runCargo(
    path.join(ROOT, workspace),
    ['metadata', '--format-version', '1', '--locked', '--filter-platform', triple],
    process.env,
  );
  const metadata = Schema.decodeUnknownSync(CargoMetadata)(JSON.parse(resolved), {
    onExcessProperty: 'ignore',
  });
  const lock = Schema.decodeUnknownSync(CargoLock)(
    Bun.TOML.parse(readFileSync(path.join(ROOT, workspace, 'Cargo.lock'), 'utf8')),
    { onExcessProperty: 'ignore' },
  );
  const graph: CargoGraph = {
    metadata: {
      ...metadata,
      // A WebAssembly workspace mirrors a vendored crate under a manifest that names no
      // licence: the crate's own manifest, in `packages/`, does.
      packages: metadata.packages.map((entry) => {
        const vendored = entry.source === null ? vendoredDirectory(entry.manifest_path) : null;
        if (vendored === null || entry.license !== null) return entry;
        const { package: own } = Schema.decodeUnknownSync(VendoredManifest)(
          Bun.TOML.parse(readFileSync(path.join(ROOT, 'packages', vendored, 'Cargo.toml'), 'utf8')),
          { onExcessProperty: 'ignore' },
        );
        return { ...entry, license: own.license };
      }),
    },
    checksums: new Map(
      lock.package.flatMap(({ name, version, checksum }) =>
        checksum === undefined ? [] : [[`${name} ${version}`, checksum] as const],
      ),
    ),
  };
  graphs.set(key, graph);
  return graph;
}

// ---------------------------------------------------------------------------------------------
// JavaScript
// ---------------------------------------------------------------------------------------------

const CODE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const TEST = /\.test\.[jt]sx?$/;
/** A specifier with a scheme names a runtime's builtin or a bundler's virtual module. */
const NOT_FILES = /^(?!file:)[a-z][a-z0-9+.-]*:/;
/** The generated WebAssembly packages, by the workspace under `tools/bazel/wasm` that builds each. */
const WASM_PACKAGE = /^(?:packages|apps\/web\/src)\/([a-z0-9-]+)\/pkg(?:\/|$)/;
const INSTALLED = /(?:^|\/)node_modules\//;

const Dependencies = Schema.optional(Schema.Record(Schema.String, Schema.String));
/** An installed manifest. The dependency policy holds every locked licence to an SPDX expression. */
const PackageManifest = Schema.Struct({
  name: Schema.optional(Schema.String),
  version: Schema.optional(Schema.String),
  license: Schema.optional(Schema.String),
  dependencies: Dependencies,
  optionalDependencies: Dependencies,
  peerDependencies: Dependencies,
});

const Tsconfig = Schema.Struct({
  compilerOptions: Schema.optional(
    Schema.Struct({ jsxImportSource: Schema.optional(Schema.String) }),
  ),
});

const Lockfile = Schema.Struct({
  packages: Schema.Record(
    Schema.String,
    Schema.Struct({ resolution: Schema.Struct({ integrity: Schema.optional(Schema.String) }) }),
  ),
});

function readManifest(directory: string) {
  return Schema.decodeUnknownSync(PackageManifest)(
    JSON.parse(readFileSync(path.join(directory, 'package.json'), 'utf8')),
    { onExcessProperty: 'ignore' },
  );
}

const Exports = Schema.Struct({ exports: Schema.Record(Schema.String, Schema.String) });

/**
 * Where a workspace package exports `specifier` to, for one Bun cannot resolve because its target
 * is a generated WebAssembly package not built here: its manifest's `exports`, read directly.
 */
function exportedPath(specifier: string, directory: string): string | undefined {
  const match = /^(@[a-z0-9-]+\/[a-z0-9-]+)(\/[^?]+)?$/.exec(specifier);
  if (match === null) return undefined;
  const [, name = '', subpath = ''] = match;
  let main: string;
  try {
    main = Bun.resolveSync(name, directory);
  } catch (error) {
    if (!(error instanceof ResolveMessage)) throw error;
    return undefined;
  }
  const owner = packageDirectory(realpathSync(main));
  const { exports } = Schema.decodeUnknownSync(Exports)(
    JSON.parse(readFileSync(path.join(owner, 'package.json'), 'utf8')),
    { onExcessProperty: 'ignore' },
  );
  const target = exports[`.${subpath}`];
  return target === undefined ? undefined : path.join(owner, target);
}

/** The installed package that owns `file`: the nearest manifest above it that names a release. */
function packageDirectory(file: string): string {
  for (let directory = path.dirname(file); ; directory = path.dirname(directory)) {
    if (existsSync(path.join(directory, 'package.json'))) {
      const manifest = readManifest(directory);
      if (manifest.name !== undefined && manifest.version !== undefined) return directory;
    }
    if (directory === path.dirname(directory))
      throw new Error(`${file} belongs to no installed package`);
  }
}

/** The package a module is transpiled against for JSX, which no import statement names. */
function jsxImportSource(file: string, root: string): string | undefined {
  for (let directory = path.dirname(file); directory.startsWith(root); ) {
    const config = path.join(directory, 'tsconfig.json');
    if (existsSync(config)) {
      const { compilerOptions } = Schema.decodeUnknownSync(Tsconfig)(
        Bun.JSONC.parse(readFileSync(config, 'utf8')),
        { onExcessProperty: 'ignore' },
      );
      return compilerOptions?.jsxImportSource;
    }
    directory = path.dirname(directory);
  }
  return undefined;
}

/** Every code file under a directory a module names with a URL, without its tests. */
function codeFiles(directory: string): string[] {
  return readdirSync(directory, { recursive: true, withFileTypes: true }).flatMap((entry) =>
    entry.isFile() && CODE.test(entry.name) && !TEST.test(entry.name)
      ? [path.join(entry.parentPath, entry.name)]
      : [],
  );
}

const transpilers = new Map<string, Bun.Transpiler>();
function transpiler(file: string): Bun.Transpiler {
  const loader = file.endsWith('x') ? (file.endsWith('.tsx') ? 'tsx' : 'jsx') : 'ts';
  const known = transpilers.get(loader);
  if (known !== undefined) return known;
  const created = new Bun.Transpiler({ loader });
  transpilers.set(loader, created);
  return created;
}

/** What Merkur's own modules import: installed packages by directory, WebAssembly ones by workspace. */
interface Imports {
  readonly installed: ReadonlySet<string>;
  readonly wasm: ReadonlySet<string>;
}

function importedPackages(entries: readonly string[], root: string): Imports {
  const installed = new Set<string>();
  const wasm = new Set<string>();
  const errors: string[] = [];
  const seen = new Set<string>();
  const pending = entries.map((entry) => path.join(root, entry));
  const within = (target: string) => path.relative(root, target).split(path.sep).join('/');

  /** Files a path names; an installed or generated package is recorded instead. */
  const place = (target: string): string[] => {
    // A generated package need not be built to be named.
    const generated = WASM_PACKAGE.exec(within(target))?.[1];
    if (generated !== undefined) {
      wasm.add(generated);
      return [];
    }
    if (!existsSync(target)) return [];
    const real = realpathSync(target);
    const relative = within(real);
    if (relative.startsWith('../') || INSTALLED.test(relative)) {
      installed.add(packageDirectory(real));
      return [];
    }
    if (statSync(real).isDirectory()) return relative === '' ? [] : codeFiles(real);
    return CODE.test(real) ? [real] : [];
  };

  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    if (seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(file, 'utf8');
    const directory = path.dirname(file);
    const specifiers = transpiler(file)
      .scan(source)
      .imports.map((imported) => imported.path);
    const jsx = /\.[jt]sx$/.test(file) ? jsxImportSource(file, root) : undefined;
    if (jsx !== undefined) specifiers.push(jsx);
    for (const reference of namedReferences(file, source)) {
      if (reference.kind === 'specifier') specifiers.push(reference.specifier);
      else pending.push(...place(path.resolve(directory, reference.relative)));
    }
    for (const named of specifiers) {
      // Vite's `?worker` and `?url` name how a file is loaded, not another file.
      const specifier = named.replace(/\?.*$/, '');
      if (NOT_FILES.test(specifier)) continue;
      const relative = specifier.startsWith('.') ? path.resolve(directory, specifier) : undefined;
      if (relative !== undefined && WASM_PACKAGE.test(within(relative))) {
        pending.push(...place(relative));
        continue;
      }
      try {
        const target = Bun.resolveSync(specifier, directory);
        // A builtin resolves to its bare name.
        if (path.isAbsolute(target)) pending.push(...place(target));
      } catch (error) {
        if (!(error instanceof ResolveMessage)) throw error;
        const exported = exportedPath(specifier, directory);
        if (exported !== undefined && WASM_PACKAGE.test(within(exported))) {
          pending.push(...place(exported));
          continue;
        }
        errors.push(`${within(file)}: ${named} names nothing`);
      }
    }
  }
  if (errors.length > 0) throw new Error(errors.sort().join('\n'));
  return { installed, wasm };
}

const scanner = new Bun.Transpiler({ loader: 'js' });

/** The packages an installed package's own code imports, whatever export condition reaches it. */
function importedNames(directory: string): Set<string> {
  const names = new Set<string>();
  const files = readdirSync(directory, { recursive: true, withFileTypes: true }).filter(
    (entry) =>
      entry.isFile() &&
      /\.[cm]?js$/.test(entry.name) &&
      !entry.parentPath.slice(directory.length).includes('node_modules'),
  );
  for (const entry of files) {
    let imports: readonly { readonly path: string }[];
    try {
      imports = scanner.scanImports(readFileSync(path.join(entry.parentPath, entry.name), 'utf8'));
    } catch {
      // A file Bun cannot parse is one no bundle of Merkur's loads.
      continue;
    }
    for (const { path: specifier } of imports) {
      if (specifier.startsWith('.') || NOT_FILES.test(specifier)) continue;
      names.add(
        specifier
          .split('/')
          .slice(0, specifier.startsWith('@') ? 2 : 1)
          .join('/'),
      );
    }
  }
  return names;
}

/** An installed package, with the directories of the installed packages it depends on. */
interface Installed {
  readonly name: string;
  readonly version: string;
  readonly license: string | null;
  readonly dependsOn: readonly string[];
}

/** `directories` and every installed package they depend on, by directory. */
function installedClosure(directories: readonly string[]): Map<string, Installed> {
  const packages = new Map<string, Installed>();
  const pending = [...directories];
  for (let directory = pending.pop(); directory !== undefined; directory = pending.pop()) {
    if (packages.has(directory)) continue;
    const manifest = readManifest(directory);
    const { name, version } = manifest;
    if (name === undefined || version === undefined)
      throw new Error(`${directory} names no release`);
    // pnpm links a package's dependencies beside it, in the `node_modules` that holds it.
    const siblings = path.resolve(directory, ...name.split('/').map(() => '..'));
    const declared = Object.keys(manifest.dependencies ?? {});
    // A platform's binary is loaded by a computed name, so each installed one is a dependency.
    const optional = Object.keys(manifest.optionalDependencies ?? {});
    // A peer is often named for its types alone: it is a dependency when the code imports it.
    const imported = importedNames(directory);
    const peers = Object.keys(manifest.peerDependencies ?? {}).filter((peer) => imported.has(peer));
    const dependsOn = new Set<string>();
    for (const dependency of new Set([...declared, ...optional, ...peers])) {
      // pnpm links a platform package it skipped to the workspace root, not into its store.
      const link = path.join(siblings, dependency);
      const linked = existsSync(link) ? realpathSync(link) : undefined;
      if (linked !== undefined && INSTALLED.test(linked)) dependsOn.add(linked);
      else if (declared.includes(dependency))
        throw new Error(`${name} ${version} depends on ${dependency}, which is not installed`);
    }
    packages.set(directory, {
      name,
      version,
      license: manifest.license ?? null,
      dependsOn: [...dependsOn],
    });
    pending.push(...dependsOn);
  }
  return packages;
}

/** The packages `directories` and their installed dependencies are, with pnpm's integrity for each. */
export function javascriptClosure(
  directories: readonly string[],
  integrity: ReadonlyMap<string, string>,
): Closure {
  const packages = installedClosure(directories);
  const purl = (directory: string) => {
    const installed = packages.get(directory);
    if (installed === undefined) throw new Error(`${directory} was not visited`);
    // A package URL writes a scope's `@` percent-encoded.
    const name = installed.name.startsWith('@') ? `%40${installed.name.slice(1)}` : installed.name;
    return `pkg:npm/${name}@${installed.version}`;
  };
  const libraries = [...packages].map(([directory, installed]): Library => {
    const digest = integrity.get(`${installed.name}@${installed.version}`);
    return {
      purl: purl(directory),
      name: installed.name,
      version: installed.version,
      license: installed.license,
      hash:
        digest === undefined
          ? null
          : {
              alg: 'SHA-512',
              content: Buffer.from(digest.replace(/^sha512-/, ''), 'base64').toString('hex'),
            },
      vendored: null,
      buildOnly: false,
      dependsOn: [...new Set(installed.dependsOn.map(purl))].sort(),
    };
  });
  // One release installed against two sets of peers is one component.
  return merge([{ direct: directories.map(purl), libraries }]);
}

/** The directories of the installed packages a bundle of `entries`, in the checkout at `root`, is built from. */
export function bundledPackageDirectories(entries: readonly string[], root = ROOT): string[] {
  return [...installedClosure([...importedPackages(entries, root).installed]).keys()].sort();
}

let lockedIntegrity: Map<string, string> | undefined;
/** pnpm's integrity for every locked package, by `<name>@<version>`. */
function pnpmIntegrity(): Map<string, string> {
  if (lockedIntegrity !== undefined) return lockedIntegrity;
  const { packages } = workspaceLockfile(ROOT, Lockfile);
  lockedIntegrity = new Map(
    Object.entries(packages).flatMap(([key, { resolution }]) =>
      resolution.integrity === undefined ? [] : [[key, resolution.integrity] as const],
    ),
  );
  return lockedIntegrity;
}

// ---------------------------------------------------------------------------------------------
// Runtimes
// ---------------------------------------------------------------------------------------------

function runtime(purl: string, name: string, version: string, license: string): Closure {
  return {
    direct: [purl],
    libraries: [
      { purl, name, version, license, hash: null, vendored: null, buildOnly: false, dependsOn: [] },
    ],
  };
}

const BUN = 'pkg:github/oven-sh/bun@bun-v';

/** The Bun release a compiled executable embeds. */
function bunRuntime(): Closure {
  const version = readFileSync(path.join(ROOT, '.bun-version'), 'utf8').trim();
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('.bun-version names no Bun release');
  return runtime(`${BUN}${version}`, 'bun', version, 'MIT');
}

const Toolchain = Schema.Struct({ toolchain: Schema.Struct({ channel: Schema.String }) });

/** The standard library every Rust executable and WebAssembly module links. */
function rustStandardLibrary(): Closure {
  const { toolchain } = Schema.decodeUnknownSync(Toolchain)(
    Bun.TOML.parse(readFileSync(path.join(ROOT, 'rust-toolchain.toml'), 'utf8')),
    { onExcessProperty: 'ignore' },
  );
  if (!/^\d+\.\d+\.\d+$/.test(toolchain.channel))
    throw new Error('rust-toolchain.toml names no Rust release');
  return runtime(
    `pkg:github/rust-lang/rust@${toolchain.channel}`,
    'rust-std',
    toolchain.channel,
    'MIT OR Apache-2.0',
  );
}

/** `MODULE.bazel`'s `http_archive` pins, by repository name. */
function httpArchives(): Map<string, { url: string; sha256: string; buildFile: string }> {
  const module = readFileSync(path.join(ROOT, 'MODULE.bazel'), 'utf8');
  const archives = new Map<string, { url: string; sha256: string; buildFile: string }>();
  for (const [, body = ''] of module.matchAll(/^http_archive\(\n([\s\S]*?)^\)/gm)) {
    const field = (key: string) => new RegExp(`^\\s*${key} = \\[?"([^"]+)"`, 'm').exec(body)?.[1];
    const name = field('name');
    const url = field('urls');
    const sha256 = field('sha256');
    const buildFile = field('build_file');
    if (name === undefined || url === undefined || sha256 === undefined || buildFile === undefined)
      continue;
    archives.set(name, { url, sha256, buildFile });
  }
  return archives;
}

const GITHUB_ARCHIVE =
  /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/archive\/([0-9a-f]{40})\.tar\.gz$/;
/** A GitHub release's asset: its owner, repository and tag. */
const GITHUB_RELEASE =
  /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/releases\/download\/([^/]+)\/[^/]+$/;
/** The line an archive's build file states its upstream licence on, as an SPDX expression. */
const UPSTREAM_LICENCE = /^# Upstream licence \(scripts\/generate-sbom\.ts\): (.+)$/m;

/** The `@repository//` names a Bazel file's labels use. */
function repositoriesNamed(file: string): string[] {
  return [...file.matchAll(/@([a-z0-9_]+)\/\//g)].flatMap((match) =>
    match[1] === undefined ? [] : [match[1]],
  );
}

/**
 * A WebAssembly package Emscripten compiles from C: the source archives its `BUILD.bazel` names,
 * and those their own build files name, as `MODULE.bazel` pins them (a commit archive, or a
 * release's asset), and the Emscripten release, whose runtime the module links.
 */
function emscriptenPackage(workspace: string): Closure {
  const archives = httpArchives();
  const libraries: Library[] = [];
  const pending = repositoriesNamed(
    readFileSync(path.join(ROOT, workspace, 'BUILD.bazel'), 'utf8'),
  );
  const seen = new Set<string>();
  for (let repository = pending.shift(); repository !== undefined; repository = pending.shift()) {
    if (seen.has(repository)) continue;
    seen.add(repository);
    const archive = archives.get(repository);
    if (archive === undefined) continue;
    const github = GITHUB_ARCHIVE.exec(archive.url) ?? GITHUB_RELEASE.exec(archive.url);
    if (github === null) throw new Error(`${repository} is not a GitHub commit or release archive`);
    const [, owner = '', name = '', version = ''] = github;
    const buildFile = archive.buildFile.replace(/^\/\//, '').replace(':', '/');
    const buildText = readFileSync(path.join(ROOT, buildFile), 'utf8');
    const license = UPSTREAM_LICENCE.exec(buildText)?.[1];
    if (license === undefined) throw new Error(`${buildFile} states no upstream licence`);
    pending.push(...repositoriesNamed(buildText));
    libraries.push({
      purl: `pkg:github/${owner}/${name}@${version}`,
      name,
      version,
      license,
      hash: { alg: 'SHA-256', content: archive.sha256 },
      vendored: null,
      buildOnly: false,
      dependsOn: [],
    });
  }
  if (libraries.length === 0) throw new Error(`${workspace} names no pinned source archive`);
  const version = /^bazel_dep\(name = "emsdk", version = "([^"]+)"\)$/m.exec(
    readFileSync(path.join(ROOT, 'MODULE.bazel'), 'utf8'),
  )?.[1];
  if (version === undefined) throw new Error('MODULE.bazel pins no Emscripten');
  return merge([
    { direct: libraries.map((library) => library.purl), libraries },
    runtime(
      `pkg:github/emscripten-core/emscripten@${version}`,
      'emscripten',
      version,
      'MIT OR NCSA',
    ),
  ]);
}

// ---------------------------------------------------------------------------------------------
// Assets
// ---------------------------------------------------------------------------------------------

/** An asset's executables and bundles, by name. */
type Asset = Readonly<Record<string, () => Closure>>;

function rustProgram(root: string, triple: string): Closure {
  const { metadata, checksums } = cargoGraph('', triple);
  return merge([rustClosure(metadata, checksums, [root]), rustStandardLibrary()]);
}

/** A bundle's packages, and what every WebAssembly package it imports is built from. */
function javascriptBundle(entries: readonly string[]): Closure {
  const { installed, wasm } = importedPackages(entries, ROOT);
  const closures = [javascriptClosure([...installed].sort(), pnpmIntegrity())];
  let rust = false;
  for (const name of [...wasm].sort()) {
    const workspace = `tools/bazel/wasm/${name}`;
    if (!existsSync(path.join(ROOT, workspace, 'Cargo.toml'))) {
      closures.push(emscriptenPackage(workspace));
      continue;
    }
    const { metadata, checksums } = cargoGraph(workspace, WASM_TRIPLE);
    closures.push(rustClosure(metadata, checksums, [`${name}-artifact`]));
    rust = true;
  }
  if (rust) closures.push(rustStandardLibrary());
  return merge(closures);
}

function bunProgram(entries: readonly string[]): Closure {
  return merge([javascriptBundle(entries), bunRuntime()]);
}

function serverEntries(): string[] {
  const migrations = readdirSync(path.join(ROOT, 'apps/server/migrations'))
    .filter((name) => name.endsWith('.ts'))
    .map((name) => `apps/server/migrations/${name}`);
  // What `scripts/build-deployment.ts` compiles: the server, its migrations and the backup tool.
  return ['apps/server/src/index.ts', ...migrations, 'apps/server/scripts/database-backup.ts'];
}

/** The web build's inputs (`apps/web/vite.config.ts`); `index.html` loads `src/main.tsx`. */
const WEB_ENTRIES = ['apps/web/src/main.tsx', 'apps/web/src/sw.ts', 'apps/web/src/legal/orb.ts'];

/** Every release asset that holds code, by its file name. */
export const ASSETS = {
  ...Object.fromEntries(
    RELEASE_PLATFORMS.map((platform): [string, Asset] => [
      `merkur-daemon-${platform}.tar.gz`,
      {
        merkur: () => bunProgram(DAEMON_CLI_ENTRIES),
        'merkur-dataplane': () => rustProgram('merkur-dataplane', TRIPLES[platform]),
        'merkur-image-worker': () => rustProgram('merkur-image-worker', TRIPLES[platform]),
        'merkur-tui': () => rustProgram('merkur-tui', TRIPLES[platform]),
      },
    ]),
  ),
  'deployment.tar.gz': {
    server: () => bunProgram(serverEntries()),
    web: () => javascriptBundle(WEB_ENTRIES),
  },
  // The service hosts and the app host run Linux x64.
  ...Object.fromEntries(
    ['merkur-edge', 'merkur-keyd', 'merkur-stun'].map((name): [string, Asset] => [
      name,
      { [name]: () => rustProgram(name, TRIPLES['linux-x64']) },
    ]),
  ),
  ...Object.fromEntries(
    (['linux-x64', 'linux-arm64'] as const).map((platform): [string, Asset] => [
      `verify-${platform}`,
      { verify: () => bunProgram(['scripts/ci-release-verify.ts']) },
    ]),
  ),
} satisfies Readonly<Record<string, Asset>>;

/** The SBOM's file name for an asset: `merkur-<asset>.cdx.json`, without an archive suffix. */
export function sbomName(asset: string): string {
  const stem = asset.replace(/\.tar\.gz$/, '');
  return `${stem.startsWith('merkur-') ? stem : `merkur-${stem}`}.cdx.json`;
}

// ---------------------------------------------------------------------------------------------
// CycloneDX
// ---------------------------------------------------------------------------------------------

/** The release an SBOM describes. */
export interface ReleaseIdentity {
  readonly version: string;
  readonly commit: string;
}

/** A CycloneDX component for a library, with only the fields that library has. */
interface Component {
  type: 'library' | 'platform';
  'bom-ref': string;
  name: string;
  version: string;
  purl: string;
  scope?: 'excluded';
  hashes?: [Hash];
  licenses?: [{ expression: string }] | [{ license: { name: string } }];
  pedigree?: { notes: string };
}

/** Licence ids joined by SPDX operators: what CycloneDX takes as an expression. */
const SPDX_EXPRESSION = /^[A-Za-z0-9.+-]+(?: (?:AND|OR|WITH) [A-Za-z0-9.+-]+)*$/;

function component(library: Library): Component {
  const entry: Component = {
    type: library.purl.startsWith(BUN) ? 'platform' : 'library',
    'bom-ref': library.purl,
    name: library.name,
    version: library.version,
    purl: library.purl,
  };
  if (library.buildOnly) entry.scope = 'excluded';
  if (library.hash !== null) entry.hashes = [library.hash];
  if (library.license !== null)
    entry.licenses = SPDX_EXPRESSION.test(library.license.replace(/[()]/g, ''))
      ? [{ expression: library.license }]
      : [{ license: { name: library.license } }];
  if (library.vendored !== null)
    entry.pedigree = {
      notes: `Built from packages/${library.vendored}: this release with Merkur's patches.`,
    };
  return entry;
}

/**
 * The CycloneDX 1.6 document for one asset. It carries no time, and its serial number is the
 * name-based UUID of its own content, so one commit writes the same bytes wherever it is built.
 */
export function cyclonedx(
  asset: string,
  release: ReleaseIdentity,
  units: ReadonlyMap<string, Closure>,
): string {
  const all = merge([...units.values()]);
  const unitRef = (unit: string) => `${asset}#${unit}`;
  const names = [...units.keys()].sort();
  const content = {
    metadata: {
      component: {
        type: 'application',
        'bom-ref': asset,
        name: asset,
        version: release.version,
        licenses: [{ license: { id: 'AGPL-3.0-only' } }],
        externalReferences: [
          {
            type: 'vcs',
            url: 'https://github.com/merkursh/merkur',
            comment: `commit ${release.commit}`,
          },
        ],
        components: names.map((unit) => ({
          type: 'application',
          'bom-ref': unitRef(unit),
          name: unit,
          version: release.version,
        })),
      },
    },
    components: all.libraries.map(component),
    dependencies: [
      { ref: asset, dependsOn: names.map(unitRef) },
      ...names.map((unit) => ({ ref: unitRef(unit), dependsOn: units.get(unit)?.direct ?? [] })),
      ...all.libraries.map((library) => ({ ref: library.purl, dependsOn: library.dependsOn })),
    ],
  };
  const document = {
    bomFormat: 'CycloneDX',
    specVersion: '1.6',
    serialNumber: `urn:uuid:${Bun.randomUUIDv5(JSON.stringify(content), 'url')}`,
    version: 1,
    ...content,
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}

/** The release the SBOMs describe, from the release build's environment. */
export function sbomIdentity(env: Readonly<Record<string, string | undefined>>): ReleaseIdentity {
  const version = env.VERSION ?? '';
  if (!/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version))
    throw new Error('VERSION must be the exact vMAJOR.MINOR.PATCH tag');
  const commit = env.COMMIT ?? '';
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('COMMIT must be the full commit');
  return { version, commit };
}

if (import.meta.main) {
  const output = outputArgument('bun run scripts/generate-sbom.ts <absolute output directory>');
  const release = sbomIdentity(process.env);
  mkdirSync(output, { recursive: true });
  for (const [asset, units] of Object.entries(ASSETS)) {
    const closures = new Map(Object.entries(units).map(([unit, closure]) => [unit, closure()]));
    writeFileSync(path.join(output, sbomName(asset)), cyclonedx(asset, release, closures));
    const components = merge([...closures.values()]).libraries.length;
    process.stdout.write(`${sbomName(asset)}: ${components} components\n`);
  }
}
