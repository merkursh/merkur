/**
 * The Emscripten whisper-wasm compiles with (`tools/bazel/emscripten/distribution.bzl`), cut from
 * each official release archive down to the files the compile and the link read, with the
 * system libraries the link pulls in already built for LTO: a release ships none, and a runner
 * that builds them spends minutes before the first action that needs one.
 *
 * The libraries are built once, by the packing host's compiler, and are the same bytes in every
 * archive: WebAssembly bitcode does not depend on the host that wrote it. It does record the
 * compiler's path, so they are built at `BUILD_ROOT` on every host, which Linux needs created
 * (`sudo install -d -m 1777 /private/tmp`), and from sources in name order (`sortLibrarySources`). `toolchain-archive.ts` says how the archives are
 * packed, pinned and published.
 *
 *   bun run build:emscripten-distribution <directory>            write the archives, print each SHA-256
 *   bun run build:emscripten-distribution <directory> --publish  and upload them as the release
 */

import { cpSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { distribute, fetchVerified, pack, run, unpack } from './toolchain-archive';

/** The `emsdk` module's version in `MODULE.bazel`; its `revisions.bzl` names the rest. */
export const EMSCRIPTEN_VERSION = '7.0.1';
const REVISION = '9146b21a8350e85c9934cf570f7a6ceb7470623b';

const HOSTS = [
  {
    platform: 'macOS-ARM64',
    archive: 'mac',
    suffix: '-arm64',
    sha256: 'bd00b4bfb30bf025ce9d3df299d9216a3f6e6b54ba6ffb1c1400e916b3b8ea2d',
    host: 'darwin-arm64',
  },
  {
    platform: 'Linux-ARM64',
    archive: 'linux',
    suffix: '-arm64',
    sha256: '7363f0f2516550f83d050befcb8e72f32edf71a5d8e20f64f09102481343841d',
    host: 'linux-arm64',
  },
  {
    platform: 'Linux-X64',
    archive: 'linux',
    suffix: '',
    sha256: 'aebab2ffa9b758d56db9e41adfacb0bf00f95800970c64f5e6a0ae7631066b5c',
    host: 'linux-x64',
  },
] as const;

/** A path that is its own real path on macOS, where `/tmp` is a link, and on Linux alike. */
const BUILD_ROOT = '/private/tmp/merkur-emscripten';

/** What a pthreads, LTO link of whisper-wasm pulls in (`tools/bazel/wasm/whisper-wasm`). */
const LIBRARIES = [
  'crtbegin-mt',
  'libGL-mt-getprocaddr',
  'libal',
  'libc-mt',
  'libc++-mt-noexcept',
  'libc++abi-mt-noexcept',
  'libclang_rt.builtins-mt',
  'libdlmalloc-mt',
  'libemcc-mt',
  'libhtml5',
  'libnoexit',
  'libsockets-mt',
  'libstubs',
];

const PROGRAMS = [
  'clang',
  'clang++',
  'clang-24',
  'lld',
  'llvm-ar',
  'llvm-dwarfdump',
  'llvm-nm',
  'llvm-objcopy',
  'wasm-ctor-eval',
  'wasm-emscripten-finalize',
  'wasm-ld',
  'wasm-metadce',
  'wasm-opt',
  'wasm-split',
  'wasm2js',
];

// `@emsdk`'s template names all of these but `dist`, the bundled JavaScript half of the link,
// which `emcc.py` runs from beside its own real path.
const MEMBERS = [
  ...PROGRAMS.map((program) => `bin/${program}`),
  'lib/clang/24/include',
  'emscripten/LICENSE',
  'emscripten/dist',
  'emscripten/em++.py',
  'emscripten/emar.py',
  'emscripten/embuilder.py',
  'emscripten/emcc.py',
  'emscripten/emscripten-version.txt',
  'emscripten/node_modules',
  'emscripten/src',
  'emscripten/third_party',
  'emscripten/tools',
  // The licences of the system libraries' sources, whose builds the archive holds.
  'emscripten/system/lib/compiler-rt/LICENSE.TXT',
  'emscripten/system/lib/libc/musl/COPYRIGHT',
  'emscripten/system/lib/libcxx/LICENSE.TXT',
  'emscripten/system/lib/libcxxabi/LICENSE.TXT',
  'emscripten/system/lib/llvm-libc/LICENSE.TXT',
];

// Only `emcc --closure` runs the Closure compiler, 82 MB of the release's 95 MB of packages.
const EXCLUDE = [
  '*/__pycache__',
  '*/node_modules/.bin/google-closure-compiler',
  '*/node_modules/google-closure-compiler*',
];

// A release archive holds neither its LLVM's licence nor its Binaryen's; these are the texts at
// the commit `clang --version` prints and the version `wasm-opt --version` does.
const LICENSES = [
  {
    file: 'LLVM-LICENSE.TXT',
    url: 'https://raw.githubusercontent.com/llvm/llvm-project/61c665e40ec9acac38f3163e22c699969ca2ff39/llvm/LICENSE.TXT',
    sha256: '8d85c1057d742e597985c7d4e6320b015a9139385cff4cbae06ffc0ebe89afee',
  },
  {
    file: 'BINARYEN-LICENSE',
    url: 'https://raw.githubusercontent.com/WebAssembly/binaryen/version_133/LICENSE',
    sha256: '64c0d02491e16eced74826440ecd2bcf7722d37fa586faf457b2494293afbffe',
  },
];

/**
 * Has the build take each library's sources in name order. Emscripten lists libc's in the order
 * the file system does, and renames the second of `_Exit.c` and `_exit.c` it meets, so the
 * archive's bytes would depend on the disk it was built on. The packed tools are the release's.
 */
async function sortLibrarySources(systemLibs: string): Promise<void> {
  const [before, after, ...rest] = (await Bun.file(systemLibs).text()).split(
    'for src in self.get_files():',
  );
  if (before === undefined || after === undefined || rest.length > 0) {
    throw new Error(`${systemLibs} no longer lists a library's sources in one place`);
  }
  await Bun.write(systemLibs, `${before}for src in sorted(self.get_files()):${after}`);
}

/** Builds `LIBRARIES` with the release at `archive` and answers the cache that holds them. */
async function buildLibraries(archive: string): Promise<string> {
  rmSync(BUILD_ROOT, { recursive: true, force: true });
  await unpack(archive, BUILD_ROOT, 'install');
  const emscripten = path.join(BUILD_ROOT, 'emscripten');
  const cache = path.join(emscripten, 'cache');
  rmSync(cache, { recursive: true });
  await sortLibrarySources(path.join(emscripten, 'tools/system_libs.py'));
  const config = path.join(BUILD_ROOT, 'embuilder_config');
  await Bun.write(
    config,
    `CACHE = '${cache}'\nBINARYEN_ROOT = '${BUILD_ROOT}'\nLLVM_ROOT = '${BUILD_ROOT}/bin'\n`,
  );
  await run(
    [path.join(emscripten, 'embuilder'), '--em-config', config, '--lto', 'build', ...LIBRARIES],
    { PATH: process.env.PATH, EM_IGNORE_SANITY: '1', EM_NODE_JS: 'empty' },
  );
  return cache;
}

async function build(directory: string): Promise<ReadonlyMap<string, string>> {
  const download = (platform: string) => path.join(directory, `emscripten-${platform}.tar.xz`);
  await Promise.all(
    HOSTS.map((host) =>
      fetchVerified(
        `https://storage.googleapis.com/webassembly/emscripten-releases-builds/${host.archive}/${REVISION}/wasm-binaries${host.suffix}.tar.xz`,
        host.sha256,
        download(host.platform),
      ),
    ),
  );
  const packer = HOSTS.find((host) => host.host === `${process.platform}-${process.arch}`);
  if (packer === undefined) throw new Error('no Emscripten release runs on this host');
  const cache = await buildLibraries(download(packer.platform));

  const archives = await Promise.all(
    HOSTS.map(async ({ platform }) => {
      const name = `emscripten-${EMSCRIPTEN_VERSION}-${platform}`;
      const stage = path.join(directory, name);
      rmSync(stage, { recursive: true, force: true });
      mkdirSync(stage);
      await unpack(download(platform), stage, 'install', { members: MEMBERS, exclude: EXCLUDE });
      cpSync(cache, path.join(stage, 'emscripten/cache'), { recursive: true });
      for (const { file, url, sha256 } of LICENSES)
        await fetchVerified(url, sha256, path.join(stage, file));
      const output = path.join(directory, `${name}.tar.zst`);
      await pack(stage, output);
      rmSync(stage, { recursive: true });
      return [platform, output] as const;
    }),
  );
  rmSync(BUILD_ROOT, { recursive: true });
  return new Map(archives);
}

if (import.meta.main) {
  await distribute({
    rule: 'emscripten_distribution',
    tag: `toolchain-emscripten-${EMSCRIPTEN_VERSION}`,
    title: `Emscripten ${EMSCRIPTEN_VERSION} toolchain`,
    notes:
      `The files of Emscripten ${EMSCRIPTEN_VERSION}'s release archives that Merkur's voice input ` +
      'compiles with, its system libraries built for LTO, and their licences, written by ' +
      '`scripts/emscripten-distribution.ts`.',
    build,
  });
}
