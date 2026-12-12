import { randomUUID } from 'node:crypto';

import { merkurVersion } from '@merkur/shared';
import type { SessionFeature } from '@merkur/shared/api-schema';
import { Clock, Effect } from 'effect';
import type { Kysely } from 'kysely';

import type { DatabaseSchema } from '../db/types';
import { infrastructureError } from './errors';

/** A User-Agent header is kept up to this many characters; real ones are far shorter. */
const USER_AGENT_MAX_LENGTH = 512;

/** The one order features are stored in, so a notice is spelled one way. */
const FEATURE_ORDER: readonly SessionFeature[] = ['webgpu', 'webtransport'];

/**
 * What the app told an account about the browser it was using, and where:
 * that it cannot open sessions (on the sign-in card or a machine's connect
 * card), or, at a checkout, whichever the plan list said.
 */
export interface BrowserNotice {
  readonly place: 'sign-in' | 'connect' | 'checkout';
  /** The session features the browser lacks; none when it can open sessions. */
  readonly missing: readonly SessionFeature[];
  /** The request's own User-Agent header, as the browser sent it. */
  readonly userAgent: string | null;
}

/**
 * Keeps the record that `notice` was shown. The release is this server's,
 * which is the release whose wording the app showed: one version runs both.
 * A checkout's notice names its transaction; any other is kept once per
 * account, place, browser and release.
 */
export const recordBrowserNotice = Effect.fn('recordBrowserNotice')(function* (
  db: Kysely<DatabaseSchema>,
  userId: string,
  notice: BrowserNotice,
  transactionId: string | null,
) {
  const shownAt = yield* Clock.currentTimeMillis;
  yield* Effect.tryPromise({
    try: () =>
      db
        .insertInto('browser_notices')
        .values({
          id: randomUUID(),
          user_id: userId,
          place: notice.place,
          missing: FEATURE_ORDER.filter((feature) => notice.missing.includes(feature)).join(' '),
          user_agent: (notice.userAgent ?? '').slice(0, USER_AGENT_MAX_LENGTH),
          build: merkurVersion(),
          transaction_id: transactionId,
          shown_at: shownAt,
        })
        .onConflict((conflict) => conflict.doNothing())
        .execute(),
    catch: infrastructureError('database', 'record-browser-notice'),
  });
});
