import {
  MAX_SECRET_DELIVERY_VERSION,
  MAX_SECRET_PROFILES,
  SECRET_DELIVERY_MAX_BYTES,
  SECRET_DELIVERY_MIN_BYTES,
  type SecretBox,
  type SecretDelivery,
  type SecretProfileListResponse,
} from '@merkur/shared/api-schema';
import {
  decodeUserAuthorizationBytes,
  parseUserDelegationCertificate,
  serializeUserDelegationCertificate,
  USER_AUTHORIZATION_PUBLIC_KEY_BYTES,
  type UserDelegationCertificate,
  verifySecretDeliveryAuthorization,
} from '@merkur/shared/user-authorization';
import { Clock, Context, Data, Effect, Layer } from 'effect';
import type { Kysely, Transaction } from 'kysely';

import { DatabaseService } from '../db/client';
import { tryDatabaseTransactionPromise, withDatabaseTransaction } from '../db/transaction';
import type { DatabaseSchema } from '../db/types';
import { publishSecretsChanged } from './browser-session-presence';
import { DaemonControlServiceTag } from './daemon-control-service';
import { type InfrastructureError, infrastructureError } from './errors';
import { RedisServiceTag } from './redis-service';

/**
 * An account's secret profiles and their delivery to its boxes.
 *
 * The server keeps ciphertext only, and decides nothing a browser relies on
 * for secrecy. A profile, with the list of boxes that receive it, is sealed in
 * the browser under a key derived from the account root; a delivery is sealed
 * in the browser to one box's delivery key, which that box's identity
 * announced and the browser checked against the binding the root signed.
 * What the server decides is order: a profile's `version` and each box's
 * delivery version move by exactly one per write, and a write lands whole or
 * not at all, so two browsers cannot overwrite each other unseen.
 */

export class SecretProfileNotFoundError extends Data.TaggedError('SecretProfileNotFoundError')<{
  readonly profileId: string;
}> {}

/** A delivery names a machine that is not one of this account's boxes with a key. */
export class SecretBoxNotFoundError extends Data.TaggedError('SecretBoxNotFoundError')<{
  readonly deviceId: string;
}> {}

/**
 * The write was based on state that has moved on: a profile's version or a
 * box's delivery version. The browser reads again and seals again.
 */
export class SecretProfileConflictError extends Data.TaggedError('SecretProfileConflictError')<{
  readonly reason: 'profile_version' | 'profile_exists' | 'deliveries';
}> {}

export class SecretProfileLimitError extends Data.TaggedError('SecretProfileLimitError')<{
  readonly limit: number;
}> {}

/**
 * A delivery not signed by the browser that sends it: its certificate is not
 * that browser's delegation, or its signature does not verify under the
 * account root. Boxes refuse such a delivery anyway; refusing it here keeps a
 * stolen access token from storing one a box would be sent after every
 * registration.
 */
export class SecretDeliveryUnauthorizedError extends Data.TaggedError(
  'SecretDeliveryUnauthorizedError',
)<{
  readonly deviceId: string;
}> {}

/** The authenticated browser a write comes from. */
export interface WritingBrowser {
  readonly userId: string;
  readonly delegationId: string;
}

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
  | SecretBoxNotFoundError
  | SecretDeliveryUnauthorizedError;

type WriteError = InfrastructureError | SecretProfileError;

