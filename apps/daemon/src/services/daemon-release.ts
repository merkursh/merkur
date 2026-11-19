import { randomUUID } from 'node:crypto';
import { constants, createReadStream, existsSync } from 'node:fs';
import {
  access,
  type FileHandle,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
} from 'node:fs/promises';
import path from 'node:path';
import { createGunzip } from 'node:zlib';
import {
  currentReleasePlatform,
  merkurReleasePublicKey,
  merkurReleaseSequence,
  merkurVersion,
  normalizeUnknownError,
  parseCanonicalReleaseManifest,
  RELEASE_ARTIFACT_MAX_BYTES,
  RELEASE_BOOTSTRAP_MINIMUM_SEQUENCE,
  RELEASE_ENDPOINT_PATH,
  RELEASE_MANIFEST_FILE,
  RELEASE_MANIFEST_MAX_BYTES,
  RELEASE_MANIFEST_MAX_FUTURE_MS,
  RELEASE_MANIFEST_SIGNATURE_FILE,
  RELEASE_SIGNATURE_MAX_BYTES,
  type ReleaseManifest,
  type ReleaseManifestArtifact,
  releaseArtifact,
  releaseFileUrl,
} from '@merkur/shared';
import {
  decodeReleasePublicKey,
  decodeReleaseSignature,
  verifyReleaseManifestSignature,
} from '@merkur/shared/release-signature';
import { compileRequire } from '@merkur/shared/schema-check';
import { Clock, Data, Effect, Predicate, Schedule, type Scope } from 'effect';

import { tryAcquireFileLock } from '../file-lock';
import type { Logger } from '../logger';

const DAEMON_EXECUTABLE_NAME = 'merkur';
const DATAPLANE_EXECUTABLE_NAME = 'merkur-dataplane';
const IMAGE_WORKER_EXECUTABLE_NAME = 'merkur-image-worker';
const TUI_EXECUTABLE_NAME = 'merkur-tui';
const RELEASE_EXECUTABLE_NAMES = new Set([
  DAEMON_EXECUTABLE_NAME,
  DATAPLANE_EXECUTABLE_NAME,
  IMAGE_WORKER_EXECUTABLE_NAME,
  TUI_EXECUTABLE_NAME,
]);
const UPDATE_FETCH_ATTEMPT_TIMEOUT = '10 seconds';
const UPDATE_FETCH_OVERALL_TIMEOUT = '30 seconds';
const UPDATE_FETCH_ATTEMPT_TIMEOUT_MS = 10_000;
const UPDATE_FETCH_OVERALL_TIMEOUT_MS = 30_000;
const UPDATE_FETCH_RETRY_COUNT = 2;
const UPDATE_ARTIFACT_HEADER_TIMEOUT_MS = 10_000;
const UPDATE_ARTIFACT_INACTIVITY_TIMEOUT_MS = 10_000;
const UPDATE_ARTIFACT_ATTEMPT_FLOOR_MS = 30_000;
const UPDATE_ARTIFACT_MINIMUM_BYTES_PER_SECOND = 128 * 1024;
const UPDATE_ARTIFACT_RETRY_OVERHEAD_MS = 2_000;
const RELEASE_TRUST_STATE_FILE = 'release-trust.json';
const RELEASE_HANDOFF_FILE = 'release-handoff';
const RELEASE_TRUST_STATE_TEMP_PREFIX = '.release-trust.json.new-';
const SHA512_HEX_PATTERN = /^[0-9a-f]{128}$/;
const TAR_BLOCK_BYTES = 512;
const TAR_MAX_EXPANDED_BYTES = 1024 * 1024 * 1024;
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: true });
const TEXT_ENCODER = new TextEncoder();

export class DaemonUpdateTransportError extends Data.TaggedError('DaemonUpdateTransportError')<{
  readonly cause: unknown;
  readonly operation: string;
}> {}

export class DaemonUpdateTimeoutError extends Data.TaggedError('DaemonUpdateTimeoutError')<{
  readonly deadlineMs: number;
  readonly operation: string;
}> {}

export class DaemonUpdateHttpError extends Data.TaggedError('DaemonUpdateHttpError')<{
  readonly operation: string;
  readonly status: number;
}> {}

export class DaemonUpdatePayloadError extends Data.TaggedError('DaemonUpdatePayloadError')<{
  readonly message: string;
  readonly operation: string;
}> {}

export class DaemonUpdateTrustError extends Data.TaggedError('DaemonUpdateTrustError')<{
  readonly cause?: unknown;
  readonly message: string;
}> {}

export class DaemonUpdatePersistenceError extends Data.TaggedError('DaemonUpdatePersistenceError')<{
  readonly cause: unknown;
  readonly operation: string;
}> {}

type DaemonUpdateFetchError =
  | DaemonUpdateTransportError
  | DaemonUpdateTimeoutError
  | DaemonUpdateHttpError
  | DaemonUpdatePayloadError;

export type DaemonUpdateFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface VersionedDaemonExecutables {
  readonly daemon: string;
  readonly dataplane: string;
  readonly imageWorker: string;
  readonly tui: string;
}

export interface ReleaseTrustFloor {
  readonly manifestSha512: string | null;
  readonly sequence: number;
}

export interface VerifiedReleaseCandidate {
  readonly artifact: ReleaseManifestArtifact;
  readonly manifest: ReleaseManifest;
  readonly manifestSha512: string;
}

/** The longest `/api/release` answer read: a tag in a one-field object, with room to spare. */
const RELEASE_RESPONSE_MAX_BYTES = 1_024;

/**
 * The release `origin`'s daemons run (`GET /api/release`, a frozen contract).
 *
 * Nothing here is trusted beyond choosing which release to fetch: the manifest for that exact
 * tag, verified against the compiled pin and the rollback floor, is what decides what runs.
 */
export function fetchServerReleaseEffect(
  origin: string,
  fetchImpl: DaemonUpdateFetch = globalThis.fetch,
): Effect.Effect<string, DaemonUpdateFetchError> {
  const operation = 'release-lookup';
  return updaterGet(fetchImpl, new URL(RELEASE_ENDPOINT_PATH, origin).href, operation, (response) =>
    readBoundedResponseEffect(response, RELEASE_RESPONSE_MAX_BYTES, operation).pipe(
      Effect.flatMap((bytes) =>
        Effect.tryPromise({
          try: async () => {
            // Loaded here: its validator library would cost every CLI start, help included.
            const { ReleaseResponse } = await import('@merkur/shared/api-schema');
            const answer = JSON.parse(TEXT_DECODER.decode(bytes));
            return compileRequire(ReleaseResponse, 'malformed release answer')(answer).release;
          },
          catch: () =>
            new DaemonUpdatePayloadError({
              message: 'release answer is not {"release": "<tag>"}',
              operation,
            }),
        }),
      ),
    ),
  );
}

