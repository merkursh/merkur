import { randomInt, timingSafeEqual } from 'node:crypto';
import type { WaitedQuarters } from '@merkur/shared/api-schema';
import { Clock, Context, Data, Effect, Layer, Redacted, Result } from 'effect';
import { type Kysely, sql } from 'kysely';

import { type ServerConfig, ServerConfigService } from '../config';
import { DatabaseService } from '../db/client';
import type { DatabaseSchema } from '../db/types';
import { createLogger, type Logger, logWithLoggerEffect } from '../logger';
import { type BoxHostService, BoxHostServiceTag } from './box-host-service';
import { roomForSale } from './box-room';
import { type InfrastructureError, infrastructureError } from './errors';
import { createResendMailSender, type MailSender } from './mail-sender';

/**
 * The waitlist for box room the hosts have sold out.
 *
 * While the hosts have no room for Ultra's pool, or for a Mini box (one
 * quarter pool, the add-on Pro and Ultra buy room in), the app and the
 * website offer a place on the list where they would sell it. An account
 * joins with its own address; a visitor types one and confirms it with a
 * mailed code, so no address is kept that its owner did not ask for. One
 * place per address, in the order joined.
 *
 * Each billing maintenance pass reads the room on sale (`box-room.ts`) and
 * walks the waiting places in order: each whose room fits what is still on
 * sale is sent its one email and holds that room for `WAITLIST_HOLD_MS`. A
 * held room counts as promised to everyone but the account with the place's
 * address (`promisedQuartersSql`), so the person mailed has a day to buy it
 * wherever they read mail, and the next place is mailed only once a hold ends
 * unbought. A place is deleted when its room is bought or its hold ends.
 * Nothing else is ever sent to a place.
 */

/** How long a mailed code confirms its address, as the sign-up code does. */
export const WAITLIST_CODE_TTL_MS = 10 * 60 * 1000;

/** How long the room a place is mailed about is held for its address alone. */
export const WAITLIST_HOLD_MS = 24 * 60 * 60 * 1000;

/** Guesses at one mailed code before it stops confirming anything. */
export const WAITLIST_CODE_MAX_ATTEMPTS = 5;

/** Ultra's pool, in quarter pools: a place that waits for it waits for Ultra. */
const ULTRA_QUARTERS: WaitedQuarters = 4;

const CODE_DOMAIN = 'merkur-waitlist-code';
const CODE_PATTERN = /^\d{6}$/u;

export type WaitlistErrorCode =
  /** This deployment sells no box room or sends no mail, so it keeps no waitlist. */
  | 'waitlist_unavailable'
  /** No live code for the address matched: wrong, used up, or expired. */
  | 'code_invalid';

export class WaitlistError extends Data.TaggedError('WaitlistError')<{
  readonly code: WaitlistErrorCode;
}> {}

export interface RoomWaitlistService {
  /** Whether this deployment keeps a waitlist: it sells box room and sends mail. */
  readonly available: boolean;
  /** Puts the account's address on the list for `quarters`, keeping its place if it has one. */
  join(
    userId: string,
    quarters: WaitedQuarters,
  ): Effect.Effect<void, WaitlistError | InfrastructureError>;
  /** Takes the account's address off the list. */
  leave(userId: string): Effect.Effect<void, InfrastructureError>;
  /**
   * Mails a code to `address`, which a route has already normalized and
   * budgeted, to confirm it waits for `quarters`, replacing any code it was
   * sent before. Answers alike whether the address is on the list or not.
   */
  requestCode(
    address: string,
    quarters: WaitedQuarters,
  ): Effect.Effect<void, WaitlistError | InfrastructureError>;
  /** Puts `address` on the list for what it asked once `code` is the one it was mailed. */
  confirm(address: string, code: string): Effect.Effect<void, WaitlistError | InfrastructureError>;
  /**
   * One pass: forgets expired codes, places an account has since bought and
   * holds that ended, then mails each waiting place, in order, whose room the
   * hosts have on sale, and holds that room for it.
   */
  notify(): Effect.Effect<void, InfrastructureError>;
}

export class RoomWaitlistServiceTag extends Context.Service<
  RoomWaitlistServiceTag,
  RoomWaitlistService
>()('RoomWaitlistService') {}

/**
 * Whether a deployment keeps a waitlist: it sells box room (billing, which
 * needs the website its visitors join from) and sends mail.
 */
export function keepsWaitlist(
  config: Pick<ServerConfig, 'billing' | 'emailDelivery' | 'website'>,
): boolean {
  return (
    config.billing !== undefined &&
    config.emailDelivery !== undefined &&
    config.website !== undefined
  );
}

