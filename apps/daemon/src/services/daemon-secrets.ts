import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DaemonConfig, DaemonIdentitySeal } from '@merkur/config';
import {
  type BoxConnections,
  CLAUDE_CODE_TOKEN_KEY,
  isSecretsAppliedRecord,
  parseBoxDelivery,
  parseJsonBytes,
  renderFishSecrets,
  renderPosixSecrets,
  type SecretEntry,
} from '@merkur/shared/secret-entries';
import {
  decodeUserAuthorizationBytes,
  type SecretDeliveryAuthorization,
  USER_AUTHORIZATION_PUBLIC_KEY_BYTES,
  verifySecretDeliveryAuthorization,
} from '@merkur/shared/user-authorization';
import { Clock, Effect, Option, Ref, Result, Semaphore } from 'effect';

import {
  openSecretDeliveryEffect,
  type SecretDeliveryKeyAnnouncement,
  secretDeliveryKeyEffect,
} from '../cli/identity-seal';
import { logEffect } from '../logger';

/**
 * A box's secret profile and AI subscription connections, as this daemon
 * receives them: the delivery key it announces, and the deliveries it opens
 * and writes for its shells and for Codex.
 *
 * The server stores and relays deliveries and holds this daemon's key, so a
 * delivery is opened only when a browser of the account signed it (its
 * delegation, checked against this daemon's own root, epoch, origin and
 * revocation tombstones) and when its version is newer than the one the
 * shells hold: the server can neither write an environment of its own nor
 * replay a version the shells have passed. The version is the server's number,
 * not the content's order: a delivery it held back at a higher version still
 * applies after a newer one sealed lower.
 */
export interface DaemonSecrets {
  /** The key the control link announces, worked out once it succeeds; `null` without one. */
  readonly announcement: Effect.Effect<SecretDeliveryKeyAnnouncement | null>;
  /**
   * Opens and writes a delivery when a browser of the account authorized it
   * and it is newer than what the shells hold. Answers the version they hold
   * afterwards, `0` for none.
   */
  apply(delivery: SecretDeliveryInput): Effect.Effect<number>;
}

/** One delivery as the control link carries it. */
export interface SecretDeliveryInput extends SecretDeliveryAuthorization {
  readonly deliveryVersion: number;
  readonly sealed: string;
}

export interface DaemonSecretsPaths {
  readonly posix: string;
  readonly fish: string;
  readonly applied: string;
  /** Codex's home, `~/.codex`, where its `auth.json` and `config.toml` live. */
  readonly codexHome: string;
}