/** The release directory every installed version lives in, by its tag. */
export function releaseVersionDirectory(installRoot: string, version: string): string {
  return path.join(installRoot, 'versions', version);
}

/**
 * Puts `release` from `origin`'s store into `versions/<release>`, verified, without running
 * it: what a daemon does when its server announces the next release, and again at the
 * cutover if it was not done before. Staging publishes executables and their verified
 * identity together through a sibling-directory rename; both must be present to reuse it.
 */
export function stageReleaseEffect(input: {
  readonly logger: Logger;
  readonly installRoot: string;
  readonly origin: string;
  readonly release: string;
}): Effect.Effect<string, Error> {
  return Effect.gen(function* () {
    const versionDirectory = releaseVersionDirectory(input.installRoot, input.release);
    if (yield* isStagedEffect(versionDirectory)) return versionDirectory;

    const platform = currentReleasePlatform();
    if (platform === null) {
      return yield* new DaemonUpdateTrustError({
        message: `no release artifacts for ${process.platform}-${process.arch}`,
      });
    }
    const consumerSequence = merkurReleaseSequence();
    if (consumerSequence < RELEASE_BOOTSTRAP_MINIMUM_SEQUENCE) {
      return yield* new DaemonUpdateTrustError({
        message: 'daemon release sequence is not embedded; refusing release trust',
      });
    }
    const candidate = yield* loadVerifiedReleaseCandidateEffect({
      origin: input.origin,
      consumerSequence,
      consumerVersion: merkurVersion(),
      expectedVersion: input.release,
      now: yield* Clock.currentTimeMillis,
      platform,
      publicKeyBase64url: merkurReleasePublicKey(),
      trustFloor: yield* readReleaseTrustFloorEffect(input.installRoot, consumerSequence),
    });
    yield* stageVerifiedReleaseEffect({
      installRoot: input.installRoot,
      candidate,
      artifactUrl: releaseFileUrl(input.origin, input.release, candidate.artifact.name),
    });
    input.logger.info('daemon_release_staged', {
      release: input.release,
      sequence: candidate.manifest.sequence,
    });
    return versionDirectory;
  });
}

/**
 * Stages one release whose manifest has already been verified: streams the artifact through
 * the manifest's size and SHA-512 checks and extracts it into `versions/<version>` through a
 * sibling directory renamed into place. The rollback floor rises only when a release goes live
 * (`activateReleaseEffect`), so a staged release that never does cannot refuse the live one.
 *
 * Shared by staging, which downloads from the server's store, and `setup`, which reads the
 * tarball the installer already fetched through a `file:` URL. One pipeline, so the first
 * install is held to exactly the checks every later update is.
 */
export function stageVerifiedReleaseEffect(input: {
  readonly installRoot: string;
  readonly candidate: VerifiedReleaseCandidate;
  readonly artifactUrl: string;
}): Effect.Effect<void, Error> {
  return Effect.gen(function* () {
    const { candidate, installRoot } = input;
    const version = candidate.manifest.version;
    const versionDirectory = releaseVersionDirectory(installRoot, version);
    if (yield* isStagedEffect(versionDirectory)) return;
    const downloadDirectory = path.join(installRoot, 'tmp', `${version}-${randomUUID()}`);
    const versionsDirectory = path.join(installRoot, 'versions');
    const stagingDirectory = path.join(versionsDirectory, `.staging-${randomUUID()}`);
    yield* Effect.acquireUseRelease(
      Effect.tryPromise({
        try: async () => {
          await mkdir(downloadDirectory, { recursive: true, mode: 0o700 });
          await mkdir(versionsDirectory, { recursive: true, mode: 0o700 });
          await mkdir(stagingDirectory, { mode: 0o700 });
        },
        catch: normalizeUnknownError,
      }),
      () =>
        Effect.gen(function* () {
          const artifactPath = path.join(downloadDirectory, candidate.artifact.name);
          yield* downloadReleaseArtifactToFileEffect(
            input.artifactUrl,
            artifactPath,
            candidate.artifact,
          );
          yield* extractTarballEffect(artifactPath, stagingDirectory);
          yield* verifyVersionedDaemonExecutablesEffect(
            resolveVersionedDaemonExecutables(stagingDirectory),
          );
          yield* writeReleaseTrustStateEffect(stagingDirectory, {
            manifestSha512: candidate.manifestSha512,
            sequence: candidate.manifest.sequence,
          });
          yield* withReleaseTrustLockEffect(
            installRoot,
            Effect.gen(function* () {
              if (yield* isStagedEffect(versionDirectory)) return;
              yield* Effect.tryPromise({
                try: async () => {
                  await rm(versionDirectory, { recursive: true, force: true });
                  await rename(stagingDirectory, versionDirectory);
                },
                catch: normalizeUnknownError,
              });
            }),
          );
        }),
      () =>
        Effect.tryPromise({
          try: async () => {
            await rm(stagingDirectory, { recursive: true, force: true });
            await rm(downloadDirectory, { recursive: true, force: true });
          },
          catch: normalizeUnknownError,
        }).pipe(Effect.ignore),
    );
  });
}

/** Holds the actual installed executable's release while its daemon scope is alive. */
export const acquireReleaseOwnershipEffect = Effect.fnUntraced(function* (
  installRoot: string,
  executable: string,
): Effect.fn.Return<void, Error, Scope.Scope> {
  const { directory, root } = yield* Effect.tryPromise({
    try: async () => ({
      directory: path.dirname(await realpath(executable)),
      root: await realpath(installRoot),
    }),
    catch: normalizeUnknownError,
  });
  // Source builds run Bun outside the versioned install tree.
  if (path.dirname(directory) !== path.join(root, 'versions')) return;
  yield* Effect.acquireRelease(
    withReleaseTrustLockEffect(
      installRoot,
      Effect.tryPromise({
        try: async () => {
          const owner = await tryAcquireFileLock(path.join(directory, '.owner.lock'), 'shared');
          if (owner === null) throw new Error('release is being pruned');
          try {
            await clearReleaseHandoff(installRoot, path.basename(directory));
            return owner;
          } catch (error) {
            await owner.close();
            throw error;
          }
        },
        catch: normalizeUnknownError,
      }),
    ),
    (owner) => Effect.promise(() => owner.close()),
  );
});

/**
 * Points `current` at a staged release, which is what every later start runs: the service
 * unit, `bin/merkur` and the shell integration all go through it. Under the same release
 * lock, removes inactive releases only when their ownership lock can be held exclusively.
 */
