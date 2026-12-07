import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import { digestFiles, treeFiles } from './content-digest';
import { E2E_OPAQUE_PUBLIC_KEY } from './e2e-opaque-pin';

export function webArtifactInput(root: string, forceEdge: boolean): string {
  const files = [
    'package.json',
    'pnpm-lock.yaml',
    'bunfig.toml',
    'tsconfig.base.json',
    'scripts/e2e-web-artifacts.ts',
    ...treeFiles(root, 'apps/web', true),
    ...treeFiles(root, 'packages', true),
    ...readdirSync(path.join(root, 'apps/server'))
      .filter((file) => file.startsWith('.env'))
      .map((file) => `apps/server/${file}`),
  ];
  return createHash('sha256')
    .update(
      JSON.stringify({
        source: digestFiles(root, files),
        forceEdge,
        publicKey: E2E_OPAQUE_PUBLIC_KEY,
        bun: Bun.version,
        platform: process.platform,
        arch: process.arch,
      }),
    )
    .digest('hex');
}

export function verifyWebArtifact(directory: string, input: string): string {
  const manifest: unknown = JSON.parse(readFileSync(path.join(directory, 'manifest.json'), 'utf8'));
  if (
    typeof manifest !== 'object' ||
    manifest === null ||
    !('input' in manifest) ||
    !('output' in manifest) ||
    manifest.input !== input
  )
    throw new Error(`Web artifact input mismatch: ${directory}`);
  const dist = path.join(directory, 'web');
  if (
    !existsSync(path.join(dist, 'index.html')) ||
    digestFiles(dist, treeFiles(dist, '.')) !== manifest.output
  )
    throw new Error(`Web artifact bytes changed: ${directory}`);
  return dist;
}

/** Publish atomically; concurrent builders validate the winner before discarding their staging tree. */
export function publishWebArtifact(staging: string, directory: string, input: string): string {
  verifyWebArtifact(staging, input);
  try {
    renameSync(staging, directory);
  } catch (error) {
    if (
      !(
        error instanceof Error &&
        'code' in error &&
        (error.code === 'EEXIST' || error.code === 'ENOTEMPTY')
      )
    )
      throw error;
    verifyWebArtifact(directory, input);
    rmSync(staging, { recursive: true });
  }
  return verifyWebArtifact(directory, input);
}

/**
 * Voice input's pinned models, as the release build takes them (`deployment_files` in
 * `tools/bazel/release/BUILD.bazel`): Bazel's `http_file` pins, which CI fetches once through
 * the remote downloader and Bazel checks against their SHA-256. Without them the web build would
 * fetch each model from its upstream host on every build.
 */
const VOICE_MODEL_LABELS = ['@voice_model//file', '@voice_vad_model//file'];

/** One directory holding every voice model, for the web build's `MERKUR_VOICE_MODEL_DIR`. */
async function voiceModelDirectory(
  root: string,
  directory: string,
  signal?: AbortSignal,
): Promise<string> {
  const log = path.join(path.dirname(directory), 'voice-models.log');
  const built = await runLoggedCommand(
    root,
    ['bazel', 'build', ...VOICE_MODEL_LABELS],
    log,
    process.env,
    signal,
  );
  if (built !== 0) throw new Error(`Voice models failed to build: ${log}`);
  const executionRoot = (await bazelOutput(root, ['info', 'execution_root'], signal)).trim();
  // One query expression: cquery takes a single one, so the labels are its union.
  const files = (
    await bazelOutput(root, ['cquery', '--output=files', VOICE_MODEL_LABELS.join(' + ')], signal)
  )
    .split('\n')
    .filter((line) => line !== '');
  if (files.length !== VOICE_MODEL_LABELS.length)
    throw new Error(`Voice models resolved to ${files.length} files`);
  mkdirSync(directory);
  for (const file of files) {
    symlinkSync(path.join(executionRoot, file), path.join(directory, path.basename(file)));
  }
  return directory;
}

