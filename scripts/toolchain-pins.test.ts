import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { VOICE_MODELS } from '@merkur/whisper-wasm/model';
import { EMSCRIPTEN_VERSION } from './emscripten-distribution';
import { pinnedDigests } from './toolchain-archive';

const ROOT = path.resolve(import.meta.dir, '..');

function read(file: string): string {
  return readFileSync(path.join(ROOT, file), 'utf8');
}

/** Every capture of `pattern` in `file`, which must hold at least one. */
function captures(file: string, pattern: RegExp): string[] {
  const found = [...read(file).matchAll(pattern)].map((match) => match[1] ?? '');
  expect(found.length, `${file} names no version for ${pattern}`).toBeGreaterThan(0);
  return found;
}

test('Bazel builds with the Rust release rust-toolchain.toml names', () => {
  const [channel] = captures('rust-toolchain.toml', /^channel = "([^"]+)"$/gm);
  expect(captures('MODULE.bazel', /versions = \["([^"]+)"\]/g)).toEqual([channel ?? '']);
  for (const archive of captures('MODULE.bazel', /"[a-z-]+-(\d+\.\d+\.\d+)-[a-z0-9_-]+\.tar\.xz"/g))
    expect(archive).toBe(channel ?? '');
  for (const archive of captures(
    'MODULE.bazel',
    /rust-std-(\d+\.\d+\.\d+)-wasm32-unknown-unknown/g,
  ))
    expect(archive).toBe(channel ?? '');
  expect(captures('tools/bazel/rust/BUILD.bazel', /^_RUST_VERSION = "([^"]+)"$/gm)).toEqual([
    channel ?? '',
  ]);
});

test('macOS builds declare the Xcode .xcode-version names', () => {
  const pinned = read('.xcode-version').trim();
  const versions = captures('tools/bazel/BUILD.bazel', /^ {4}version = "([^"]+)",$/gm);
  expect(versions.length).toBe(1);
  // The declared version adds the build, `26.5.0.17F42` for `26.5.0`.
  expect(versions[0]?.startsWith(`${pinned}.`)).toBe(true);
});

test('Bazel and CI run the Bun release .bun-version names', () => {
  const pinned = read('.bun-version').trim();
  expect(captures('tools/bazel/bun/extensions.bzl', /^BUN_VERSION = "([^"]+)"$/gm)).toEqual([
    pinned,
  ]);
  expect(captures('package.json', /"bun-types": "([^"]+)"/g)).toEqual([pinned]);
});

test('the wasm-bindgen CLI is the release of the crate Cargo.lock pins', () => {
  const locked = captures('Cargo.lock', /^name = "wasm-bindgen"\nversion = "([^"]+)"$/gm);
  expect(
    captures('tools/bazel/wasm/extensions.bzl', /^WASM_BINDGEN_VERSION = "([^"]+)"$/gm),
  ).toEqual(locked);
});

test('the Emscripten archives are cut from the release emsdk names', () => {
  expect(captures('MODULE.bazel', /^bazel_dep\(name = "emsdk", version = "([^"]+)"\)$/gm)).toEqual([
    EMSCRIPTEN_VERSION,
  ]);
});

test('MODULE.bazel pins an LLVM and an Emscripten archive for each host the build runs on', () => {
  const module = read('MODULE.bazel');
  for (const rule of ['llvm_distribution', 'emscripten_distribution'])
    expect([...pinnedDigests(module, rule).keys()].sort(), rule).toEqual([
      'Linux-ARM64',
      'Linux-X64',
      'macOS-ARM64',
    ]);
});

test('Bazel installs the browser revisions playwright-core launches', () => {
  // `@playwright/test` → `playwright` → `playwright-core`, each resolved from the last.
  const from = (specifier: string, directory: string) =>
    path.dirname(Bun.resolveSync(`${specifier}/package.json`, directory));
  const core = from('playwright-core', from('playwright', from('@playwright/test', ROOT)));
  const manifest: { browsers: { name: string; revision: string; browserVersion: string }[] } =
    JSON.parse(readFileSync(path.join(core, 'browsers.json'), 'utf8'));
  // WebKit's revision overrides cover only macOS 14 and Ubuntu 20.04, which Bazel does not pin.
  for (const [name, constant] of [
    ['webkit', 'WEBKIT_REVISION'],
    ['firefox', 'FIREFOX_REVISION'],
  ] as const) {
    const [pinned] = captures(
      'tools/bazel/playwright/extensions.bzl',
      new RegExp(`^${constant} = "([^"]+)"$`, 'gm'),
    );
    expect(manifest.browsers.find((entry) => entry.name === name)?.revision, name).toBe(pinned);
  }
  const [revision] = captures(
    'tools/bazel/playwright/extensions.bzl',
    /^CHROMIUM_REVISION = "([^"]+)"$/gm,
  );
  const [version] = captures(
    'tools/bazel/playwright/extensions.bzl',
    /^CHROMIUM_VERSION = "([^"]+)"$/gm,
  );
  for (const name of ['chromium', 'chromium-headless-shell']) {
    const browser = manifest.browsers.find((entry) => entry.name === name);
    expect(browser?.revision, name).toBe(revision);
    expect(browser?.browserVersion, name).toBe(version);
  }
});

test('Bazel downloads the voice models model.ts pins', () => {
  const downloads = [
    ...read('MODULE.bazel').matchAll(
      /^http_file\(\n {4}name = "voice_[a-z_]+",\n {4}downloaded_file_path = "([^"]+)",\n {4}sha256 = "([^"]+)",\n {4}urls = \["([^"]+)"\],\n\)$/gm,
    ),
  ].map(([, file, sha256, upstream]) => ({ file, sha256, upstream }));
  expect(downloads).toEqual(
    VOICE_MODELS.map(({ file, sha256, upstream }) => ({ file, sha256, upstream })),
  );
});

test('Bazel runs the Node release .node-version names', () => {
  const pinned = read('.node-version').trim();
  const archives = captures('MODULE.bazel', /^ {8}"(\d+\.\d+\.\d+)-[a-z0-9_]+": \["node-v/gm);
  expect(archives.length).toBe(4);
  for (const version of archives) expect(version).toBe(pinned);
});