export const RoomWaitlistServiceLive = Layer.effect(
  RoomWaitlistServiceTag,
  Effect.gen(function* () {
    const config = yield* ServerConfigService;
    const { billing, emailDelivery, website } = config;
    return createRoomWaitlistService({
      db: yield* DatabaseService,
      boxHosts: yield* BoxHostServiceTag,
      // `keepsWaitlist`, spelled out so each field narrows.
      delivery:
        billing === undefined || emailDelivery === undefined || website === undefined
          ? null
          : {
              mail: createResendMailSender(emailDelivery, config.publicOrigin),
              site: new URL(website.origin).host,
            },
      secret: Redacted.value(config.tokenHmacSecret),
      logger: createLogger('waitlist'),
    });
  }),
);

export interface RoomWaitlistOptions {
  readonly db: Kysely<DatabaseSchema>;
  readonly boxHosts: Pick<BoxHostService, 'openHostIds' | 'capacity'>;
  /**
   * Where the list's mail goes out and the website's host its code mail names,
   * or null on a deployment that sells no box room or sends no mail.
   */
  readonly delivery: { readonly mail: MailSender; readonly site: string } | null;
  /** Keys the MACs codes are stored as. */
  readonly secret: string;
  readonly logger: Logger;
}

/** A six-digit code, as the sign-up form's. */
function createCode(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, '0');
}

/**
 * The code is stored as a MAC bound to its address, so a database read yields
 * nothing that confirms one, and a code mailed to one address confirms no other.
 */
function codeMac(secret: string, address: string, code: string): string {
  return new Bun.CryptoHasher('sha256', secret)
    .update(`${CODE_DOMAIN}\0${address}\0${code}`)
    .digest('hex');
}

/** An address as Resend's idempotency keys carry it: a digest, so no key spells it out. */
function addressKey(address: string): string {
  return Bun.CryptoHasher.hash('sha256', `merkur-waitlist-address\0${address}`, 'hex');
}

