import { verifySecretDeliveryKey } from '@merkur/shared/user-authorization';
import { Effect } from 'effect';
import type { Kysely } from 'kysely';

import type { DatabaseSchema } from '../db/types';
import { type InfrastructureError, infrastructureError } from './errors';

/** A box's latest delivery, as the control link sends it. */
export interface StoredSecretDelivery {
  readonly version: number;
  readonly sealed: string;
  readonly certificate: string;
  readonly signature: string;
}

/**
 * What the daemon control link reads and records for a box's secrets: the
 * latest delivery to send, the key a daemon announces, and the version a
 * daemon reports its shells hold.
 */
export interface DaemonSecretsStore {
  delivery(daemonId: string): Effect.Effect<StoredSecretDelivery | null, InfrastructureError>;
  /**
   * Keeps the key a daemon announced, once its identity's two signatures over
   * it verify against the identity this row was linked with. Answers whether
   * it was kept.
   */
  recordKey(
    userId: string,
    daemonId: string,
    key: { readonly publicKey: string; readonly signature: string; readonly p256Signature: string },
  ): Effect.Effect<boolean, InfrastructureError>;
  /** Records the version the daemon's shells hold; never past what was delivered. */
  recordApplied(
    userId: string,
    daemonId: string,
    version: number,
  ): Effect.Effect<void, InfrastructureError>;
}

/**
 * `changed` tells the account's browsers when what they show moved: a key
 * arrived (a box waiting for one can now be sealed to) or a delivery was
 * applied.
 */
export function createDaemonSecretsStore(
  db: Kysely<DatabaseSchema>,
  changed: (userId: string) => Effect.Effect<void>,
): DaemonSecretsStore {
  return {
    delivery: (daemonId) =>
      Effect.tryPromise({
        try: () =>
          db
            .selectFrom('daemons')
            .select([
              'secret_delivery_version',
              'secret_delivery',
              'secret_delivery_certificate',
              'secret_delivery_signature',
            ])
            .where('id', '=', daemonId)
            .executeTakeFirst(),
        catch: infrastructureError('secret-profiles', 'read-delivery'),
      }).pipe(
        Effect.map((row) =>
          row === undefined ||
          row.secret_delivery === null ||
          row.secret_delivery_certificate === null ||
          row.secret_delivery_signature === null ||
          row.secret_delivery_version < 1
            ? null
            : {
                version: row.secret_delivery_version,
                sealed: row.secret_delivery,
                certificate: row.secret_delivery_certificate,
                signature: row.secret_delivery_signature,
              },
        ),
      ),

    recordKey: (userId, daemonId, key) =>
      Effect.tryPromise({
        try: async () => {
          const row = await db
            .selectFrom('daemons')
            .select([
              'daemon_identity_public_key',
              'daemon_identity_p256_public_key',
              'secret_key',
              'secret_key_signature',
              'secret_key_p256_signature',
            ])
            .where('id', '=', daemonId)
            .where('user_id', '=', userId)
            .executeTakeFirst();
          if (row === undefined) return 'refused' as const;
          if (
            row.secret_key === key.publicKey &&
            row.secret_key_signature === key.signature &&
            row.secret_key_p256_signature === key.p256Signature
          ) {
            return 'held' as const;
          }
          if (
            !verifySecretDeliveryKey(
              daemonId,
              row.daemon_identity_public_key,
              row.daemon_identity_p256_public_key,
              key,
            )
          ) {
            return 'refused' as const;
          }
          await db
            .updateTable('daemons')
            .set({
              secret_key: key.publicKey,
              secret_key_signature: key.signature,
              secret_key_p256_signature: key.p256Signature,
            })
            .where('id', '=', daemonId)
            .where('user_id', '=', userId)
            .execute();
          return 'kept' as const;
        },
        catch: infrastructureError('secret-profiles', 'record-key'),
      }).pipe(
        Effect.tap((outcome) => (outcome === 'kept' ? changed(userId) : Effect.void)),
        Effect.map((outcome) => outcome !== 'refused'),
      ),

    recordApplied: (userId, daemonId, version) =>
      Effect.tryPromise({
        try: () =>
          db
            .updateTable('daemons')
            .set({ secret_applied_version: version })
            .where('id', '=', daemonId)
            .where('user_id', '=', userId)
            .where('secret_delivery_version', '>=', version)
            .where('secret_applied_version', '<', version)
            .executeTakeFirst(),
        catch: infrastructureError('secret-profiles', 'record-applied'),
      }).pipe(
        Effect.flatMap((written) =>
          Number(written.numUpdatedRows) > 0 ? changed(userId) : Effect.void,
        ),
      ),
  };
}
