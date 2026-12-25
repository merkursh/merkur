/**
 * Builds the unsigned deployment the release signs and the app host runs: the compiled
 * server, its bundled migrations, the database backup tool and the web app, precompressed.
 * `//tools/bazel/release:deployment` runs it inside a checkout of the repository, on Linux x64,
 * the server's platform.
 *
 *   bun run scripts/build-deployment.ts <absolute output directory>
 *
 * It reads `MERKUR_BUILD_COMMIT`, which is the deployment's version, the release public key
 * (`MERKUR_RELEASE_MLDSA87_PUBLIC_KEY`), the OPAQUE server key the web build pins
 * (`VITE_MERKUR_OPAQUE_SERVER_PUBLIC_KEY`) and, for a deployment with box hosts, the
 * box-host authority's ML-DSA-87 key it pins (`VITE_MERKUR_BOX_HOST_AUTHORITY_KEY`), which
 * certifies each host's link key; a build without that one creates no boxes. The voice models
 * and their `.br` twins come from `MERKUR_VOICE_MODEL_DIR`.
 */

import '../packages/shared/src/e2e-wasm-bun';
import { copyFileSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { VOICE_MODELS, voiceModelPath } from '@merkur/whisper-wasm/model';
import { installVoiceModels } from '@merkur/whisper-wasm/model-files';
import { Schema } from 'effect';
import { decodeReleasePublicKey } from '../packages/shared/src/release-signature';
import { writeBrotliTwin } from './brotli';
import { outputArgument } from './output-argument';

const ROOT = path.resolve(import.meta.dir, '..');

interface DeploymentInputs {
  readonly commit: string;
  readonly release: string;
  readonly releasePublicKey: string;
  readonly opaquePin: string;
  /** Empty for a deployment with no box host. */
  readonly boxHostAuthorityPin: string;
  /** Holds each voice model beside its `.br` twin. */
  readonly voiceModels: string;
}

/** FIPS 204 ML-DSA-87 public key size. */
const BOX_HOST_AUTHORITY_KEY_BYTES = 2_592;

export function deploymentInputs(
  env: Readonly<Record<string, string | undefined>>,
): DeploymentInputs {
  const commit = env.MERKUR_BUILD_COMMIT ?? '';
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('MERKUR_BUILD_COMMIT is required');
  // The release every daemon of this deployment must run; a deployment is only built for one.
  const release = env.MERKUR_RELEASE ?? '';
  if (!/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(release))
    throw new Error('MERKUR_RELEASE must be the exact vMAJOR.MINOR.PATCH tag');
  const releasePublicKey = env.MERKUR_RELEASE_MLDSA87_PUBLIC_KEY ?? '';
  decodeReleasePublicKey(releasePublicKey);
  const opaquePin = env.VITE_MERKUR_OPAQUE_SERVER_PUBLIC_KEY ?? '';
  const decoded = Buffer.from(opaquePin, 'base64url');
  if (decoded.byteLength !== 32 || decoded.toString('base64url') !== opaquePin)
    throw new Error(
      'VITE_MERKUR_OPAQUE_SERVER_PUBLIC_KEY must be canonical base64url for 32 bytes',
    );
  const boxHostAuthorityPin = env.VITE_MERKUR_BOX_HOST_AUTHORITY_KEY ?? '';
  const boxHostAuthority = Buffer.from(boxHostAuthorityPin, 'base64url');
  if (
    boxHostAuthorityPin !== '' &&
    (boxHostAuthority.byteLength !== BOX_HOST_AUTHORITY_KEY_BYTES ||
      boxHostAuthority.toString('base64url') !== boxHostAuthorityPin)
  )
    throw new Error(
      `VITE_MERKUR_BOX_HOST_AUTHORITY_KEY must be canonical base64url for ${BOX_HOST_AUTHORITY_KEY_BYTES} bytes`,
    );
  const voiceModels = env.MERKUR_VOICE_MODEL_DIR ?? '';
  if (voiceModels === '') throw new Error('MERKUR_VOICE_MODEL_DIR is required');
  return { commit, release, releasePublicKey, opaquePin, boxHostAuthorityPin, voiceModels };
}

async function run(command: readonly string[], env: Record<string, string>): Promise<void> {
  const child = Bun.spawn([...command], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdout: 'inherit',
    stderr: 'inherit',
  });
  const code = await child.exited;
  if (code !== 0) throw new Error(`${command.join(' ')} exited ${code}`);
}