export function activateReleaseEffect(input: {
  readonly logger: Logger;
  readonly installRoot: string;
  readonly versionDirectory: string;
  readonly handoff?: true;
}): Effect.Effect<void, Error> {
  return Effect.gen(function* () {
    yield* withReleaseTrustLockEffect(
      input.installRoot,
      Effect.gen(function* () {
        yield* verifyVersionedDaemonExecutablesEffect(
          resolveVersionedDaemonExecutables(input.versionDirectory),
        );
        const identity = yield* readStagedReleaseIdentityEffect(input.versionDirectory);
        const floor = yield* readReleaseTrustFloorEffect(
          input.installRoot,
          merkurReleaseSequence(),
        );
        if (identity.sequence < floor.sequence) {
          return yield* new DaemonUpdateTrustError({
            message: `release sequence ${identity.sequence} is below rollback floor ${floor.sequence}`,
          });
        }
        if (
          identity.sequence === floor.sequence &&
          floor.manifestSha512 !== null &&
          identity.manifestSha512 !== floor.manifestSha512
        ) {
          return yield* new DaemonUpdateTrustError({
            message: 'refusing a different manifest at the persisted release sequence',
          });
        }
        // The floor rises as the release goes live, under the same lock as the swap below.
        yield* writeReleaseTrustStateEffect(input.installRoot, identity);
        if (input.handoff) {
          yield* Effect.tryPromise({
            try: async () => {
              const handle = await open(
                path.join(input.installRoot, RELEASE_HANDOFF_FILE),
                'w',
                0o600,
              );
              try {
                await handle.writeFile(path.basename(input.versionDirectory));
                await handle.sync();
              } finally {
                await handle.close();
              }
            },
            catch: normalizeUnknownError,
          });
          yield* syncDirectoryEffect(input.installRoot);
        }
        yield* swapCurrentSymlinkTargetEffect(input.installRoot, input.versionDirectory);
        yield* pruneEffect(input.installRoot, path.basename(input.versionDirectory), input.logger);
      }),
    );
  });
}

async function readReleaseHandoff(installRoot: string): Promise<string | null> {
  try {
    return await readFile(path.join(installRoot, RELEASE_HANDOFF_FILE), 'utf8');
  } catch (error) {
    if (Predicate.isObject(error) && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
}

async function clearReleaseHandoff(installRoot: string, release: string): Promise<void> {
  if ((await readReleaseHandoff(installRoot)) === release)
    await rm(path.join(installRoot, RELEASE_HANDOFF_FILE), { force: true });
}

export function clearReleaseHandoffEffect(installRoot: string, release: string) {
  return withReleaseTrustLockEffect(
    installRoot,
    Effect.tryPromise({
      try: () => clearReleaseHandoff(installRoot, release),
      catch: normalizeUnknownError,
    }),
  );
}

function isStagedEffect(versionDirectory: string): Effect.Effect<boolean, Error> {
  return verifyVersionedDaemonExecutablesEffect(
    resolveVersionedDaemonExecutables(versionDirectory),
  ).pipe(
    Effect.andThen(readStagedReleaseIdentityEffect(versionDirectory)),
    Effect.as(true),
    Effect.catch(() => Effect.succeed(false)),
  );
}

export function downloadEffect(
  url: string,
  fetchImpl: DaemonUpdateFetch = globalThis.fetch,
  maximumBytes = RELEASE_ARTIFACT_MAX_BYTES,
): Effect.Effect<Uint8Array, DaemonUpdateFetchError> {
  const operation = 'release-asset-download';
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes <= 0) {
    return Effect.fail(
      new DaemonUpdatePayloadError({
        message: 'release download limit must be a positive safe integer',
        operation,
      }),
    );
  }
  return updaterGet(fetchImpl, url, operation, (response) => {
    const contentLength = response.headers.get('content-length');
    if (contentLength !== null) {
      const declaredLength = Number(contentLength);
      if (
        !/^\d+$/.test(contentLength) ||
        !Number.isSafeInteger(declaredLength) ||
        declaredLength > maximumBytes
      ) {
        return Effect.fail(
          new DaemonUpdatePayloadError({
            message: `release asset exceeds ${maximumBytes} bytes`,
            operation,
          }),
        );
      }
    }
    return readBoundedResponseEffect(response, maximumBytes, operation);
  });
}

/**
 * Stream one signed release artifact to an exclusive temporary file, verify it
 * while writing, and publish it with one same-directory rename.
 *
 * The manifest owns the exact byte count and SHA-512 digest. No full-artifact
 * buffer exists: steady-state memory is one fetch chunk plus the runtime's
 * socket buffering, independent of archive size.
 */
export function downloadReleaseArtifactToFileEffect(
  url: string,
  destinationPath: string,
  artifact: ReleaseManifestArtifact,
  fetchImpl: DaemonUpdateFetch = globalThis.fetch,
): Effect.Effect<
  void,
  DaemonUpdateFetchError | DaemonUpdateTrustError | DaemonUpdatePersistenceError
> {
  const operation = 'release-asset-download';
  if (!Number.isSafeInteger(artifact.size) || artifact.size <= 0) {
    return Effect.fail(
      new DaemonUpdatePayloadError({
        message: 'release artifact size must be a positive safe integer',
        operation,
      }),
    );
  }
  if (!SHA512_HEX_PATTERN.test(artifact.sha512)) {
    return Effect.fail(
      new DaemonUpdateTrustError({ message: `invalid SHA-512 for ${artifact.name}` }),
    );
  }

  const attemptTimeoutMs = artifactAttemptTimeoutMs(artifact.size);
  const attempt = Effect.tryPromise({
    try: (signal) =>
      streamReleaseArtifactAttempt({
        artifact,
        attemptTimeoutMs,
        destinationPath,
        fetchImpl,
        operation,
        signal,
        url,
      }),
    catch: (cause) => classifyArtifactDownloadFailure(cause, operation),
  });
  const overallTimeoutMs =
    attemptTimeoutMs * (UPDATE_FETCH_RETRY_COUNT + 1) + UPDATE_ARTIFACT_RETRY_OVERHEAD_MS;

  return attempt.pipe(
    Effect.retry({
      times: UPDATE_FETCH_RETRY_COUNT,
      schedule: Schedule.exponential('200 millis'),
      while: isTransientArtifactDownloadError,
    }),
    Effect.timeoutOrElse({
      duration: `${overallTimeoutMs} millis`,
      orElse: () =>
        Effect.fail(
          new DaemonUpdateTimeoutError({
            deadlineMs: overallTimeoutMs,
            operation,
          }),
        ),
    }),
  );
}

interface StreamReleaseArtifactAttemptInput {
  readonly artifact: ReleaseManifestArtifact;
  readonly attemptTimeoutMs: number;
  readonly destinationPath: string;
  readonly fetchImpl: DaemonUpdateFetch;
  readonly operation: string;
  readonly signal: AbortSignal;
  readonly url: string;
}

async function streamReleaseArtifactAttempt(
  input: StreamReleaseArtifactAttemptInput,
): Promise<void> {
  const temporaryPath = `${input.destinationPath}.part-${process.pid}-${randomUUID()}`;
  const controller = new AbortController();
  const abortFromParent = (): void => controller.abort(input.signal.reason);
  input.signal.addEventListener('abort', abortFromParent, { once: true });
  if (input.signal.aborted) abortFromParent();

  let deadline: ReturnType<typeof setTimeout> | undefined;
  const armDeadline = (deadlineMs: number): void => {
    if (deadline !== undefined) clearTimeout(deadline);
    deadline = setTimeout(() => {
      controller.abort(new DaemonUpdateTimeoutError({ deadlineMs, operation: input.operation }));
    }, deadlineMs);
  };
  const overallDeadline = setTimeout(() => {
    controller.abort(
      new DaemonUpdateTimeoutError({
        deadlineMs: input.attemptTimeoutMs,
        operation: input.operation,
      }),
    );
  }, input.attemptTimeoutMs);

  let file: FileHandle | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let published = false;
  try {
    file = await persistencePromise(open(temporaryPath, 'wx', 0o600), input.operation);
    armDeadline(UPDATE_ARTIFACT_HEADER_TIMEOUT_MS);
    const response = await input.fetchImpl(input.url, {
      headers: { 'user-agent': 'merkur-daemon-updater' },
      signal: controller.signal,
    });
    reader = response.body?.getReader();
    if (!response.ok) {
      throw new DaemonUpdateHttpError({ operation: input.operation, status: response.status });
    }
    validateArtifactContentLength(response, input.artifact, input.operation);

    const hasher = new Bun.CryptoHasher('sha512');
    let total = 0;
    armDeadline(UPDATE_ARTIFACT_INACTIVITY_TIMEOUT_MS);
    if (reader !== undefined) {
      while (true) {
        const next = await readStreamWithAbort(reader, controller.signal);
        if (next.done) break;
        if (next.value.byteLength === 0) continue;
        total += next.value.byteLength;
        if (total > input.artifact.size) {
          throw new DaemonUpdatePayloadError({
            message: `release asset exceeds ${input.artifact.size} bytes`,
            operation: input.operation,
          });
        }
        hasher.update(next.value);
        await persistencePromise(writeEntireChunk(file, next.value), input.operation);
        armDeadline(UPDATE_ARTIFACT_INACTIVITY_TIMEOUT_MS);
      }
    }

    if (total !== input.artifact.size) {
      throw new DaemonUpdateTrustError({
        message: `${input.artifact.name} has ${total} bytes; expected ${input.artifact.size}`,
      });
    }
    const digest = hasher.digest('hex');
    if (digest !== input.artifact.sha512) {
      throw new DaemonUpdateTrustError({
        message: `SHA-512 mismatch for ${input.artifact.name}`,
      });
    }
    await persistencePromise(file.sync(), input.operation);
    await persistencePromise(file.close(), input.operation);
    file = undefined;
    await persistencePromise(rename(temporaryPath, input.destinationPath), input.operation);
    published = true;
  } finally {
    if (deadline !== undefined) clearTimeout(deadline);
    clearTimeout(overallDeadline);
    input.signal.removeEventListener('abort', abortFromParent);
    if (!published) {
      try {
        await reader?.cancel('release download did not commit');
      } catch {
        // Preserve the primary download, trust, timeout, or interruption error.
      }
      try {
        await file?.close();
      } catch {
        // `rm` below is still attempted after a close failure.
      }
      await persistencePromise(rm(temporaryPath, { force: true }), input.operation);
    }
    reader?.releaseLock();
  }
}

function artifactAttemptTimeoutMs(expectedBytes: number): number {
  return Math.max(
    UPDATE_ARTIFACT_ATTEMPT_FLOOR_MS,
    UPDATE_ARTIFACT_HEADER_TIMEOUT_MS +
      Math.ceil((expectedBytes / UPDATE_ARTIFACT_MINIMUM_BYTES_PER_SECOND) * 1_000),
  );
}

function validateArtifactContentLength(
  response: Response,
  artifact: ReleaseManifestArtifact,
  operation: string,
): void {
  const contentLength = response.headers.get('content-length');
  if (contentLength === null) return;
  const declaredLength = Number(contentLength);
  if (!/^\d+$/.test(contentLength) || !Number.isSafeInteger(declaredLength)) {
    throw new DaemonUpdatePayloadError({
      message: 'release asset has an invalid content-length',
      operation,
    });
  }
  if (declaredLength !== artifact.size) {
    throw new DaemonUpdatePayloadError({
      message: `release asset declares ${declaredLength} bytes; expected ${artifact.size}`,
      operation,
    });
  }
}

async function writeEntireChunk(file: FileHandle, chunk: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < chunk.byteLength) {
    const { bytesWritten } = await file.write(chunk, offset, chunk.byteLength - offset);
    if (bytesWritten <= 0) throw new Error('release artifact write made no progress');
    offset += bytesWritten;
  }
}

function readStreamWithAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const aborted = (): void => reject(signal.reason);
    signal.addEventListener('abort', aborted, { once: true });
    reader.read().then(
      (result) => {
        signal.removeEventListener('abort', aborted);
        resolve(result);
      },
      (cause: unknown) => {
        signal.removeEventListener('abort', aborted);
        reject(cause);
      },
    );
  });
}

function classifyArtifactDownloadFailure(
  cause: unknown,
  operation: string,
): DaemonUpdateFetchError | DaemonUpdateTrustError | DaemonUpdatePersistenceError {
  if (
    cause instanceof DaemonUpdateTransportError ||
    cause instanceof DaemonUpdateTimeoutError ||
    cause instanceof DaemonUpdateHttpError ||
    cause instanceof DaemonUpdatePayloadError ||
    cause instanceof DaemonUpdateTrustError ||
    cause instanceof DaemonUpdatePersistenceError
  ) {
    return cause;
  }
  return new DaemonUpdateTransportError({ cause, operation });
}

function isTransientArtifactDownloadError(
  error: DaemonUpdateFetchError | DaemonUpdateTrustError | DaemonUpdatePersistenceError,
): error is DaemonUpdateFetchError {
  return (
    error._tag !== 'DaemonUpdateTrustError' &&
    error._tag !== 'DaemonUpdatePersistenceError' &&
    isTransientUpdateFetchError(error)
  );
}

async function persistencePromise<A>(promise: Promise<A>, operation: string): Promise<A> {
  try {
    return await promise;
  } catch (cause) {
    throw new DaemonUpdatePersistenceError({ cause, operation });
  }
}