/** Builds persist across plans; every server still owns fresh mutable state. */
export async function prepareE2EWebArtifact(
  root: string,
  forceEdge: boolean,
  artifactRoot: string,
  signal?: AbortSignal,
): Promise<string> {
  mkdirSync(artifactRoot, { recursive: true });
  const staging = mkdtempSync(path.join(artifactRoot, '.build-'));
  const input = webArtifactInput(root, forceEdge);
  const directory = path.join(artifactRoot, input);
  if (existsSync(directory)) {
    const dist = verifyWebArtifact(directory, input);
    rmSync(staging, { recursive: true });
    process.stdout.write(`[artifact reused] ${dist}\n`);
    return dist;
  }
  const dist = path.join(staging, 'web');
  const environment: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'HOME', 'TMPDIR', 'CI', 'NO_COLOR'])
    environment[key] = process.env[key];
  environment.VITE_MERKUR_OPAQUE_SERVER_PUBLIC_KEY = E2E_OPAQUE_PUBLIC_KEY;
  environment.VITE_FORCE_EDGE = forceEdge ? '1' : '0';
  const voiceModels = await voiceModelDirectory(root, path.join(staging, 'voice-models'), signal);
  environment.MERKUR_VOICE_MODEL_DIR = voiceModels;
  const code = await runLoggedCommand(
    root,
    ['bun', 'run', '--cwd', 'apps/web', 'build', '--outDir', dist],
    path.join(staging, 'build.log'),
    environment,
    signal,
  );
  if (code !== 0) throw new Error(`E2E web build failed: ${staging}`);
  rmSync(voiceModels, { recursive: true });
  if (webArtifactInput(root, forceEdge) !== input)
    throw new Error('Web build inputs changed during compilation');
  const files = treeFiles(dist, '.');
  const output = digestFiles(dist, files);
  writeFileSync(
    path.join(staging, 'manifest.json'),
    `${JSON.stringify({ input, output, forceEdge })}\n`,
  );
  for (const file of files) chmodSync(path.join(dist, file), 0o444);
  const published = publishWebArtifact(staging, directory, input);
  process.stdout.write(`[artifact built] ${directory}/web\n`);
  return published;
}

/** Runs Bazel in `root` and returns its standard output. */
async function bazelOutput(
  root: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  const child = spawn('bazel', args, {
    cwd: root,
    stdio: ['ignore', 'pipe', 'inherit'],
    signal,
  });
  let output = '';
  child.stdout.on('data', (data: Buffer) => {
    output += data.toString('utf8');
  });
  const code = await new Promise<number>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (exitCode) => resolve(exitCode ?? 1));
  });
  if (code !== 0) throw new Error(`bazel ${args.join(' ')} exited with ${code}`);
  return output;
}

/**
 * Runs `command` in `root`, its output to `logPath` and the console. No child inherits a consumed
 * stdin pipe; an abort or a signal to this process ends the child's whole process group.
 */
async function runLoggedCommand(
  root: string,
  command: readonly string[],
  logPath: string,
  environment: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<number> {
  signal?.throwIfAborted();
  const [executable, ...args] = command;
  if (executable === undefined) throw new Error('empty command');
  process.stdout.write(`[start] ${command.join(' ')}\n`);
  const log = openSync(logPath, 'w');
  const child = spawn(executable === 'bun' ? process.execPath : executable, args, {
    cwd: root,
    env: environment,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  const interrupt = () => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
    }
  };
  signal?.addEventListener('abort', interrupt, { once: true });
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  child.stdout.on('data', (data: Buffer) => {
    writeSync(log, data);
    process.stdout.write(data);
  });
  child.stderr.on('data', (data: Buffer) => {
    writeSync(log, data);
    process.stderr.write(data);
  });
  let spawnError: Error | undefined;
  child.once('error', (error) => {
    spawnError = error;
  });
  const code = await new Promise<number>((resolve) =>
    child.once('close', (exitCode) => resolve(exitCode ?? 1)),
  );
  signal?.removeEventListener('abort', interrupt);
  process.removeListener('SIGINT', interrupt);
  process.removeListener('SIGTERM', interrupt);
  if (spawnError !== undefined) writeSync(log, `${spawnError.message}\n`);
  closeSync(log);
  process.stdout.write(`[${code === 0 ? 'pass' : 'FAIL'}] ${command.join(' ')} — ${logPath}\n`);
  return code;
}
