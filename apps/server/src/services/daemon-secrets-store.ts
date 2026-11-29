import { verifySecretDeliveryKey } from '@merkur/shared/user-authorization';
import { Effect } from 'effect';
import type { Kysely, Transaction } from 'kysely';

import type { DatabaseSchema } from '../db/types';
import { type InfrastructureError, infrastructureError } from './errors';

/** A box's latest delivery, as the control link sends it. */
export interface StoredSecretDelivery {
  readonly revision: number;
  readonly epoch: number;
  readonly sealed: string;
  readonly certificate: string;
  readonly signature: string;
}

/**
 * What the daemon control link reads and records for a box's secrets: the
 * latest delivery to send, the key and challenge a daemon announces, and what
 * a daemon reports holding after a delivery.
 */
export interface DaemonSecretsStore {
  /**
   * The latest delivery, while it is sealed under the challenge the daemon
   * holds and the daemon has not refused it.
   */
  delivery(daemonId: string): Effect.Effect<StoredSecretDelivery | null, InfrastructureError>;
  /**
   * Keeps the key a daemon announced, once its identity's two signatures over
   * it verify against the identity this row was linked with, and the
   * challenge it holds. Answers whether they were kept.
   */
  recordKey(
    userId: string,
    daemonId: string,
    key: {
      readonly publicKey: string;
      readonly signature: string;
      readonly p256Signature: string;
      readonly challenge: string;
    },
  ): Effect.Effect<boolean, InfrastructureError>;
  /**
   * Records what the daemon holds after a delivery: the challenge the next
   * one must be sealed under, the revision its shells hold when one applied
   * (`0` when it did not; never past what was delivered), and the revision of
   * a delivery it refused or failed to write. A refused delivery is withheld,
   * and the delegation that signed it is recorded as refused, which no browser
   * of that delegation then seals to again until a delivery applies: so each
   * delegation tries at most once, and a daemon that refuses or fails every
   * seal ends the round.
   */
  recordHeld(
    userId: string,
    daemonId: string,
    held: { readonly revision: number; readonly challenge: string; readonly refused: number },
  ): Effect.Effect<void, InfrastructureError>;
}

/**
 * `changed` tells the account's browsers when what they show moved: a key or
 * a new challenge arrived (a box waiting for one, or one whose delivery is
 * stale, can now be sealed to) or a delivery was applied.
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
              'secret_delivery_revision',
              'secret_delivery_epoch',
              'secret_delivery_refused',
              'secret_delivery',
              'secret_delivery_certificate',
              'secret_delivery_signature',
              'secret_delivery_challenge',
              'secret_challenge',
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
          row.secret_delivery_revision < 1 ||
          row.secret_delivery_refused !== 0 ||
          // Sealed under a challenge the daemon has replaced: it opens nowhere.
          row.secret_delivery_challenge === null ||
          row.secret_delivery_challenge !== row.secret_challenge
            ? null
            : {
                revision: row.secret_delivery_revision,
                epoch: row.secret_delivery_epoch,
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
              'secret_challenge',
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
            if (row.secret_challenge === key.challenge) return 'held' as const;
            await newChallenge(db, userId, daemonId, key.challenge);
            return 'kept' as const;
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
          await db.transaction().execute(async (trx) => {
            await trx
              .updateTable('daemons')
              .set({
                secret_key: key.publicKey,
                secret_key_signature: key.signature,
                secret_key_p256_signature: key.p256Signature,
              })
              .where('id', '=', daemonId)
              .where('user_id', '=', userId)
              .execute();
            if (row.secret_challenge !== key.challenge) {
              await newChallenge(trx, userId, daemonId, key.challenge);
            }
          });
          return 'kept' as const;
        },
        catch: infrastructureError('secret-profiles', 'record-key'),
      }).pipe(
        Effect.tap((outcome) => (outcome === 'kept' ? changed(userId) : Effect.void)),
        Effect.map((outcome) => outcome !== 'refused'),
      ),

    recordHeld: (userId, daemonId, held) =>
      Effect.tryPromise({
        try: async () => {
          const applied =
            held.revision > 0
              ? await db
                  .updateTable('daemons')
                  .set({ secret_applied_revision: held.revision })
                  .where('id', '=', daemonId)
                  .where('user_id', '=', userId)
                  .where('secret_delivery_revision', '>=', held.revision)
                  .where('secret_applied_revision', '<', held.revision)
                  .executeTakeFirst()
              : null;
          // A delivery applied: the refusals before it are past.
          if (Number(applied?.numUpdatedRows ?? 0) > 0) {
            await db
              .deleteFrom('secret_delivery_refusals')
              .where('daemon_id', '=', daemonId)
              .execute();
          }
          const challenged = await newChallenge(db, userId, daemonId, held.challenge);
          const refused =
            held.refused > 0
              ? await db.transaction().execute(async (trx) => {
                  // Only the delivery refused, while it is still the one
                  // stored: a newer one written since is not it.
                  const row = await trx
                    .updateTable('daemons')
                    .set({ secret_delivery_refused: 1 })
                    .where('id', '=', daemonId)
                    .where('user_id', '=', userId)
                    .where('secret_delivery_revision', '=', held.refused)
                    .where('secret_delivery_refused', '=', 0)
                    .returning('secret_delivery_delegation')
                    .executeTakeFirst();
                  if (row === undefined) return false;
                  if (row.secret_delivery_delegation !== null) {
                    await trx
                      .insertInto('secret_delivery_refusals')
                      .values({
                        daemon_id: daemonId,
                        delegation_id: row.secret_delivery_delegation,
                      })
                      .onConflict((conflict) => conflict.doNothing())
                      .execute();
                  }
                  return true;
                })
              : false;
          return Number(applied?.numUpdatedRows ?? 0) > 0 || challenged || refused;
        },
        catch: infrastructureError('secret-profiles', 'record-held'),
      }).pipe(Effect.flatMap((moved) => (moved ? changed(userId) : Effect.void))),
  };
}

/** Records `challenge` as the one the daemon holds when it is new; answers whether it moved. */
async function newChallenge(
  db: Kysely<DatabaseSchema> | Transaction<DatabaseSchema>,
  userId: string,
  daemonId: string,
  challenge: string,
): Promise<boolean> {
  const moved = await db
    .updateTable('daemons')
    .set({ secret_challenge: challenge })
    .where('id', '=', daemonId)
    .where('user_id', '=', userId)
    .where((row) =>
      row.or([row('secret_challenge', 'is', null), row('secret_challenge', '!=', challenge)]),
    )
    .executeTakeFirst();
  return Number(moved.numUpdatedRows) > 0;
}