function updaterGet<A>(
  fetchImpl: DaemonUpdateFetch,
  url: string,
  operation: string,
  decode: (response: Response) => Effect.Effect<A, DaemonUpdateFetchError>,
): Effect.Effect<A, DaemonUpdateFetchError> {
  const attempt = Effect.acquireUseRelease(
    Effect.sync(() => new AbortController()),
    (controller) =>
      Effect.tryPromise({
        try: () =>
          fetchImpl(url, {
            headers: { 'user-agent': 'merkur-daemon-updater' },
            signal: controller.signal,
          }),
        catch: (cause) => new DaemonUpdateTransportError({ cause, operation }),
      }).pipe(
        Effect.flatMap((response) => {
          if (!response.ok) {
            return Effect.fail(
              new DaemonUpdateHttpError({
                operation,
                status: response.status,
              }),
            );
          }
          return decode(response);
        }),
      ),
    (controller) =>
      Effect.sync(() => {
        if (!controller.signal.aborted) {
          controller.abort();
        }
      }),
  ).pipe(
    Effect.timeoutOrElse({
      duration: UPDATE_FETCH_ATTEMPT_TIMEOUT,
      orElse: () =>
        Effect.fail(
          new DaemonUpdateTimeoutError({
            deadlineMs: UPDATE_FETCH_ATTEMPT_TIMEOUT_MS,
            operation,
          }),
        ),
    }),
  );

  return attempt.pipe(
    Effect.retry({
      times: UPDATE_FETCH_RETRY_COUNT,
      schedule: Schedule.exponential('200 millis'),
      while: isTransientUpdateFetchError,
    }),
    Effect.timeoutOrElse({
      duration: UPDATE_FETCH_OVERALL_TIMEOUT,
      orElse: () =>
        Effect.fail(
          new DaemonUpdateTimeoutError({
            deadlineMs: UPDATE_FETCH_OVERALL_TIMEOUT_MS,
            operation,
          }),
        ),
    }),
  );
}

function isTransientUpdateFetchError(error: DaemonUpdateFetchError): boolean {
  return (
    error instanceof DaemonUpdateTransportError ||
    error instanceof DaemonUpdateTimeoutError ||
    (error instanceof DaemonUpdateHttpError && isTransientHttpStatus(error.status))
  );
}

function isTransientHttpStatus(status: number): boolean {
  return (
    status === 408 ||
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504
  );
}

function readBoundedResponseEffect(
  response: Response,
  maximumBytes: number,
  operation: string,
): Effect.Effect<Uint8Array, DaemonUpdateFetchError> {
  return Effect.tryPromise({
    try: async () => {
      const reader = response.body?.getReader();
      if (reader === undefined) return new Uint8Array(0);
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const next = await reader.read();
          if (next.done) break;
          total += next.value.byteLength;
          if (total > maximumBytes) {
            await reader.cancel('release asset exceeded the byte limit');
            throw new DaemonUpdatePayloadError({
              message: `release asset exceeds ${maximumBytes} bytes`,
              operation,
            });
          }
          chunks.push(next.value);
        }
      } finally {
        reader.releaseLock();
      }

      const result = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        result.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return result;
    },
    catch: (cause) =>
      cause instanceof DaemonUpdatePayloadError
        ? cause
        : new DaemonUpdateTransportError({ cause, operation }),
  });
}

export function verifyReleaseCandidateEffect(input: {
  readonly consumerSequence: number;
  readonly consumerVersion: string;
  readonly expectedVersion: string;
  readonly manifestBytes: Uint8Array;
  readonly now: number;
  readonly platform: Parameters<typeof releaseArtifact>[1];
  readonly publicKeyBase64url: string;
  readonly signatureBytes: Uint8Array;
  readonly trustFloor: ReleaseTrustFloor;
}): Effect.Effect<VerifiedReleaseCandidate, DaemonUpdateTrustError> {
  return Effect.try({
    try: () => {
      const manifest = parseCanonicalReleaseManifest(input.manifestBytes);
      if (manifest.version !== input.expectedVersion) {
        throw new Error('signed release version does not match the requested release');
      }
      if (!Number.isSafeInteger(input.now) || input.now <= 0 || input.now >= manifest.expiresAt) {
        throw new Error('signed release manifest is expired');
      }
      if (manifest.expiresAt - input.now > RELEASE_MANIFEST_MAX_FUTURE_MS) {
        throw new Error('signed release manifest expiry exceeds the 30-day trust window');
      }
      if (
        !Number.isSafeInteger(input.consumerSequence) ||
        input.consumerSequence < manifest.minimumSequence
      ) {
        throw new Error(`release requires installed sequence ${manifest.minimumSequence} or newer`);
      }
      const publicKey = decodeReleasePublicKey(input.publicKeyBase64url);
      let signature: Uint8Array | undefined;
      try {
        const signatureText = TEXT_DECODER.decode(input.signatureBytes);
        signature = decodeReleaseSignature(signatureText);
        if (!verifyReleaseManifestSignature(input.manifestBytes, signature, publicKey)) {
          throw new Error('ML-DSA-87 release signature verification failed');
        }
      } finally {
        publicKey.fill(0);
        signature?.fill(0);
      }

      const manifestSha512 = sha512Hex(input.manifestBytes);
      if (manifest.sequence < input.trustFloor.sequence) {
        throw new Error(
          `release sequence ${manifest.sequence} is below rollback floor ${input.trustFloor.sequence}`,
        );
      }
      if (
        manifest.sequence === input.consumerSequence &&
        manifest.version !== input.consumerVersion
      ) {
        throw new Error('release sequence was reused for a different version');
      }
      if (
        manifest.sequence === input.trustFloor.sequence &&
        input.trustFloor.manifestSha512 !== null &&
        input.trustFloor.manifestSha512 !== manifestSha512
      ) {
        throw new Error('release sequence was reused for a different signed manifest');
      }

      return {
        artifact: releaseArtifact(manifest, input.platform),
        manifest,
        manifestSha512,
      };
    },
    catch: (cause) =>
      new DaemonUpdateTrustError({
        cause,
        message: cause instanceof Error ? cause.message : 'release trust verification failed',
      }),
  });
}

