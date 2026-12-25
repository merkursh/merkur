/**
 * The LLVM the C and C++ toolchain fetches (`tools/bazel/llvm/distribution.bzl`), cut from each
 * official release archive down to the files `@toolchains_llvm`'s repository template and tools
 * directory name, the programs their links resolve to, and LLVM's licence: about 900 MB of a
 * release's 8 GB, 190-235 MB packed. A CI job then downloads that rather than the release's
 * 1.5 GB and decodes none of what it leaves out. `toolchain-archive.ts` says how the archives are
 * packed, pinned and published.
 *
 *   bun run build:llvm-distribution <directory>            write the archives, print each SHA-256
 *   bun run build:llvm-distribution <directory> --publish  and upload them as the release
 */

import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { distribute, fetchVerified, pack, unpack } from './toolchain-archive';

const LLVM_VERSION = '23.1.5';

/** Each host the build runs on: the official archive's platform, SHA-256 and Linux triple. */
const HOSTS = [
  {
    platform: 'macOS-ARM64',
    sha256: 'aba592b4a15e8f90c634c5367b51ec8418b8bcd2829865db331a17dc9418dcff',
    triple: '',
  },
  {
    platform: 'Linux-ARM64',
    sha256: '44f1e4b7a125b2763d56386a199928dd57ec32e151cc6042dce2f7b0da7bb651',
    triple: 'aarch64-unknown-linux-gnu',
  },
  {
    platform: 'Linux-X64',
    sha256: 'f72edb0b36580ece7f52e23858f00c18fad4e87395ea7ad05d7e55c39f8fc78a',
    triple: 'x86_64-unknown-linux-gnu',
  },
] as const;

const PROGRAMS = [
  'clang',
  'clang++',
  'clang-23',
  'clang-cpp',
  'clang-format',
  'clang-tidy',
  'clangd',
  'ld.lld',
  'ld64.lld',
  'lld',
  'llvm-ar',
  'llvm-as',
  'llvm-cov',
  'llvm-dwp',
  'llvm-install-name-tool',
  'llvm-nm',
  'llvm-objcopy',
  'llvm-objdump',
  'llvm-profdata',
  'llvm-ranlib',
  'llvm-readelf',
  'llvm-readobj',
  'llvm-strip',
  'llvm-symbolizer',
  'wasm-ld',
];

const HEADERS = [
  'include/c++',
  'include/__libunwind_config.h',
  'include/libunwind.h',
  'include/libunwind.modulemap',
  'include/unwind.h',
  'include/unwind_arm_ehabi.h',
  'include/unwind_itanium.h',
];

// Darwin's libc++ and libunwind sit in `lib`, beside the LTO plugin Apple's linker loads; Linux
// keeps its libraries and `__config_site` under the target's triple.
const DARWIN = [
  'bin/llvm-libtool-darwin',
  'lib/libc++.a',
  'lib/libc++abi.a',
  'lib/libc++experimental.a',
  'lib/libunwind.a',
  'lib/libLTO.dylib',
];

// A release archive points to LLVM's licence without holding it; the archive holds the text from
// the release's tag at its root, outside every directory the toolchain's globs read.
const LICENSE = {
  url: `https://raw.githubusercontent.com/llvm/llvm-project/llvmorg-${LLVM_VERSION}/llvm/LICENSE.TXT`,
  sha256: '8d85c1057d742e597985c7d4e6320b015a9139385cff4cbae06ffc0ebe89afee',
};

function members(triple: string): string[] {
  return [
    ...PROGRAMS.map((program) => `bin/${program}`),
    ...HEADERS,
    'lib/clang',
    ...(triple === '' ? DARWIN : [`include/${triple}`, `lib/${triple}`]),
  ];
}

async function build(directory: string): Promise<ReadonlyMap<string, string>> {
  const archives = new Map<string, string>();
  for (const { platform, sha256, triple } of HOSTS) {
    const release = `LLVM-${LLVM_VERSION}-${platform}`;
    const download = path.join(directory, `${release}.tar.xz`);
    await fetchVerified(
      `https://github.com/llvm/llvm-project/releases/download/llvmorg-${LLVM_VERSION}/${release}.tar.xz`,
      sha256,
      download,
    );
    const stage = path.join(directory, release);
    rmSync(stage, { recursive: true, force: true });
    mkdirSync(stage);
    await unpack(download, stage, release, { members: members(triple) });
    await fetchVerified(LICENSE.url, LICENSE.sha256, path.join(stage, 'LICENSE.TXT'));
    const output = path.join(directory, `${release}.tar.zst`);
    await pack(stage, output);
    rmSync(stage, { recursive: true });
    archives.set(platform, output);
  }
  return archives;
}

if (import.meta.main) {
  await distribute({
    rule: 'llvm_distribution',
    tag: `toolchain-llvm-${LLVM_VERSION}`,
    title: `LLVM ${LLVM_VERSION} toolchain`,
    notes:
      `The files of LLVM ${LLVM_VERSION}'s release archives that Merkur's C and C++ toolchain ` +
      "uses, with LLVM's licence, written by `scripts/llvm-distribution.ts`.",
    build,
  });
}
