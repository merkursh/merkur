import {
  MAX_SECRET_PROFILES,
  type SignedSecretsIndex,
  type SecretBox,
  type SecretDelivery,
  type SecretProfileListResponse,
} from '@merkur/shared/api-schema';
import { Clock, Context, Data, Effect, Layer } from 'effect';
import type { Kysely, Transaction } from 'kysely';

import { DatabaseService } from '../db/client';
import { tryDatabaseTransactionPromise, withDatabaseTransaction } from '../db/transaction';
import type { DatabaseSchema } from '../db/types';
import { publishSecretsChanged } from './browser-session-presence';
import { DaemonControlServiceTag } from './daemon-control-service';
import { type InfrastructureError, infrastructureError } from './errors';
import { RedisServiceTag } from './redis-service';
import {
  isSecretDeliveryError,
  SECRETS_INDEX_COLUMNS,
  type SecretDeliveryError,
  storedSecretsIndex,
  type WritingBrowser,
  writeDeliveries,
  writeSecretsIndex,
} from './secret-deliveries';

/**
 * An account's secret profiles and their delivery to its boxes.
 *
 * The server keeps ciphertext only, and decides nothing a browser relies on
 * for secrecy. A profile, with the list of boxes that receive it, is sealed in
 * the browser under a key derived from the account root; a delivery is sealed
 * in the browser to one box's delivery key, which that box's identity
 * announced and the browser checked against the binding the root signed.
 * Which boxes the account's deliveries may reach, and which version of each
 * profile and connection record is current, is sealed the same way, in the
 * secrets index. What the server decides is order: a profile's and the
 * index's `version` and each box's delivery revision move by exactly one per
 * write, and a write lands whole or not at all, so two browsers cannot
 * overwrite each other unseen.
 */

export class SecretProfileNotFoundError extends Data.TaggedError('SecretProfileNotFoundError')<{
  readonly profileId: string;
}> {}

/**
 * The write was based on a profile version that has moved on, changes a
 * profile without the secrets index, or names a profile id already taken. The
 * browser reads again and seals again.
 */
export class SecretProfileConflictError extends Data.TaggedError('SecretProfileConflictError')<{
  readonly reason: 'profile_version' | 'profile_exists' | 'index_missing';
}> {}

export class SecretProfileLimitError extends Data.TaggedError('SecretProfileLimitError')<{
  readonly limit: number;
}> {}

export interface SecretProfileWrite {
  readonly nonce: string;
  readonly ciphertext: string;
}

/** A profile's next version, sealed. */
export interface SecretProfileVersionWrite extends SecretProfileWrite {
  readonly id: string;
  readonly version: number;
}

/** Every refusal a write can end in; routes map each to its answer. */
export type SecretProfileError =
  | SecretProfileNotFoundError
  | SecretProfileConflictError
  | SecretProfileLimitError
  | SecretDeliveryError;

type WriteError = InfrastructureError | SecretProfileError;

export interface SecretProfileService {
  list(browser: WritingBrowser): Effect.Effect<SecretProfileListResponse, InfrastructureError>;
  /** Adds a profile at version 1, with the secrets index's next version naming it. */
  create(
    browser: WritingBrowser,
    profileId: string,
    profile: SecretProfileWrite,
    index: SignedSecretsIndex,
  ): Effect.Effect<void, WriteError>;
  /**
   * Writes the next version of each profile in `profiles`, of the secrets
   * index when `index` is not null (it must be, when a profile changes), and
   * each delivery, at the epoch the write leaves, in one transaction: every
   * one or none.
   */
  write(
    browser: WritingBrowser,
    profiles: readonly SecretProfileVersionWrite[],
    index: SignedSecretsIndex | null,
    deliveries: readonly SecretDelivery[],
  ): Effect.Effect<void, WriteError>;
  /**
   * Deletes the profile, with the secrets index's next version and the
   * deliveries that clear the boxes it reached.
   */
  remove(
    browser: WritingBrowser,
    profileId: string,
    index: SignedSecretsIndex,
    deliveries: readonly SecretDelivery[],
  ): Effect.Effect<void, WriteError>;
}

export class SecretProfileServiceTag extends Context.Service<
  SecretProfileServiceTag,
  SecretProfileService
>()('SecretProfileService') {}