export function loadVerifiedReleaseCandidateEffect(input: {
  readonly origin: string;
  readonly consumerSequence: number;
  readonly consumerVersion: string;
  readonly expectedVersion: string;
  readonly now: number;
  readonly platform: Parameters<typeof releaseArtifact>[1];
  readonly publicKeyBase64url: string;
  readonly trustFloor: ReleaseTrustFloor;
}): Effect.Effect<VerifiedReleaseCandidate, DaemonUpdateFetchError | DaemonUpdateTrustError> {
  return Effect.acquireUseRelease(
    Effect.all(
      [
        downloadEffect(
          releaseFileUrl(input.origin, input.expectedVersion, RELEASE_MANIFEST_FILE),
          globalThis.fetch,
          RELEASE_MANIFEST_MAX_BYTES,
        ),
        downloadEffect(
          releaseFileUrl(input.origin, input.expectedVersion, RELEASE_MANIFEST_SIGNATURE_FILE),
          globalThis.fetch,
          // Signature assets are exactly 6,170 canonical base64url bytes. A
          // trailing newline is deliberately non-canonical and rejected.
          RELEASE_SIGNATURE_MAX_BYTES,
        ),
      ],
      { concurrency: 'unbounded' },
    ),
    ([manifestBytes, signatureBytes]) =>
      verifyReleaseCandidateEffect({
        consumerSequence: input.consumerSequence,
        consumerVersion: input.consumerVersion,
        expectedVersion: input.expectedVersion,
        manifestBytes,
        now: input.now,
        platform: input.platform,
        publicKeyBase64url: input.publicKeyBase64url,
        signatureBytes,
        trustFloor: input.trustFloor,
      }),
    ([manifestBytes, signatureBytes]) =>
      Effect.sync(() => {
        manifestBytes.fill(0);
        signatureBytes.fill(0);
      }),
  );
}

function sha512Hex(bytes: Uint8Array): string {
  const hasher = new Bun.CryptoHasher('sha512');
  hasher.update(bytes);
  return hasher.digest('hex');
}

export function readReleaseTrustFloorEffect(
  installRoot: string,
  embeddedSequence: number,
): Effect.Effect<ReleaseTrustFloor, DaemonUpdateTrustError> {
  return Effect.tryPromise({
    try: async () => {
      const baseline = Math.max(RELEASE_BOOTSTRAP_MINIMUM_SEQUENCE, embeddedSequence);
      let bytes: Uint8Array;
      try {
        bytes = await Bun.file(path.join(installRoot, RELEASE_TRUST_STATE_FILE)).bytes();
      } catch (cause) {
        if (isNoEntryError(cause)) return { manifestSha512: null, sequence: baseline };
        throw cause;
      }

      const state = parseCanonicalReleaseTrustState(bytes);
      return {
        // The saved hash authenticates only its saved sequence. A newer
        // installer's embedded floor must not relabel that older manifest.
        manifestSha512: state.sequence >= baseline ? state.manifestSha512 : null,
        sequence: Math.max(baseline, state.sequence),
      };
    },
    catch: (cause) =>
      new DaemonUpdateTrustError({ cause, message: 'failed to read release rollback floor' }),
  });
}

const withReleaseTrustLockEffect = Effect.fnUntraced(function* <A, E, R>(
  installRoot: string,
  operation: Effect.Effect<A, E, R>,
): Effect.fn.Return<A, E | DaemonUpdateTrustError | DaemonUpdatePersistenceError, R> {
  const lockPath = path.join(installRoot, 'release-trust.lock');
  yield* Effect.tryPromise({
    try: () => mkdir(installRoot, { recursive: true, mode: 0o700 }),
    catch: (cause) =>
      new DaemonUpdateTrustError({
        cause,
        message: 'failed to create the release trust-state directory',
      }),
  });
  return yield* Effect.acquireUseRelease(
    Effect.tryPromise({
      try: async () => {
        const handle = await tryAcquireFileLock(lockPath, 'exclusive');
        if (handle === null) throw new Error('another update owns the release trust-state lock');
        try {
          for (const entry of await readdir(installRoot)) {
            if (entry.startsWith(RELEASE_TRUST_STATE_TEMP_PREFIX)) {
              await rm(path.join(installRoot, entry), { force: true });
            }
          }
          return handle;
        } catch (cause) {
          await handle.close();
          throw cause;
        }
      },
      catch: (cause) =>
        new DaemonUpdatePersistenceError({ cause, operation: 'acquire release trust-state lock' }),
    }),
    () => Effect.uninterruptible(operation),
    (handle) =>
      Effect.tryPromise({
        try: () => handle.close(),
        catch: (cause) =>
          new DaemonUpdateTrustError({
            cause,
            message: 'failed to release the release trust-state lock',
          }),
      }),
  );
});

export function persistReleaseTrustFloorEffect(
  installRoot: string,
  next: ReleaseTrustFloor,
): Effect.Effect<void, DaemonUpdateTrustError | DaemonUpdatePersistenceError> {
  return withReleaseTrustLockEffect(
    installRoot,
    Effect.gen(function* () {
      validateReleaseTrustFloor(next);
      const current = yield* readReleaseTrustFloorEffect(
        installRoot,
        Math.max(RELEASE_BOOTSTRAP_MINIMUM_SEQUENCE, merkurReleaseSequence()),
      );
      if (next.sequence < current.sequence) {
        return yield* new DaemonUpdateTrustError({
          message: `refusing to lower release rollback floor from ${current.sequence} to ${next.sequence}`,
        });
      }
      if (
        next.sequence === current.sequence &&
        current.manifestSha512 !== null &&
        current.manifestSha512 !== next.manifestSha512
      ) {
        return yield* new DaemonUpdateTrustError({
          message: 'refusing a different manifest at the persisted release sequence',
        });
      }
      yield* writeReleaseTrustStateEffect(installRoot, next);
    }),
  );
}

const readStagedReleaseIdentityEffect = Effect.fnUntraced(function* (versionDirectory: string) {
  return yield* Effect.tryPromise({
    try: async () => {
      const bytes = await Bun.file(path.join(versionDirectory, RELEASE_TRUST_STATE_FILE)).bytes();
      const identity = parseCanonicalReleaseTrustState(bytes);
      if (identity.manifestSha512 === null) throw new Error('staged release has no manifest hash');
      return identity;
    },
    catch: (cause) =>
      new DaemonUpdateTrustError({ cause, message: 'failed to read staged release identity' }),
  });
});

function writeReleaseTrustStateEffect(
  installRoot: string,
  state: ReleaseTrustFloor,
): Effect.Effect<void, DaemonUpdateTrustError> {
  const target = path.join(installRoot, RELEASE_TRUST_STATE_FILE);
  const temporary = path.join(
    installRoot,
    `${RELEASE_TRUST_STATE_TEMP_PREFIX}${process.pid}-${randomUUID()}`,
  );
  const bytes = encodeReleaseTrustState(state);
  const write = Effect.gen(function* () {
    yield* Effect.acquireUseRelease(
      Effect.tryPromise({
        try: () => open(temporary, 'wx', 0o600),
        catch: (cause) =>
          new DaemonUpdateTrustError({ cause, message: 'failed to create release trust state' }),
      }),
      (handle) =>
        Effect.tryPromise({
          try: async () => {
            await handle.writeFile(bytes);
            await handle.sync();
          },
          catch: (cause) =>
            new DaemonUpdateTrustError({ cause, message: 'failed to flush release trust state' }),
        }),
      (handle) =>
        Effect.tryPromise({
          try: () => handle.close(),
          catch: (cause) =>
            new DaemonUpdateTrustError({ cause, message: 'failed to close release trust state' }),
        }),
    );
    yield* Effect.tryPromise({
      try: () => rename(temporary, target),
      catch: (cause) =>
        new DaemonUpdateTrustError({ cause, message: 'failed to commit release trust state' }),
    });
    yield* syncDirectoryEffect(installRoot);
  });
  return write.pipe(
    Effect.ensuring(
      Effect.tryPromise({
        try: () => rm(temporary, { force: true }),
        catch: normalizeUnknownError,
      }).pipe(Effect.ignore),
    ),
  );
}

