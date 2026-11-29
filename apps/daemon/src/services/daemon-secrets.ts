import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { DaemonConfig, DaemonIdentitySeal } from '@merkur/config';
import {
  type BoxConnections,
  CLAUDE_CODE_TOKEN_KEY,
  isCodexDigestsRecord,
  isSecretsAppliedRecord,
  parseBoxDelivery,
  parseJsonBytes,
  renderFishSecrets,
  renderPosixSecrets,
  type SecretEntry,
} from '@merkur/shared/secret-entries';
import {
  decodeUserAuthorizationBytes,
  SECRET_DELIVERY_CHALLENGE_BYTES,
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
 * receives them: the delivery key and challenge it announces, and the
 * deliveries it opens and writes for its shells and for Codex.
 *
 * The server stores and relays deliveries and holds this daemon's key, so a
 * delivery is opened only when a browser of the account signed it (its
 * delegation, checked against this daemon's own root, epoch, origin and
 * revocation tombstones), and only under the challenge the daemon holds now.
 * The daemon draws its next challenge, and records it, before it writes
 * anything a delivery carries; a server learns a challenge only once it is
 * drawn, so it can neither write an environment of its own nor apply one
 * sealed before the delivery the shells hold. Each delivery also carries the
 * epoch (the account's secrets index version) it was composed from, under the
 * same signature, and the daemon applies none older than the epoch it holds:
 * a server that serves a browser an older copy of the account's secrets cannot
 * have it land on a box that held newer. A lost or torn record draws a new
 * challenge and holds epoch 0, which only refuses until a browser seals again.
 */
export interface DaemonSecrets {
  /**
   * The key the control link announces, worked out once it succeeds, with the
   * challenge held now; `null` without a key, or without a record to hold a
   * challenge in.
   */
  readonly announcement: Effect.Effect<SecretDeliveryAnnouncement | null>;
  /**
   * Opens and writes a delivery when a browser of the account authorized it
   * under the challenge held now. Answers what to report: the delivery's
   * revision when it applied, else `0`, with the challenge held afterwards;
   * `null` when the record cannot be read, so nothing is known.
   */
  apply(delivery: SecretDeliveryInput): Effect.Effect<SecretsHeld | null>;
}

/** The delivery key, and the challenge a delivery has to be sealed under now. */
export interface SecretDeliveryAnnouncement extends SecretDeliveryKeyAnnouncement {
  readonly challenge: string;
}

/** What a daemon reports after a delivery. */
export interface SecretsHeld {
  /** The server's revision of the delivery that applied; `0` when it did not. */
  readonly revision: number;
  readonly challenge: string;
  /**
   * The revision of the delivery refused for what it is (not authorized, of an
   * older epoch, or not holding a valid environment) or whose files failed to
   * write after the challenge moved; `0` when none was. A refusal for the
   * daemon's own reasons that leaves the challenge where it is (no config, an
   * unwritable record, its custody failing to open) is not one: the stored
   * delivery stays current, and no browser seals it again.
   */
  readonly refused: number;
}

/** One delivery as the control link carries it. */
export interface SecretDeliveryInput extends SecretDeliveryAuthorization {
  readonly revision: number;
  readonly epoch: number;
  readonly sealed: string;
}

/** A new challenge, base64url: 32 bytes the server cannot predict. */
function drawChallenge(): string {
  return Buffer.from(
    crypto.getRandomValues(new Uint8Array(SECRET_DELIVERY_CHALLENGE_BYTES)),
  ).toString('base64url');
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
    const announcedKey = yield* Ref.make(Option.none<SecretDeliveryKeyAnnouncement | null>());
    const deliveryKey = Effect.gen(function* () {
      const held = yield* Ref.get(announcedKey);
      if (Option.isSome(held)) return held.value;
      const outcome = yield* Effect.result(custody.announce(seal, daemonId));
      if (Result.isFailure(outcome)) {
        yield* logEffect('warn', 'daemon', 'secret_delivery_key_unavailable', {
          code: outcome.failure.code,
        });
        return null;
      }
      yield* Ref.set(announcedKey, Option.some(outcome.success));
      return outcome.success;
    });

    // One delivery at a time: the challenge check, its replacement and the
    // writes are one step.
    const lock = yield* Semaphore.make(1);

    /**
     * The record, with a challenge in it, for the account root the daemon is
     * linked under now: one is drawn and written, at epoch 0, when the record
     * holds none (absent, torn, or another daemon id's or root's: an epoch
     * counts the versions of one account's secrets). Fails when the record
     * exists but cannot be read, or the new one cannot be written.
     */
    const held = (root: string) =>
      Effect.gen(function* () {
        const read = yield* readApplied(paths.applied, daemonId, root);
        if (read.held !== null) return { ...read.held, codexAuth: read.codexAuth };
        const fresh = { challenge: drawChallenge(), epoch: 0 };
        yield* writeRecord(paths.applied, {
          daemonId,
          root,
          ...fresh,
          codexAuth: read.codexAuth,
        });
        return { ...fresh, codexAuth: read.codexAuth };
      });

    const refuse = (revision: number, code: string) =>
      logEffect('warn', 'daemon', 'secret_delivery_refused', { revision, code });

    return {
      announcement: Effect.gen(function* () {
        const key = yield* deliveryKey;
        if (key === null) return null;
        const config = yield* Effect.result(options.config);
        if (Result.isFailure(config)) {
          yield* logEffect('warn', 'daemon', 'secret_delivery_challenge_unavailable', {
            error: String(config.failure),
          });
          return null;
        }
        const root = config.success.daemon_binding.rootKeyCommitment;
        const record = yield* Effect.result(lock.withPermits(1)(held(root)));
        if (Result.isFailure(record)) {
          yield* logEffect('warn', 'daemon', 'secret_delivery_challenge_unavailable', {
            error: String(record.failure),
          });
          return null;
        }
        return { ...key, challenge: record.success.challenge };
      }),
      apply: (delivery) =>
        lock.withPermits(1)(
          Effect.gen(function* () {
            const { revision } = delivery;
            const config = yield* Effect.result(options.config);
            if (Result.isFailure(config)) {
              // Without its config the daemon knows neither its root nor whom
              // to trust, so it knows nothing to report.
              yield* refuse(revision, 'no_config');
              return null;
            }
            const root = config.success.daemon_binding.rootKeyCommitment;
            const read = yield* Effect.result(held(root));
            if (Result.isFailure(read)) {
              // Without a record to hold a challenge in, nothing is applied,
              // so nothing can roll back.
              yield* refuse(revision, 'applied_unreadable');
              return null;
            }
            const { challenge, epoch, codexAuth } = read.success;
            // A refusal keeps the challenge, so the stored delivery is not
            // stale. One refused for what it is says which: the server
            // withholds it, and each browser delegation the account has seals
            // it again at most once under this challenge.
            const refused = (code: string, ofTheDelivery: boolean) =>
              refuse(revision, code).pipe(
                Effect.as({ revision: 0, challenge, refused: ofTheDelivery ? revision : 0 }),
              );
            const nowMs = yield* Clock.currentTimeMillis;
            const sealed = new Uint8Array(Buffer.from(delivery.sealed, 'base64url'));
            const authorized = verifySecretDeliveryAuthorization(
              delivery,
              {
                daemonId,
                challenge: new Uint8Array(Buffer.from(challenge, 'base64url')),
                epoch: delivery.epoch,
                sealed,
              },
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
            if (!authorized) return yield* refused('unauthorized', true);
            // Composed from an older state of the account's secrets than the
            // one the shells hold: a copy the server kept.
            if (delivery.epoch < epoch) return yield* refused('older_epoch', true);

            const opened = yield* Effect.result(
              custody.open(seal, daemonId, challenge, delivery.sealed),
            );
            if (Result.isFailure(opened)) {
              // A delivery a delegate of the account signed under the held
              // challenge opens unless this daemon's custody fails: its own
              // fault, which sealing it again would not mend.
              return yield* refused(opened.failure.code, false);
            }
            const plaintext = opened.success;
            const opens = parseBoxDelivery(plaintext);
            plaintext.fill(0);
            if (opens === null) return yield* refused('invalid_delivery', true);
            const { entries, connections } = opens;
            const shellEntries: readonly SecretEntry[] =
              connections.claude === undefined
                ? entries
                : [...entries, [CLAUDE_CODE_TOKEN_KEY, connections.claude.token]];

            // The next challenge is recorded before anything the delivery
            // carries is written: a crash or a failed write after this point
            // leaves a challenge this delivery was not sealed under, so it can
            // never apply again, and the box waits for a browser to seal anew.
            const next = { challenge: drawChallenge(), epoch: delivery.epoch };
            const rotated = yield* Effect.result(
              writeRecord(paths.applied, { daemonId, root, ...next, codexAuth }),
            );
            if (Result.isFailure(rotated)) return yield* refused('applied_unwritable', false);

            const written = yield* Effect.tryPromise(async () => {
              await writeOwnerOnly(paths.posix, renderPosixSecrets(shellEntries));
              await writeOwnerOnly(paths.fish, renderFishSecrets(shellEntries));
              const codexWritten = await applyCodex(
                paths,
                connections.codex,
                codexAuth,
                (pending) =>
                  writeOwnerOnly(
                    paths.applied,
                    recordJson({ daemonId, root, ...next, codexAuth: pending }),
                  ),
              );
              await writeOwnerOnly(
                paths.applied,
                recordJson({
                  daemonId,
                  root,
                  ...next,
                  codexAuth: codexWritten === null ? [] : [codexWritten],
                }),
              );
            }).pipe(
              Effect.as(true),
              Effect.catch((error) =>
                logEffect('error', 'daemon', 'secret_delivery_write_failed', {
                  revision,
                  error: String(error),
                }).pipe(Effect.as(false)),
              ),
            );
            // The challenge moved before the write failed, so the delivery is
            // stale; it is reported refused so no browser reseals it again
            // and again onto a disk that will not take it.
            if (!written) return { revision: 0, challenge: next.challenge, refused: revision };
            yield* logEffect('info', 'daemon', 'secret_delivery_applied', {
              revision,
              epoch: delivery.epoch,
              entries: entries.length,
              claude: connections.claude !== undefined,
              codex: connections.codex !== undefined,
            });
            return { revision, challenge: next.challenge, refused: 0 };
          }),
        ),
    };
  });
}

interface Applied {
  /**
   * The challenge held for this daemon id and account root, and the epoch of
   * the delivery the shells hold (0 for none); `null` when the record holds no
   * challenge for them.
   */
  readonly held: { readonly challenge: string; readonly epoch: number } | null;
  /** The digest of each Codex `auth.json` this machine wrote that may still be on disk. */
  readonly codexAuth: readonly string[];
}

/** `secrets-applied.json`'s contents; JSON leaves out an empty digest list. */
function recordJson(record: {
  readonly daemonId: string;
  /** The commitment of the account root the daemon is linked under. */
  readonly root: string;
  readonly challenge: string;
  readonly epoch: number;
  readonly codexAuth: readonly string[];
}): string {
  return JSON.stringify({
    daemonId: record.daemonId,
    root: record.root,
    challenge: record.challenge,
    epoch: record.epoch,
    codexAuth: record.codexAuth.length === 0 ? undefined : record.codexAuth,
  });
}

function writeRecord(
  path: string,
  record: Parameters<typeof recordJson>[0],
): Effect.Effect<void, Error> {
  return Effect.tryPromise({
    try: () => writeOwnerOnly(path, recordJson(record)),
    catch: (cause) => new Error(`secrets record unwritable: ${String(cause)}`),
  });
}

/**
 * What `secrets-applied.json` records. There is no challenge when the record
 * is absent or torn, or belongs to another daemon id or account root (the
 * machine was linked again); the Codex digests count whenever the record still
 * names them, since they name files this machine wrote. Fails when the record
 * exists but cannot be read.
 */
function readApplied(path: string, daemonId: string, root: string): Effect.Effect<Applied, Error> {
  return Effect.tryPromise({
    try: async () => {
      const bytes = await unlessAbsent(readFile(path));
      const parsed = bytes === null ? null : parseJsonBytes(bytes);
      if (parsed === null) return { held: null, codexAuth: [] };
      if (!isSecretsAppliedRecord(parsed.value)) {
        // A torn or foreign record holds no challenge, but whatever Codex
        // logins it still names are this machine's to remove.
        return {
          held: null,
          codexAuth: isCodexDigestsRecord(parsed.value) ? parsed.value.codexAuth : [],
        };
      }
      const { challenge, epoch } = parsed.value;
      // Only canonical base64url of 32 bytes is a challenge; anything else
      // would never open a delivery, so it counts as torn.
      const canonical =
        Buffer.from(challenge, 'base64url').toString('base64url') === challenge &&
        Buffer.from(challenge, 'base64url').byteLength === SECRET_DELIVERY_CHALLENGE_BYTES;
      return {
        held:
          parsed.value.daemonId === daemonId && parsed.value.root === root && canonical
            ? { challenge, epoch }
            : null,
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
 * The file is flushed before the rename and the directory after it, so the
 * writes land on disk in the order they are made: on Linux, where boxes run,
 * a power loss cannot keep a delivery's files and lose the challenge recorded
 * before them (macOS's fsync does not reach the platter).
 */
async function writeOwnerOnly(path: string, contents: string): Promise<void> {
  const staging = `${path}.${randomUUID()}.tmp`;
  try {
    const file = await open(staging, 'wx', 0o600);
    try {
      await file.writeFile(contents);
      await file.chmod(0o600);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(staging, path);
  } catch (error) {
    await rm(staging, { force: true });
    throw error;
  }
  const directory = await open(dirname(path), 'r');
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}