export const SecretProfileServiceLive = Layer.effect(
  SecretProfileServiceTag,
  Effect.gen(function* () {
    const db = yield* DatabaseService;
    const control = yield* DaemonControlServiceTag;
    const redis = yield* RedisServiceTag;
    return createSecretProfileService(db, {
      deliveriesChanged: (userId) =>
        control.pushSecretsChanged(userId).pipe(
          // The rows are committed; a daemon also reads its delivery when it
          // next registers, so a lost wake delays a delivery, never loses it.
          Effect.ignore({ log: 'Warn', message: 'secret_delivery_wake_failed' }),
        ),
      profilesChanged: (userId) => publishSecretsChanged(redis, userId),
    });
  }),
);

interface Dependencies {
  /** Wakes the account's control connections to send what changed. */
  readonly deliveriesChanged: (userId: string) => Effect.Effect<void>;
  /** Tells the account's browsers to read their secrets again. */
  readonly profilesChanged: (userId: string) => Effect.Effect<void>;
}

function conflict(reason: SecretProfileConflictError['reason']): never {
  throw new SecretProfileConflictError({ reason });
}

/** Keeps the domain errors thrown inside a transaction as themselves. */
function domainOrInfrastructure(operation: string) {
  return (cause: unknown) =>
    cause instanceof SecretProfileNotFoundError ||
    cause instanceof SecretProfileConflictError ||
    cause instanceof SecretProfileLimitError ||
    isSecretDeliveryError(cause)
      ? cause
      : infrastructureError('secret-profiles', operation)(cause);
}