function files(directory: string): string[] {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));
}

/** A `.br` twin beside every file, which the server serves. */
function precompress(directory: string): void {
  for (const file of files(directory)) {
    if (!file.endsWith('.br')) writeBrotliTwin(file, `${file}.br`);
  }
}

const BuildManifest = Schema.Struct({ buildId: Schema.String });

async function build(output: string, inputs: DeploymentInputs): Promise<void> {
  const web = path.join(output, 'web');
  await run(
    [
      process.execPath,
      '--no-env-file',
      'run',
      '--cwd',
      'apps/web',
      'vite',
      'build',
      '--outDir',
      web,
    ],
    {
      MERKUR_VERSION: inputs.commit,
      VITE_MERKUR_OPAQUE_SERVER_PUBLIC_KEY: inputs.opaquePin,
      VITE_MERKUR_BOX_HOST_AUTHORITY_KEY: inputs.boxHostAuthorityPin,
    },
  );
  const { buildId } = Schema.decodeUnknownSync(BuildManifest)(
    JSON.parse(readFileSync(path.join(web, 'merkur-build.json'), 'utf8')),
  );
  precompress(web);
  installVoiceModels(inputs.voiceModels, web);
  for (const model of VOICE_MODELS) {
    copyFileSync(
      path.join(inputs.voiceModels, `${model.file}.br`),
      path.join(web, `${voiceModelPath(model)}.br`),
    );
  }
  // `bun build` inlines `process.env.NODE_ENV` while bundling, as "development" unless the
  // build says otherwise, so the executable never reads the deployment's runtime variable:
  // production HSTS, `upgrade-insecure-requests` and the loopback-origin cookie relaxation
  // key on it. `--conditions=workerd` resolves `@libsql/client` to its pure-JavaScript
  // build, which a standalone executable can embed; the Node build reaches for a native addon.
  const defines = {
    NODE_ENV: 'production',
    MERKUR_BUILD_ID: buildId,
    MERKUR_RELEASE_MLDSA87_PUBLIC_KEY: inputs.releasePublicKey,
    MERKUR_VERSION: inputs.commit,
    MERKUR_RELEASE: inputs.release,
    MERKUR_OPAQUE_WEB_BUILD_PUBLIC_KEY: inputs.opaquePin,
  };
  await run(
    [
      process.execPath,
      'build',
      'apps/server/src/index.ts',
      '--compile',
      '--conditions=workerd',
      '--outfile',
      path.join(output, 'server/server'),
      ...Object.entries(defines).flatMap(([name, value]) => [
        '--define',
        `process.env.${name}=${JSON.stringify(value)}`,
      ]),
    ],
    {},
  );
  // Migrations load after the compiled server starts; the runtime has no node_modules, so
  // their imports are bundled too.
  const migrations = readdirSync(path.join(ROOT, 'apps/server/migrations'))
    .filter((name) => name.endsWith('.ts'))
    .map((name) => `apps/server/migrations/${name}`);
  await run(
    [
      process.execPath,
      'build',
      ...migrations,
      '--target',
      'bun',
      '--root',
      'apps/server/migrations',
      '--outdir',
      path.join(output, 'migrations'),
    ],
    {},
  );
  // The nightly backup's dump tool (deploy/backup), signed with the schema it reads. The
  // server executable runs it as Bun (`BUN_BE_BUN=1`), so the host needs no other runtime.
  await run(
    [
      process.execPath,
      'build',
      'apps/server/scripts/database-backup.ts',
      '--target',
      'bun',
      '--conditions=workerd',
      '--outdir',
      path.join(output, 'tools'),
    ],
    {},
  );
}

if (import.meta.main) {
  const output = outputArgument('bun run scripts/build-deployment.ts <absolute output directory>');
  await build(output, deploymentInputs(process.env));
}
