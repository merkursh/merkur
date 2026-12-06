/**
 * Builds `packages/whisper-wasm/pkg/whisper-wasm.{js,wasm}`: whisper.cpp at the
 * pinned commit, compiled with Emscripten (SIMD, pthreads, LTO) and linked with
 * Merkur's shim (`packages/whisper-wasm/src/shim.c`).
 *
 *   bun run scripts/build-whisper-wasm.ts [--source <whisper.cpp checkout>] [--webgpu]
 *
 * Needs `emcmake`, `emcc` and `em++` on PATH (an activated emsdk). Without `--source`
 * the pinned tag is cloned into the build cache; either way the checkout must
 * be exactly the pinned commit. `--webgpu` builds ggml's WebGPU backend in as
 * well, for the backend experiment; the shipped build is one or the other.
 */

import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const WHISPER_CPP_TAG = 'v1.9.6';
export const WHISPER_CPP_COMMIT = '96ec4d9823e9d0211944172da35f9f29134af990';
const WHISPER_CPP_REPOSITORY = 'https://github.com/ggml-org/whisper.cpp';

const ROOT = resolve(import.meta.dir, '..');
const PACKAGE = join(ROOT, 'packages/whisper-wasm');
const OUT = join(PACKAGE, 'pkg');

/** Exactly what `src/index.ts` calls. */
const EXPORTED_FUNCTIONS = [
  '_malloc',
  '_free',
  '_merkur_whisper_load',
  '_merkur_whisper_load_vad',
  '_merkur_whisper_has_speech',
  '_merkur_whisper_pcm',
  '_merkur_whisper_transcribe',
  '_merkur_whisper_text',
  '_merkur_whisper_segments',
  '_merkur_whisper_segment_text',
  '_merkur_whisper_segment_end',
  '_merkur_whisper_free',
];
const EXPORTED_RUNTIME_METHODS = [
  'HEAPU8',
  'HEAPF32',
  'stringToUTF8',
  'lengthBytesUTF8',
  'UTF8ToString',
];
/**
 * The Emscripten options `src/index.ts` passes. Its own hooks (`merkurReadModel`
 * and the rest) are not Emscripten options: the shim's EM_JS reads them off the
 * factory's argument, which is `Module` on the thread that loads and decodes.
 */
const INCOMING_MODULE_API = ['instantiateWasm', 'print', 'printErr'];

async function run(command: readonly string[], cwd: string): Promise<string> {
  const child = Bun.spawn([...command], { cwd, stdout: 'pipe', stderr: 'inherit' });
  const output = await new Response(child.stdout).text();
  const code = await child.exited;
  if (code !== 0) throw new Error(`${command.join(' ')} exited ${code}`);
  return output;
}

async function checkout(source: string | undefined): Promise<string> {
  const directory =
    source ?? join(homedir(), '.cache', 'merkur-whisper-cpp', WHISPER_CPP_COMMIT.slice(0, 12));
  if (source === undefined && !existsSync(join(directory, '.git'))) {
    mkdirSync(directory, { recursive: true });
    await run(
      ['git', 'clone', '--depth', '1', '--branch', WHISPER_CPP_TAG, WHISPER_CPP_REPOSITORY, '.'],
      directory,
    );
  }
  const head = (await run(['git', 'rev-parse', 'HEAD'], directory)).trim();
  if (head !== WHISPER_CPP_COMMIT) {
    throw new Error(`${directory} is at ${head}, not the pinned ${WHISPER_CPP_COMMIT}`);
  }
  return directory;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const sourceIndex = args.indexOf('--source');
  const webgpu = args.includes('--webgpu');
  const source = await checkout(sourceIndex >= 0 ? args[sourceIndex + 1] : undefined);
  const build = join(source, webgpu ? 'build-merkur-webgpu' : 'build-merkur');
  const flags = '-O3 -flto -msimd128 -pthread';

  await run(
    [
      'emcmake',
      'cmake',
      '-S',
      source,
      '-B',
      build,
      '-DCMAKE_BUILD_TYPE=Release',
      '-DBUILD_SHARED_LIBS=OFF',
      '-DWHISPER_BUILD_EXAMPLES=OFF',
      '-DWHISPER_BUILD_TESTS=OFF',
      '-DWHISPER_BUILD_SERVER=OFF',
      '-DWHISPER_WASM_SINGLE_FILE=OFF',
      '-DGGML_WASM_SINGLE_FILE=OFF',
      '-DGGML_NATIVE=OFF',
      // Emscripten reports `x86` by default, which ggml does not recognise: it
      // would build the generic kernels and drop its WASM SIMD quantised ones.
      '-DEMSCRIPTEN_SYSTEM_PROCESSOR=wasm32',
      // Emscripten has no OpenMP runtime; ggml's own threadpool runs on pthreads.
      '-DGGML_OPENMP=OFF',
      `-DGGML_WEBGPU=${webgpu ? 'ON' : 'OFF'}`,
      `-DCMAKE_C_FLAGS=${flags}`,
      `-DCMAKE_CXX_FLAGS=${flags}`,
    ],
    ROOT,
  );
  await run(['cmake', '--build', build, '--target', 'whisper', '--parallel'], ROOT);

  const libraries = (await run(['find', build, '-name', '*.a'], ROOT))
    .split('\n')
    .filter((line) => line.length > 0)
    .sort();
  // The shim is C, compiled by the C driver so its exports keep unmangled names.
  const shim = join(build, 'merkur-shim.o');
  await run(
    [
      'emcc',
      ...flags.split(' '),
      '-c',
      join(PACKAGE, 'src/shim.c'),
      '-I',
      join(source, 'include'),
      '-I',
      join(source, 'ggml/include'),
      '-o',
      shim,
    ],
    ROOT,
  );
  mkdirSync(OUT, { recursive: true });
  await run(
    [
      // whisper.cpp and ggml are C++: the C++ driver links libc++ and libc++abi.
      'em++',
      ...flags.split(' '),
      shim,
      // The libraries reference each other; one group resolves every order.
      '-Wl,--start-group',
      ...libraries,
      '-Wl,--end-group',
      '-o',
      join(OUT, 'whisper-wasm.js'),
      '-sMODULARIZE=1',
      '-sEXPORT_ES6=1',
      '-sEXPORT_NAME=createWhisperModule',
      '-sENVIRONMENT=worker',
      // The voice realm's CSP has no 'unsafe-eval' and no connect-src.
      '-sDYNAMIC_EXECUTION=0',
      '-sFILESYSTEM=0',
      '-sALLOW_MEMORY_GROWTH=1',
      '-sMAXIMUM_MEMORY=2GB',
      '-sSTACK_SIZE=5MB',
      // Pre-spawned at instantiation, so no decode ever waits for a thread.
      "-sPTHREAD_POOL_SIZE=Module['merkurThreads']",
      `-sEXPORTED_FUNCTIONS=${EXPORTED_FUNCTIONS.join(',')}`,
      `-sEXPORTED_RUNTIME_METHODS=${EXPORTED_RUNTIME_METHODS.join(',')}`,
      `-sINCOMING_MODULE_JS_API=${INCOMING_MODULE_API.join(',')}`,
      ...(webgpu ? ['--use-port=emdawnwebgpu', '-sASYNCIFY=0'] : []),
    ],
    ROOT,
  );
  process.stdout.write(`whisper-wasm built into ${OUT}\n`);
}

if (import.meta.main) await main();