export function createSecretProfileService(
  db: Kysely<DatabaseSchema>,
  dependencies: Dependencies,
): SecretProfileService {
  const transaction = <A>(
    operation: string,
    work: (trx: Transaction<DatabaseSchema>) => Promise<A>,
  ) =>
    withDatabaseTransaction(db, (trx) =>
      tryDatabaseTransactionPromise({
        try: () => work(trx),
        catch: domainOrInfrastructure(operation),
      }),
    );

  return {
    list: Effect.fn('SecretProfileService.list')(function* (browser: WritingBrowser) {
      const { userId } = browser;
      const [profiles, boxes, account] = yield* Effect.tryPromise({
        try: () =>
          Promise.all([
            db
              .selectFrom('secret_profiles')
              .select(['id', 'version', 'nonce', 'ciphertext', 'updated_at'])
              .where('user_id', '=', userId)
              .orderBy('created_at', 'asc')
              .execute(),
            db
              .selectFrom('daemons')
              .select([
                'id',
                'name',
                'daemon_identity_public_key',
                'daemon_identity_p256_public_key',
                'daemon_binding_json',
                'secret_key',
                'secret_key_signature',
                'secret_key_p256_signature',
                'secret_challenge',
                'secret_delivery_revision',
                'secret_delivery_challenge',
                'secret_delivery_refused',
                'secret_applied_revision',
              ])
              .select((row) =>
                row
                  .exists(
                    row
                      .selectFrom('secret_delivery_refusals')
                      .select('secret_delivery_refusals.daemon_id')
                      .whereRef('secret_delivery_refusals.daemon_id', '=', 'daemons.id')
                      .where('secret_delivery_refusals.delegation_id', '=', browser.delegationId),
                  )
                  .as('refused_here'),
              )
              .where('user_id', '=', userId)
              .where('box_id', 'is not', null)
              .orderBy('name', 'asc')
              .execute(),
            db
              .selectFrom('users')
              .select(SECRETS_INDEX_COLUMNS)
              .where('id', '=', userId)
              .executeTakeFirst(),
          ]),
        catch: infrastructureError('secret-profiles', 'list'),
      });
      return {
        profiles: profiles.map((row) => ({
          id: row.id,
          version: row.version,
          nonce: row.nonce,
          ciphertext: row.ciphertext,
          updatedAt: row.updated_at,
        })),
        // `daemons.id` is the primary key; the generated type leaves it nullable.
        boxes: boxes.flatMap((row): SecretBox[] =>
          row.id === null
            ? []
            : [
                {
                  deviceId: row.id,
                  name: row.name,
                  identityPublicKey: row.daemon_identity_public_key,
                  identityP256PublicKey: row.daemon_identity_p256_public_key,
                  daemonBinding: row.daemon_binding_json,
                  deliveryKey:
                    row.secret_key === null ||
                    row.secret_key_signature === null ||
                    row.secret_key_p256_signature === null
                      ? null
                      : {
                          publicKey: row.secret_key,
                          signature: row.secret_key_signature,
                          p256Signature: row.secret_key_p256_signature,
                        },
                  challenge: row.secret_challenge,
                  deliveryRevision: row.secret_delivery_revision,
                  deliveryChallenge: row.secret_delivery_challenge,
                  appliedRevision: row.secret_applied_revision,
                  deliveryRefused: row.secret_delivery_refused !== 0,
                  refusedHere: Boolean(row.refused_here),
                },
              ],
        ),
        index: storedSecretsIndex(account),
      };
    }),

    create: Effect.fn('SecretProfileService.create')(function* (
      browser: WritingBrowser,
      profileId: string,
      profile: SecretProfileWrite,
      index: SignedSecretsIndex,
    ) {
      const { userId } = browser;
      const now = yield* Clock.currentTimeMillis;
      yield* transaction('create', async (trx) => {
        await writeSecretsIndex(trx, browser, index, now);
        const held = await trx
          .selectFrom('secret_profiles')
          .select(({ fn }) => fn.countAll<number>().as('count'))
          .where('user_id', '=', userId)
          .executeTakeFirstOrThrow();
        if (Number(held.count) >= MAX_SECRET_PROFILES) {
          throw new SecretProfileLimitError({ limit: MAX_SECRET_PROFILES });
        }
        const taken = await trx
          .selectFrom('secret_profiles')
          .select('id')
          .where('id', '=', profileId)
          .executeTakeFirst();
        if (taken !== undefined) conflict('profile_exists');
        await trx
          .insertInto('secret_profiles')
          .values({
            id: profileId,
            user_id: userId,
            version: 1,
            nonce: profile.nonce,
            ciphertext: profile.ciphertext,
            created_at: now,
            updated_at: now,
          })
          .execute();
      });
      yield* dependencies.profilesChanged(userId);
    }),

    write: Effect.fn('SecretProfileService.write')(function* (
      browser: WritingBrowser,
      profiles: readonly SecretProfileVersionWrite[],
      index: SignedSecretsIndex | null,
      deliveries: readonly SecretDelivery[],
    ) {
      const { userId } = browser;
      const now = yield* Clock.currentTimeMillis;
      yield* transaction('write', async (trx) => {
        // A profile that changes without the index that names its version
        // would be one no browser opens.
        if (profiles.length > 0 && index === null) conflict('index_missing');
        const epoch = await writeSecretsIndex(trx, browser, index, now);
        if (new Set(profiles.map((profile) => profile.id)).size !== profiles.length) {
          conflict('profile_version');
        }
        for (const profile of profiles) {
          const written = await trx
            .updateTable('secret_profiles')
            .set({
              version: profile.version,
              nonce: profile.nonce,
              ciphertext: profile.ciphertext,
              updated_at: now,
            })
            .where('id', '=', profile.id)
            .where('user_id', '=', userId)
            .where('version', '=', profile.version - 1)
            .executeTakeFirst();
          if (Number(written.numUpdatedRows) === 1) continue;
          const exists = await trx
            .selectFrom('secret_profiles')
            .select('id')
            .where('id', '=', profile.id)
            .where('user_id', '=', userId)
            .executeTakeFirst();
          if (exists === undefined) throw new SecretProfileNotFoundError({ profileId: profile.id });
          conflict('profile_version');
        }
        await writeDeliveries(trx, browser, deliveries, epoch, now);
      });
      if (deliveries.length > 0) yield* dependencies.deliveriesChanged(userId);
      yield* dependencies.profilesChanged(userId);
    }),

    remove: Effect.fn('SecretProfileService.remove')(function* (
      browser: WritingBrowser,
      profileId: string,
      index: SignedSecretsIndex,
      deliveries: readonly SecretDelivery[],
    ) {
      const { userId } = browser;
      const now = yield* Clock.currentTimeMillis;
      yield* transaction('remove', async (trx) => {
        const epoch = await writeSecretsIndex(trx, browser, index, now);
        const removed = await trx
          .deleteFrom('secret_profiles')
          .where('id', '=', profileId)
          .where('user_id', '=', userId)
          .executeTakeFirst();
        if (Number(removed.numDeletedRows) !== 1) {
          throw new SecretProfileNotFoundError({ profileId });
        }
        await writeDeliveries(trx, browser, deliveries, epoch, now);
      });
      if (deliveries.length > 0) yield* dependencies.deliveriesChanged(userId);
      yield* dependencies.profilesChanged(userId);
    }),
  };
}