export function createRoomWaitlistService({
  db,
  boxHosts,
  delivery,
  secret,
  logger,
}: RoomWaitlistOptions): RoomWaitlistService {
  const query = <A>(operation: string, run: () => Promise<A>) =>
    Effect.tryPromise({ try: run, catch: infrastructureError('waitlist', operation) });

  const requireDelivery = () =>
    delivery === null
      ? Effect.fail(new WaitlistError({ code: 'waitlist_unavailable' }))
      : Effect.succeed(delivery);

  /** Adds `address` at the end of the list, or changes what its place waits for. */
  const place = (address: string, userId: string | null, quarters: WaitedQuarters, now: number) =>
    query('join', () =>
      db
        .insertInto('room_waitlist')
        .values({ address, user_id: userId, quarters, joined_at: now })
        .onConflict((conflict) =>
          conflict.column('address').doUpdateSet((row) => ({
            quarters: row.ref('excluded.quarters'),
            // A hold is for the room it was mailed about; asking for other room waits again.
            held_until: sql<number | null>`CASE WHEN room_waitlist.quarters = excluded.quarters
              THEN room_waitlist.held_until ELSE NULL END`,
            // A visitor's confirmation keeps the account an address already names.
            user_id: userId === null ? row.ref('room_waitlist.user_id') : userId,
          })),
        )
        .execute(),
    );

  const accountAddress = (userId: string) =>
    query('read-account', () =>
      db.selectFrom('users').select('username').where('id', '=', userId).executeTakeFirstOrThrow(),
    );

  return {
    available: delivery !== null,

    join: Effect.fn('RoomWaitlist.join')(function* (userId: string, quarters: WaitedQuarters) {
      yield* requireDelivery();
      const { username } = yield* accountAddress(userId);
      yield* place(username, userId, quarters, yield* Clock.currentTimeMillis);
    }),

    leave: Effect.fn('RoomWaitlist.leave')(function* (userId: string) {
      const { username } = yield* accountAddress(userId);
      yield* query('leave', () =>
        db.deleteFrom('room_waitlist').where('address', '=', username).execute(),
      );
    }),

    requestCode: Effect.fn('RoomWaitlist.requestCode')(function* (
      address: string,
      quarters: WaitedQuarters,
    ) {
      const { mail, site } = yield* requireDelivery();
      const code = createCode();
      const now = yield* Clock.currentTimeMillis;
      const mac = codeMac(secret, address, code);
      yield* query('record-code', () =>
        db
          .insertInto('room_waitlist_codes')
          .values({ address, quarters, code_mac: mac, attempts: 0, sent_at: now })
          .onConflict((conflict) =>
            conflict
              .column('address')
              .doUpdateSet({ quarters, code_mac: mac, attempts: 0, sent_at: now }),
          )
          .execute(),
      );
      yield* mail.sendWaitlistCode({
        to: address,
        code,
        quarters,
        site,
        idempotencyKey: `waitlist-code:${addressKey(address)}:${now}`,
      });
    }),

    confirm: Effect.fn('RoomWaitlist.confirm')(function* (address: string, code: string) {
      yield* requireDelivery();
      if (!CODE_PATTERN.test(code)) return yield* new WaitlistError({ code: 'code_invalid' });
      const now = yield* Clock.currentTimeMillis;
      // The guess is counted in the statement that reads the code, so two at
      // once cannot both slip under the limit.
      const live = yield* query('count-guess', () =>
        db
          .updateTable('room_waitlist_codes')
          .set((row) => ({ attempts: row(row.ref('attempts'), '+', 1) }))
          .where('address', '=', address)
          .where('sent_at', '>', now - WAITLIST_CODE_TTL_MS)
          .where('attempts', '<', WAITLIST_CODE_MAX_ATTEMPTS)
          .returning(['code_mac', 'quarters'])
          .executeTakeFirst(),
      );
      if (live === undefined) return yield* new WaitlistError({ code: 'code_invalid' });
      const guessed = Buffer.from(codeMac(secret, address, code), 'hex');
      if (!timingSafeEqual(Buffer.from(live.code_mac, 'hex'), guessed)) {
        return yield* new WaitlistError({ code: 'code_invalid' });
      }
      yield* query('forget-code', () =>
        db.deleteFrom('room_waitlist_codes').where('address', '=', address).execute(),
      );
      yield* place(address, null, live.quarters === 1 ? 1 : ULTRA_QUARTERS, now);
    }),

    notify: Effect.fn('RoomWaitlist.notify')(function* () {
      if (delivery === null) return;
      const now = yield* Clock.currentTimeMillis;
      yield* query('forget-codes', () =>
        db
          .deleteFrom('room_waitlist_codes')
          .where((row) =>
            row.or([
              row('sent_at', '<=', now - WAITLIST_CODE_TTL_MS),
              row('attempts', '>=', WAITLIST_CODE_MAX_ATTEMPTS),
            ]),
          )
          .execute(),
      );
      // An account that has bought Ultra since it joined waits for nothing more.
      yield* query('forget-bought', () =>
        db
          .deleteFrom('room_waitlist')
          .where('quarters', '=', ULTRA_QUARTERS)
          .where('address', 'in', (users) =>
            users
              .selectFrom('users')
              .innerJoin('subscriptions', 'subscriptions.user_id', 'users.id')
              .select('users.username')
              .where('subscriptions.plan', '=', 'ultra')
              .where('subscriptions.status', 'in', ['active', 'past_due']),
          )
          .execute(),
      );
      // A hold that ended unbought frees its room for the next place.
      yield* query('forget-held', () =>
        db.deleteFrom('room_waitlist').where('held_until', '<=', now).execute(),
      );
      const places = yield* query('read-places', () =>
        db
          .selectFrom('room_waitlist')
          .select(['address', 'quarters', 'joined_at'])
          .where('held_until', 'is', null)
          .orderBy('joined_at')
          .orderBy('address')
          .execute(),
      );
      if (places.length === 0) return;
      // Live holds are already counted out of what is on sale.
      let { forSale } = yield* roomForSale(db, boxHosts, logger, null);
      let mailed = 0;
      for (const entry of places) {
        if (entry.quarters > forSale) continue;
        const heldUntil = now + WAITLIST_HOLD_MS;
        const sent = yield* Effect.result(
          delivery.mail.sendRoomBack({
            to: entry.address,
            quarters: entry.quarters,
            heldUntil,
            idempotencyKey: `room-back:${addressKey(entry.address)}:${entry.joined_at}`,
          }),
        );
        if (Result.isFailure(sent)) {
          // Kept waiting for the next pass; Resend's key keeps a resend single.
          yield* logWithLoggerEffect(logger, 'warn', 'room_waitlist_mail_failed', {
            quarters: entry.quarters,
          });
          continue;
        }
        yield* query('hold-place', () =>
          db
            .updateTable('room_waitlist')
            .set({ held_until: heldUntil })
            .where('address', '=', entry.address)
            .where('joined_at', '=', entry.joined_at)
            .execute(),
        );
        forSale -= entry.quarters;
        mailed += 1;
      }
      if (mailed > 0) {
        yield* logWithLoggerEffect(logger, 'info', 'room_waitlist_notified', {
          mailed,
          waiting: places.length - mailed,
        });
      }
    }),
  };
}
