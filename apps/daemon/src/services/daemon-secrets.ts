import { randomUUID } from 'node:crypto';
import { chmod, readFile, rename, rm, writeFile } from 'node:fs/promises';
import type { DaemonConfig, DaemonIdentitySeal } from '@merkur/config';
import {
  isSecretsAppliedRecord,
  parseJsonBytes,
  parseSecretEntries,
  renderFishSecrets,
  renderPosixSecrets,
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
 * A box's secret profile, as this daemon receives it: the delivery key it
 * announces, and the deliveries it opens and writes for its shells.
 *
 * The server stores and relays deliveries and holds this daemon's key, so a
 * delivery is opened only when a browser of the account signed it (its
 * delegation, checked against this daemon's own root, epoch, origin and
 * revocation tombstones) and when its version is newer than the one the
 * shells hold: the server can neither write an environment of its own nor
 * replay an older one.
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
            const read = yield* Effect.result(readAppliedVersion(paths.applied, daemonId));
            if (Result.isFailure(read)) {
              // Unreadable for a reason other than absence: without knowing
              // what is held, nothing is applied, so nothing can roll back.
              return yield* refuse(deliveryVersion, 'applied_unreadable', 0);
            }
            const held = read.success;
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
            const entries = parseSecretEntries(plaintext);
            plaintext.fill(0);
            if (entries === null) return yield* refuse(deliveryVersion, 'invalid_entries', held);

            const written = yield* Effect.tryPromise(async () => {
              // The environments first and the version last: a crash between
              // them leaves the version behind, so the same delivery is
              // applied again rather than skipped.
              await writeOwnerOnly(paths.posix, renderPosixSecrets(entries));
              await writeOwnerOnly(paths.fish, renderFishSecrets(entries));
              await writeOwnerOnly(paths.applied, JSON.stringify({ daemonId, deliveryVersion }));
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
            });
            return deliveryVersion;
          }),
        ),
    };
  });
}

/**
 * The version the shells hold; `0` when nothing was ever delivered here, or
 * what is recorded was delivered to another daemon id (the machine was linked
 * again). Fails when the record exists but cannot be read.
 */
function readAppliedVersion(path: string, daemonId: string): Effect.Effect<number, Error> {
  return Effect.tryPromise({
    try: async () => {
      let bytes: Uint8Array;
      try {
        bytes = await readFile(path);
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return 0;
        throw error;
      }
      const parsed = parseJsonBytes(bytes);
      // A torn or foreign record holds no version: the next delivery rewrites it.
      return parsed !== null &&
        isSecretsAppliedRecord(parsed.value) &&
        parsed.value.daemonId === daemonId
        ? parsed.value.deliveryVersion
        : 0;
    },
    catch: (cause) => new Error(`secrets record unreadable: ${String(cause)}`),
  });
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