export function createDaemonSecrets(options: {
  readonly daemonId: string;
  readonly seal: DaemonIdentitySeal;
  readonly paths: DaemonSecretsPaths;
  /**
   * The config a delivery is checked against, read at each delivery so a
   * revocation persisted since startup counts.
   */
  readonly config: Effect.Effect<DaemonConfig, Error>;
  /** The identity-seal calls, replaced in tests. */
  readonly custody?: {
    readonly announce: typeof secretDeliveryKeyEffect;
    readonly open: typeof openSecretDeliveryEffect;
  };
}): Effect.Effect<DaemonSecrets> {
  const { daemonId, seal, paths } = options;
  const custody = options.custody ?? {
    announce: secretDeliveryKeyEffect,
    open: openSecretDeliveryEffect,
  };
  return Effect.gen(function* () {
    // Only an answer is kept: a custody that failed once (a binary mid-upgrade)
    // is asked again at the next registration.
    const announced = yield* Ref.make(Option.none<SecretDeliveryKeyAnnouncement | null>());
    const announcement = Effect.gen(function* () {
      const held = yield* Ref.get(announced);
      if (Option.isSome(held)) return held.value;
      const outcome = yield* Effect.result(custody.announce(seal, daemonId));
      if (Result.isFailure(outcome)) {
        yield* logEffect('warn', 'daemon', 'secret_delivery_key_unavailable', {
          code: outcome.failure.code,
        });
        return null;
      }
      yield* Ref.set(announced, Option.some(outcome.success));
      return outcome.success;
    });

    // One delivery at a time: the version check and the writes are one step.
    const lock = yield* Semaphore.make(1);

    const refuse = (deliveryVersion: number, code: string, held: number) =>
      logEffect('warn', 'daemon', 'secret_delivery_refused', { deliveryVersion, code }).pipe(
        Effect.as(held),
      );

    return {
      announcement,
      apply: (delivery) =>
        lock.withPermits(1)(
          Effect.gen(function* () {
            const { deliveryVersion } = delivery;
            const read = yield* Effect.result(readApplied(paths.applied, daemonId));
            if (Result.isFailure(read)) {
              // Unreadable for a reason other than absence: without knowing
              // what is held, nothing is applied, so nothing can roll back.
              return yield* refuse(deliveryVersion, 'applied_unreadable', 0);
            }
            const { version: held, codexAuth } = read.success;
            if (deliveryVersion <= held) return held;

            const config = yield* Effect.result(options.config);
            if (Result.isFailure(config)) return yield* refuse(deliveryVersion, 'no_config', held);
            const nowMs = yield* Clock.currentTimeMillis;
            const sealed = new Uint8Array(Buffer.from(delivery.sealed, 'base64url'));
            const authorized = verifySecretDeliveryAuthorization(
              delivery,
              { daemonId, version: deliveryVersion, sealed },
              {
                rootPublicKey: decodeUserAuthorizationBytes(
                  config.success.user_root_public_key,
                  USER_AUTHORIZATION_PUBLIC_KEY_BYTES,
                  'user-root public key',
                ),
                userId: config.success.daemon_binding.userId,
                serverOrigin: config.success.server_origin,
                rootEpoch: config.success.root_epoch,
                nowMs,
                revokedDelegationIds: new Set(
                  config.success.revoked_delegations.map((target) => target.delegationId),
                ),
              },
            );
            if (!authorized) return yield* refuse(deliveryVersion, 'unauthorized', held);

            const opened = yield* Effect.result(
              custody.open(seal, daemonId, deliveryVersion, delivery.sealed),
            );
            if (Result.isFailure(opened)) {
              return yield* refuse(deliveryVersion, opened.failure.code, held);
            }
            const plaintext = opened.success;
            const opens = parseBoxDelivery(plaintext);
            plaintext.fill(0);
            if (opens === null) return yield* refuse(deliveryVersion, 'invalid_delivery', held);
            const { entries, connections } = opens;
            const shellEntries: readonly SecretEntry[] =
              connections.claude === undefined
                ? entries
                : [...entries, [CLAUDE_CODE_TOKEN_KEY, connections.claude.token]];

            const written = yield* Effect.tryPromise(async () => {
              // The environments and Codex's login first and the version last:
              // a crash between them leaves the version behind, so the same
              // delivery is applied again rather than skipped.
              await writeOwnerOnly(paths.posix, renderPosixSecrets(shellEntries));
              await writeOwnerOnly(paths.fish, renderFishSecrets(shellEntries));
              const codexWritten = await applyCodex(
                paths,
                connections.codex,
                codexAuth,
                (pending) =>
                  writeOwnerOnly(
                    paths.applied,
                    JSON.stringify({ daemonId, deliveryVersion: held, codexAuth: pending }),
                  ),
              );
              // JSON leaves out an absent digest.
              const codexAuthWritten = codexWritten === null ? undefined : [codexWritten];
              await writeOwnerOnly(
                paths.applied,
                JSON.stringify({ daemonId, deliveryVersion, codexAuth: codexAuthWritten }),
              );
            }).pipe(
              Effect.as(true),
              Effect.catch((error) =>
                logEffect('error', 'daemon', 'secret_delivery_write_failed', {
                  deliveryVersion,
                  error: String(error),
                }).pipe(Effect.as(false)),
              ),
            );
            if (!written) return held;
            yield* logEffect('info', 'daemon', 'secret_delivery_applied', {
              deliveryVersion,
              entries: entries.length,
              claude: connections.claude !== undefined,
              codex: connections.codex !== undefined,
            });
            return deliveryVersion;
          }),
        ),
    };
  });
}

interface Applied {
  /** The version the shells hold, `0` for none. */
  readonly version: number;
  /** The digest of each Codex `auth.json` this machine wrote that may still be on disk. */
  readonly codexAuth: readonly string[];
}

/**
 * What `secrets-applied.json` records. The version is `0` when nothing was
 * ever delivered here, or what is recorded was delivered to another daemon id
 * (the machine was linked again); the Codex digests count either way, since
 * they name files this machine wrote. Fails when the record exists but cannot
 * be read.
 */
function readApplied(path: string, daemonId: string): Effect.Effect<Applied, Error> {
  return Effect.tryPromise({
    try: async () => {
      const bytes = await unlessAbsent(readFile(path));
      const parsed = bytes === null ? null : parseJsonBytes(bytes);
      // An absent or torn record holds nothing: the next delivery rewrites it.
      if (parsed === null || !isSecretsAppliedRecord(parsed.value)) {
        return { version: 0, codexAuth: [] };
      }
      return {
        version: parsed.value.daemonId === daemonId ? parsed.value.deliveryVersion : 0,
        codexAuth: parsed.value.codexAuth ?? [],
      };
    },
    catch: (cause) => new Error(`secrets record unreadable: ${String(cause)}`),
  });
}

/** The line that keeps Codex's login in `auth.json` rather than a keyring. */
const CODEX_STORE_LINE = 'cli_auth_credentials_store = "file"';
/** A top-level `cli_auth_credentials_store` key, bare or quoted. */
const CODEX_STORE_KEY =
  /^[ \t]*(?:cli_auth_credentials_store|"cli_auth_credentials_store"|'cli_auth_credentials_store')[ \t]*=/;