function syncDirectoryEffect(directory: string): Effect.Effect<void, DaemonUpdateTrustError> {
  return Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () => open(directory, 'r'),
      catch: (cause) =>
        new DaemonUpdateTrustError({ cause, message: 'failed to open release trust directory' }),
    }),
    (handle) =>
      Effect.tryPromise({
        try: () => handle.sync(),
        catch: (cause) =>
          new DaemonUpdateTrustError({ cause, message: 'failed to flush release trust directory' }),
      }),
    (handle) =>
      Effect.tryPromise({
        try: () => handle.close(),
        catch: (cause) =>
          new DaemonUpdateTrustError({ cause, message: 'failed to close release trust directory' }),
      }),
  );
}

function encodeReleaseTrustState(state: ReleaseTrustFloor): Uint8Array {
  validateReleaseTrustFloor(state);
  return TEXT_ENCODER.encode(`${JSON.stringify(state)}\n`);
}

function parseCanonicalReleaseTrustState(bytes: Uint8Array): ReleaseTrustFloor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(TEXT_DECODER.decode(bytes));
  } catch (cause) {
    throw new Error('release trust state is not valid UTF-8 JSON', { cause });
  }
  if (!isRecord(parsed)) throw new Error('release trust state must be an object');
  const keys = Object.keys(parsed);
  if (keys.length !== 2 || keys[0] !== 'manifestSha512' || keys[1] !== 'sequence') {
    throw new Error('release trust state does not have canonical fields');
  }
  const state = {
    manifestSha512: parsed.manifestSha512,
    sequence: parsed.sequence,
  };
  validateReleaseTrustFloor(state);
  const canonical = encodeReleaseTrustState(state);
  if (!bytesEqual(bytes, canonical)) throw new Error('release trust state bytes are not canonical');
  return state;
}

function validateReleaseTrustFloor(value: unknown): asserts value is ReleaseTrustFloor {
  if (!isRecord(value)) throw new Error('release trust floor must be an object');
  if (
    typeof value.sequence !== 'number' ||
    !Number.isSafeInteger(value.sequence) ||
    value.sequence < RELEASE_BOOTSTRAP_MINIMUM_SEQUENCE
  ) {
    throw new Error('release trust sequence must be a positive safe integer');
  }
  if (
    value.manifestSha512 !== null &&
    (typeof value.manifestSha512 !== 'string' || !SHA512_HEX_PATTERN.test(value.manifestSha512))
  ) {
    throw new Error('release trust manifest hash must be a lowercase SHA-512 digest');
  }
}

function isNoEntryError(value: unknown): boolean {
  return isRecord(value) && value.code === 'ENOENT';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

class ReleaseTarValidator {
  private readonly entries = new Set<string>();
  private ended = false;
  private expandedBytes = 0;
  private pending = new Uint8Array(0);
  private skipBytes = 0;
  private zeroBlocks = 0;

  push(chunk: Uint8Array): void {
    this.expandedBytes += chunk.byteLength;
    if (this.expandedBytes > TAR_MAX_EXPANDED_BYTES) {
      throw new Error(`release archive expands beyond ${TAR_MAX_EXPANDED_BYTES} bytes`);
    }

    const bytes = concatenateBytes(this.pending, chunk);
    let offset = 0;
    while (offset < bytes.byteLength) {
      if (this.ended) {
        requireZeroBytes(bytes.subarray(offset), 'release archive trailing data');
        offset = bytes.byteLength;
        break;
      }
      if (this.skipBytes > 0) {
        const consumed = Math.min(this.skipBytes, bytes.byteLength - offset);
        this.skipBytes -= consumed;
        offset += consumed;
        continue;
      }
      if (bytes.byteLength - offset < TAR_BLOCK_BYTES) break;

      const header = bytes.subarray(offset, offset + TAR_BLOCK_BYTES);
      offset += TAR_BLOCK_BYTES;
      if (isZeroBytes(header)) {
        this.zeroBlocks += 1;
        if (this.zeroBlocks === 2) this.ended = true;
        continue;
      }
      if (this.zeroBlocks !== 0) {
        throw new Error('release archive has data after an incomplete end marker');
      }
      const size = this.validateHeader(header);
      this.skipBytes = Math.ceil(size / TAR_BLOCK_BYTES) * TAR_BLOCK_BYTES;
    }
    this.pending = bytes.slice(offset);
  }

  finish(): void {
    if (this.skipBytes !== 0 || this.pending.byteLength !== 0 || !this.ended) {
      throw new Error('release archive is truncated or missing its end marker');
    }
    const expected = RELEASE_EXECUTABLE_NAMES;
    if (
      this.entries.size !== expected.size ||
      [...expected].some((entry) => !this.entries.has(entry))
    ) {
      throw new Error(`release archive must contain exactly ${[...expected].join(', ')}`);
    }
  }

  private validateHeader(header: Uint8Array): number {
    const expectedChecksum = parseTarOctal(header.subarray(148, 156), 'header checksum');
    let actualChecksum = 0;
    for (let index = 0; index < header.byteLength; index += 1) {
      actualChecksum += index >= 148 && index < 156 ? 0x20 : (header[index] ?? 0);
    }
    if (actualChecksum !== expectedChecksum) {
      throw new Error('release archive header checksum is invalid');
    }
    if (readTarString(header.subarray(257, 263), 'archive magic') !== 'ustar') {
      throw new Error('release archive must use the ustar format');
    }
    if (readTarString(header.subarray(345, 500), 'archive path prefix') !== '') {
      throw new Error('release archive path prefixes are forbidden');
    }
    requireZeroBytes(header.subarray(500), 'release archive extension bytes');

    const name = readTarString(header.subarray(0, 100), 'archive entry name');
    if (!RELEASE_EXECUTABLE_NAMES.has(name)) {
      throw new Error(`release archive entry is forbidden: ${name}`);
    }
    if (this.entries.has(name)) throw new Error(`release archive entry is duplicated: ${name}`);
    const type = header[156];
    if (type !== 0 && type !== 0x30) {
      throw new Error(`release archive entry ${name} is not a regular file`);
    }
    if (readTarString(header.subarray(157, 257), 'archive link target') !== '') {
      throw new Error(`release archive entry ${name} has a forbidden link target`);
    }
    const mode = parseTarOctal(header.subarray(100, 108), `${name} mode`);
    if ((mode & 0o7000) !== 0 || (mode & 0o111) === 0) {
      throw new Error(`release archive entry ${name} has unsafe permissions`);
    }
    const size = parseTarOctal(header.subarray(124, 136), `${name} size`);
    if (size <= 0 || size > RELEASE_ARTIFACT_MAX_BYTES) {
      throw new Error(`release archive entry ${name} has an unsafe size`);
    }
    this.entries.add(name);
    return size;
  }
}

export function validateReleaseTarballEffect(
  artifactPath: string,
): Effect.Effect<void, DaemonUpdateTrustError> {
  return Effect.tryPromise({
    try: async (signal) => {
      const source = createReadStream(artifactPath);
      const gunzip = createGunzip();
      const abort = () => {
        source.destroy(signal.reason);
        gunzip.destroy(signal.reason);
      };
      signal.addEventListener('abort', abort, { once: true });
      const validator = new ReleaseTarValidator();
      try {
        for await (const chunk of source.pipe(gunzip)) {
          if (!(chunk instanceof Uint8Array)) {
            throw new Error('release archive decompressor returned non-binary data');
          }
          validator.push(chunk);
        }
        validator.finish();
      } finally {
        signal.removeEventListener('abort', abort);
        source.destroy();
        gunzip.destroy();
      }
    },
    catch: (cause) =>
      new DaemonUpdateTrustError({
        cause,
        message: cause instanceof Error ? cause.message : 'release archive validation failed',
      }),
  });
}

function concatenateBytes(left: Uint8Array, right: Uint8Array): Uint8Array {
  if (left.byteLength === 0) return right;
  const combined = new Uint8Array(left.byteLength + right.byteLength);
  combined.set(left);
  combined.set(right, left.byteLength);
  return combined;
}

function isZeroBytes(bytes: Uint8Array): boolean {
  for (const byte of bytes) if (byte !== 0) return false;
  return true;
}

function requireZeroBytes(bytes: Uint8Array, label: string): void {
  if (!isZeroBytes(bytes)) throw new Error(`${label} must be zero-filled`);
}

function readTarString(bytes: Uint8Array, label: string): string {
  const zero = bytes.indexOf(0);
  const end = zero === -1 ? bytes.byteLength : zero;
  if (zero !== -1) requireZeroBytes(bytes.subarray(zero), `${label} padding`);
  let result = '';
  for (let index = 0; index < end; index += 1) {
    const byte = bytes[index];
    if (byte === undefined || byte < 0x20 || byte > 0x7e) {
      throw new Error(`${label} must contain printable ASCII`);
    }
    result += String.fromCharCode(byte);
  }
  return result;
}

function parseTarOctal(bytes: Uint8Array, label: string): number {
  let text = '';
  for (const byte of bytes) {
    if (byte !== 0 && byte !== 0x20) text += String.fromCharCode(byte);
  }
  if (!/^[0-7]+$/.test(text)) throw new Error(`${label} is not canonical octal`);
  const value = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(value)) throw new Error(`${label} exceeds the safe-integer range`);
  return value;
}

