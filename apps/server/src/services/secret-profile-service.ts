import {
  MAX_SECRET_PROFILES,
  type SealedBoxList,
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
  type SecretDeliveryError,
  type WritingBrowser,
  writeDeliveries,
} from './secret-deliveries';

/**
 * An account's secret profiles and their delivery to its boxes.
 *
 * The server keeps ciphertext only, and decides nothing a browser relies on
 * for secrecy. A profile, with the list of boxes that receive it, is sealed in
 * the browser under a key derived from the account root; a delivery is sealed
 * in the browser to one box's delivery key, which that box's identity
 * announced and the browser checked against the binding the root signed.
 * Which boxes the account's deliveries may reach is sealed the same way, in
 * the box list. What the server decides is order: a profile's and the box
 * list's `version` and each box's delivery revision move by exactly one per
 * write, and a write lands whole or not at all, so two browsers cannot
 * overwrite each other unseen.
 */

export class SecretProfileNotFoundError extends Data.TaggedError('SecretProfileNotFoundError')<{
  readonly profileId: string;
}> {}

/**
 * The write was based on a profile or box-list version that has moved on, or
 * names a profile id already taken. The browser reads again and seals again.
 */
export class SecretProfileConflictError extends Data.TaggedError('SecretProfileConflictError')<{
  readonly reason: 'profile_version' | 'profile_exists' | 'box_list_version';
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
  list(userId: string): Effect.Effect<SecretProfileListResponse, InfrastructureError>;
  create(
    userId: string,
    profileId: string,
    profile: SecretProfileWrite,
  ): Effect.Effect<void, WriteError>;
  /**
   * Writes the next version of each profile in `profiles`, of the box list
   * when `boxList` is not null, and each delivery, in one transaction: every
   * one or none.
   */
  write(
    browser: WritingBrowser,
    profiles: readonly SecretProfileVersionWrite[],
    boxList: SealedBoxList | null,
    deliveries: readonly SecretDelivery[],
  ): Effect.Effect<void, WriteError>;
  /** Deletes the profile, with the deliveries that clear the boxes it reached. */
  remove(
    browser: WritingBrowser,
    profileId: string,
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
    list: Effect.fn('SecretProfileService.list')(function* (userId: string) {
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
                'secret_applied_revision',
              ])
              .where('user_id', '=', userId)
              .where('box_id', 'is not', null)
              .orderBy('name', 'asc')
              .execute(),
            db
              .selectFrom('users')
              .select(['box_list_version', 'box_list_nonce', 'box_list_ciphertext'])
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
                },
              ],
        ),
        boxList:
          account === undefined ||
          account.box_list_version < 1 ||
          account.box_list_nonce === null ||
          account.box_list_ciphertext === null
            ? null
            : {
                version: account.box_list_version,
                nonce: account.box_list_nonce,
                ciphertext: account.box_list_ciphertext,
              },
      };
    }),

    create: Effect.fn('SecretProfileService.create')(function* (
      userId: string,
      profileId: string,
      profile: SecretProfileWrite,
    ) {
      const now = yield* Clock.currentTimeMillis;
      yield* transaction('create', async (trx) => {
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
      boxList: SealedBoxList | null,
      deliveries: readonly SecretDelivery[],
    ) {
      const { userId } = browser;
      const now = yield* Clock.currentTimeMillis;
      yield* transaction('write', async (trx) => {
        if (boxList !== null) {
          const written = await trx
            .updateTable('users')
            .set({
              box_list_version: boxList.version,
              box_list_nonce: boxList.nonce,
              box_list_ciphertext: boxList.ciphertext,
            })
            .where('id', '=', userId)
            .where('box_list_version', '=', boxList.version - 1)
            .executeTakeFirst();
          if (Number(written.numUpdatedRows) !== 1) conflict('box_list_version');
        }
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
        await writeDeliveries(trx, browser, deliveries, now);
      });
      if (deliveries.length > 0) yield* dependencies.deliveriesChanged(userId);
      yield* dependencies.profilesChanged(userId);
    }),

    remove: Effect.fn('SecretProfileService.remove')(function* (
      browser: WritingBrowser,
      profileId: string,
      deliveries: readonly SecretDelivery[],
    ) {
      const { userId } = browser;
      const now = yield* Clock.currentTimeMillis;
      yield* transaction('remove', async (trx) => {
        const removed = await trx
          .deleteFrom('secret_profiles')
          .where('id', '=', profileId)
          .where('user_id', '=', userId)
          .executeTakeFirst();
        if (Number(removed.numDeletedRows) !== 1) {
          throw new SecretProfileNotFoundError({ profileId });
        }
        await writeDeliveries(trx, browser, deliveries, now);
      });
      if (deliveries.length > 0) yield* dependencies.deliveriesChanged(userId);
      yield* dependencies.profilesChanged(userId);
    }),
  };
}