/** A TOML table header: every key after it belongs to that table. */
const TOML_TABLE = /^[ \t]*\[/;
/** More than any `auth.json` this daemon writes: a larger file is not one of them. */
const CODEX_AUTH_MAX_BYTES = 64 * 1024;

/**
 * Writes Codex's login for a delivered credential, or removes the one this
 * machine wrote when the delivery has none; a login the user made is never
 * removed. Answers the digest of the `auth.json` written, `null` for none.
 *
 * `recordPending` stores the digests that may be on disk before the file
 * changes, so a crash between the write and the final record still leaves
 * the file recognisable as this machine's.
 */
async function applyCodex(
  paths: DaemonSecretsPaths,
  codex: BoxConnections['codex'],
  written: readonly string[],
  recordPending: (pending: readonly string[]) => Promise<void>,
): Promise<string | null> {
  const authPath = join(paths.codexHome, 'auth.json');
  const current = await digestOf(authPath);
  const ours = current !== null && written.includes(current);
  if (codex === undefined) {
    if (ours) await rm(authPath, { force: true });
    return null;
  }
  const contents = `${JSON.stringify(
    {
      auth_mode: 'chatgpt',
      OPENAI_API_KEY: null,
      tokens: {
        id_token: codex.idToken,
        access_token: codex.accessToken,
        // A box never renews: the browser is the one renewer.
        refresh_token: '',
        account_id: codex.accountId,
      },
      last_refresh: new Date(codex.refreshedAt).toISOString(),
    },
    null,
    2,
  )}\n`;
  const digest = sha256(contents);
  const pending = ours && current !== digest ? [digest, current] : [digest];
  if (pending.some((held) => !written.includes(held))) await recordPending(pending);
  await mkdir(paths.codexHome, { recursive: true, mode: 0o700 });
  await chmod(paths.codexHome, 0o700);
  await ensureCodexFileStore(join(paths.codexHome, 'config.toml'));
  await writeOwnerOnly(authPath, contents);
  return digest;
}

/**
 * Makes `config.toml` hold `cli_auth_credentials_store = "file"` at its top
 * level, replacing a top-level line that sets the key otherwise and leaving
 * every other line as it is.
 */
async function ensureCodexFileStore(path: string): Promise<void> {
  const text = (await unlessAbsent(readFile(path, 'utf8'))) ?? '';
  const lines = text.split('\n');
  const tableAt = lines.findIndex((line) => TOML_TABLE.test(line));
  const topLevel = tableAt === -1 ? lines.length : tableAt;
  const keyAt = lines.slice(0, topLevel).findIndex((line) => CODEX_STORE_KEY.test(line));
  if (keyAt !== -1 && lines[keyAt]?.trimEnd() === CODEX_STORE_LINE) return;
  if (keyAt === -1) {
    // Top-level keys come before the first table; the file's start always is.
    await writeOwnerOnly(
      path,
      text === '' ? `${CODEX_STORE_LINE}\n` : `${CODEX_STORE_LINE}\n${text}`,
    );
    return;
  }
  lines[keyAt] = CODEX_STORE_LINE;
  await writeOwnerOnly(path, lines.join('\n'));
}

/**
 * The SHA-256 of a regular file small enough to be one this daemon wrote;
 * `null` for anything else, absence included.
 */
async function digestOf(path: string): Promise<string | null> {
  // One descriptor for the check and the read, opened without following a
  // link, so what is measured is what is hashed.
  let handle: Awaited<ReturnType<typeof open>> | null;
  try {
    handle = await unlessAbsent(open(path, constants.O_RDONLY | constants.O_NOFOLLOW));
  } catch (error) {
    // A link where the file should be: not one this daemon wrote.
    if (error instanceof Error && 'code' in error && error.code === 'ELOOP') return null;
    throw error;
  }
  if (handle === null) return null;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > CODEX_AUTH_MAX_BYTES) return null;
    return sha256(await handle.readFile());
  } finally {
    await handle.close();
  }
}

function sha256(contents: string | Uint8Array): string {
  return createHash('sha256').update(contents).digest('hex');
}

/** What `operation` answers, or `null` when the path it reads does not exist. */
async function unlessAbsent<T>(operation: Promise<T>): Promise<T | null> {
  try {
    return await operation;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Written to a fresh name beside the target and renamed over it, so a shell
 * never reads half a file. The staging name is new each time and created
 * exclusively, so nothing already at it, a link included, is written through.
 */
async function writeOwnerOnly(path: string, contents: string): Promise<void> {
  const staging = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(staging, contents, { mode: 0o600, flag: 'wx' });
    await chmod(staging, 0o600);
    await rename(staging, path);
  } catch (error) {
    await rm(staging, { force: true });
    throw error;
  }
}