function extractTarballEffect(
  artifactPath: string,
  versionDirectory: string,
): Effect.Effect<void, Error> {
  return validateReleaseTarballEffect(artifactPath).pipe(
    Effect.andThen(
      Effect.acquireUseRelease(
        Effect.sync(() =>
          Bun.spawn(
            [
              'tar',
              '-xzf',
              artifactPath,
              '-C',
              versionDirectory,
              '--no-same-owner',
              '--no-same-permissions',
              '--',
            ],
            { stdout: 'ignore', stderr: 'pipe' },
          ),
        ),
        (proc) =>
          Effect.tryPromise({
            try: async () => {
              const errorOutputPromise = new Response(proc.stderr).text();
              const exitCode = await proc.exited;
              const errorOutput = (await errorOutputPromise).trim();
              if (exitCode !== 0) throw new Error(`tar extraction failed: ${errorOutput}`);
            },
            catch: normalizeUnknownError,
          }),
        (proc) =>
          Effect.sync(() => {
            if (proc.exitCode === null) proc.kill();
          }),
      ),
    ),
  );
}

function swapCurrentSymlinkTargetEffect(
  installRoot: string,
  target: string,
): Effect.Effect<void, Error> {
  return Effect.tryPromise({
    try: async () => {
      const currentLink = path.join(installRoot, 'current');
      const stagingLink = path.join(installRoot, 'current.new');
      await rm(stagingLink, { force: true });
      await symlink(target, stagingLink);
      // rename over the old link is atomic; the running binary's inode
      // stays valid, so self-update is safe.
      await rename(stagingLink, currentLink);
    },
    catch: normalizeUnknownError,
  });
}

function verifyVersionedDaemonExecutablesEffect(
  executables: VersionedDaemonExecutables,
): Effect.Effect<void, Error> {
  return Effect.tryPromise({
    try: async () => {
      for (const executablePath of [
        executables.daemon,
        executables.dataplane,
        executables.imageWorker,
        executables.tui,
      ]) {
        const metadata = await stat(executablePath);
        if (!metadata.isFile()) {
          throw new Error(`release executable is not a file: ${executablePath}`);
        }
        await access(executablePath, constants.X_OK);
      }
    },
    catch: normalizeUnknownError,
  });
}

export function resolveVersionedDaemonExecutables(
  versionDirectory: string,
): VersionedDaemonExecutables {
  return {
    daemon: path.join(versionDirectory, DAEMON_EXECUTABLE_NAME),
    dataplane: path.join(versionDirectory, DATAPLANE_EXECUTABLE_NAME),
    imageWorker: path.join(versionDirectory, IMAGE_WORKER_EXECUTABLE_NAME),
    tui: path.join(versionDirectory, TUI_EXECUTABLE_NAME),
  };
}

function pruneEffect(
  installRoot: string,
  activeVersion: string,
  logger: Logger,
): Effect.Effect<void, Error> {
  return Effect.tryPromise({
    try: async () => {
      const versionsDirectory = path.join(installRoot, 'versions');
      if (!existsSync(versionsDirectory)) {
        return;
      }
      const handoff = await readReleaseHandoff(installRoot);
      const entries = await readdir(versionsDirectory);
      for (const entry of entries) {
        // A dot entry is a stager's directory still being filled.
        if (entry === activeVersion || entry === handoff || entry.startsWith('.')) continue;
        const directory = path.join(versionsDirectory, entry);
        const owner = await tryAcquireFileLock(path.join(directory, '.owner.lock'), 'exclusive');
        if (owner === null) continue;
        try {
          await rm(directory, { recursive: true, force: true });
          logger.info('daemon_update_pruned_version', { version: entry });
        } finally {
          await owner.close();
        }
      }
    },
    catch: normalizeUnknownError,
  });
}