export interface SecretProfileService {
  list(userId: string): Effect.Effect<SecretProfileListResponse, InfrastructureError>;
  create(
    userId: string,
    profileId: string,
    profile: SecretProfileWrite,
  ): Effect.Effect<void, WriteError>;
  /**
   * Writes the next version of each profile in `profiles` and each delivery,
   * in one transaction: every one or none.
   */
  write(
    browser: WritingBrowser,
    profiles: readonly SecretProfileVersionWrite[],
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

/** Canonical base64url of a sealed delivery's possible lengths. */
function isSealedDelivery(value: string): boolean {
  const decoded = Buffer.from(value, 'base64url');
  return (
    decoded.byteLength >= SECRET_DELIVERY_MIN_BYTES &&
    decoded.byteLength <= SECRET_DELIVERY_MAX_BYTES &&
    decoded.toString('base64url') === value
  );
}

function conflict(reason: SecretProfileConflictError['reason']): never {
  throw new SecretProfileConflictError({ reason });
}

/**
 * Writes each delivery over the version it follows. A box must be one of the
 * account's boxes whose daemon announced a key, and each box appears once.
 */
async function writeDeliveries(
  trx: Transaction<DatabaseSchema>,
  browser: WritingBrowser,
  deliveries: readonly SecretDelivery[],
  nowMs: number,
): Promise<void> {
  const { userId } = browser;
  if (new Set(deliveries.map((delivery) => delivery.deviceId)).size !== deliveries.length) {
    conflict('deliveries');
  }
  if (deliveries.length === 0) return;
  const account = await trx
    .selectFrom('users')
    .select(['root_public_key', 'root_epoch'])
    .where('id', '=', userId)
    .executeTakeFirstOrThrow();
  const rootPublicKey = decodeUserAuthorizationBytes(
    account.root_public_key,
    USER_AUTHORIZATION_PUBLIC_KEY_BYTES,
    'user-root public key',
  );
  for (const delivery of deliveries) {
    if (delivery.version > MAX_SECRET_DELIVERY_VERSION || !isSealedDelivery(delivery.sealed)) {
      conflict('deliveries');
    }
    const certificate = authorizedCertificate(browser, delivery, {
      rootPublicKey,
      rootEpoch: account.root_epoch,
      nowMs,
    });
    const box = await trx
      .selectFrom('daemons')
      .select(['secret_key'])
      .where('id', '=', delivery.deviceId)
      .where('user_id', '=', userId)
      .where('box_id', 'is not', null)
      .executeTakeFirst();
    if (box === undefined || box.secret_key === null) {
      throw new SecretBoxNotFoundError({ deviceId: delivery.deviceId });
    }
    const written = await trx
      .updateTable('daemons')
      .set({
        secret_delivery_version: delivery.version,
        secret_delivery: delivery.sealed,
        secret_delivery_certificate: certificate,
        secret_delivery_signature: delivery.signature,
      })
      .where('id', '=', delivery.deviceId)
      .where('user_id', '=', userId)
      .where('secret_delivery_version', '=', delivery.version - 1)
      .executeTakeFirst();
    if (Number(written.numUpdatedRows) !== 1) conflict('deliveries');
  }
}

/**
 * The delivery's certificate in canonical form, once it is the sending
 * browser's own delegation and its delegate signed this delivery under the
 * account root; anything else is refused.
 */
function authorizedCertificate(
  browser: WritingBrowser,
  delivery: SecretDelivery,
  account: {
    readonly rootPublicKey: Uint8Array;
    readonly rootEpoch: number;
    readonly nowMs: number;
  },
): string {
  const refuse = () => new SecretDeliveryUnauthorizedError({ deviceId: delivery.deviceId });
  let value: unknown;
  try {
    value = JSON.parse(delivery.certificate);
  } catch (error) {
    if (error instanceof SyntaxError) throw refuse();
    throw error;
  }
  let certificate: UserDelegationCertificate;
  try {
    certificate = parseUserDelegationCertificate(value);
  } catch (error) {
    if (error instanceof Error) throw refuse();
    throw error;
  }
  const canonical = serializeUserDelegationCertificate(certificate);
  if (
    certificate.userId !== browser.userId ||
    certificate.delegationId !== browser.delegationId ||
    !verifySecretDeliveryAuthorization(
      { certificate: canonical, signature: delivery.signature },
      {
        daemonId: delivery.deviceId,
        version: delivery.version,
        sealed: new Uint8Array(Buffer.from(delivery.sealed, 'base64url')),
      },
      {
        rootPublicKey: account.rootPublicKey,
        userId: browser.userId,
        serverOrigin: certificate.serverOrigin,
        rootEpoch: account.rootEpoch,
        nowMs: account.nowMs,
        // The sending browser is authenticated, so its delegation is live.
        revokedDelegationIds: new Set(),
      },
    )
  ) {
    throw refuse();
  }
  return canonical;
}

/** Keeps the domain errors thrown inside a transaction as themselves. */
function domainOrInfrastructure(operation: string) {
  return (cause: unknown) =>
    cause instanceof SecretProfileNotFoundError ||
    cause instanceof SecretProfileConflictError ||
    cause instanceof SecretBoxNotFoundError ||
    cause instanceof SecretProfileLimitError ||
    cause instanceof SecretDeliveryUnauthorizedError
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
      const [profiles, boxes] = yield* Effect.tryPromise({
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
                'secret_delivery_version',
                'secret_applied_version',
              ])
              .where('user_id', '=', userId)
              .where('box_id', 'is not', null)
              .orderBy('name', 'asc')
              .execute(),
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
                  deliveryVersion: row.secret_delivery_version,
                  appliedVersion: row.secret_applied_version,
                },
              ],
        ),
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
      deliveries: readonly SecretDelivery[],
    ) {
      const { userId } = browser;
      const now = yield* Clock.currentTimeMillis;
      yield* transaction('write', async (trx) => {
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
