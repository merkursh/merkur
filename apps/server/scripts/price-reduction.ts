import '@merkur/shared/e2e-wasm-bun';
/**
 * Grants a price reduction (§ 327n BGB) on one payment of an account's current
 * subscription: refunds that share of it through Paddle and records it, so the
 * plan keeps running whatever share is refunded, all of it included. The
 * payment is the one for the period the plan was not as agreed; its `txn_` id
 * is on the subscription in Paddle's dashboard.
 *
 * Like every operator change, it needs the database itself, which in production listens only on
 * the host's loopback:
 *
 *   ssh -N -L 8880:127.0.0.1:8880 root@<app host>
 *   PADDLE_API_KEY=... bun run apps/server/scripts/price-reduction.ts --url http://127.0.0.1:8880 \
 *     --username <name> --transaction txn_... --percent 40 --reason "<why, as Paddle keeps it>"
 *
 * `--adjustment adj_...` in place of `--percent` and `--reason` records a refund already made in
 * Paddle's dashboard as a reduction, or one whose grant Paddle did not answer: check the
 * dashboard, then record the refund if it is there, or grant it again if not. `DB_AUTH_TOKEN`
 * carries the database's token when it has one.
 */

import { paddleApiOrigin } from '@merkur/config';
import { Effect, Redacted } from 'effect';

import { createDatabase } from '../src/db/client';
import { createPaddleClient } from '../src/services/paddle-client';
import { grantPriceReduction, recordPriceReduction } from '../src/services/price-reduction';
import { parseOptions, required } from './script-options';

if (import.meta.main) {
  const options = parseOptions(process.argv.slice(2));
  const url = required(options, 'url');
  const username = required(options, 'username');
  const transactionId = required(options, 'transaction');
  if (!/^txn_[a-z0-9]+$/.test(transactionId)) throw new Error('--transaction is a txn_ id');
  const apiKey = process.env.PADDLE_API_KEY;
  const apiOrigin = apiKey === undefined ? undefined : paddleApiOrigin(apiKey);
  if (apiKey === undefined || apiOrigin === undefined) {
    throw new Error('PADDLE_API_KEY is required: a pdl_sdbx_apikey_ or pdl_live_apikey_ key');
  }
  const paddle = createPaddleClient({ apiOrigin, apiKey: Redacted.make(apiKey) });
  const db = createDatabase(url, process.env.DB_AUTH_TOKEN);
  try {
    const account = await db
      .selectFrom('users')
      .select('id')
      .where('username', '=', username)
      .executeTakeFirst();
    if (account?.id == null) throw new Error(`no account is named ${JSON.stringify(username)}`);
    const userId = account.id;
    const adjustmentId = options.get('adjustment');
    if (adjustmentId !== undefined) {
      await Effect.runPromise(
        recordPriceReduction(db, paddle, { userId, transactionId, adjustmentId }),
      );
      process.stdout.write(`${username}: ${adjustmentId} is recorded as a price reduction\n`);
    } else {
      const percent = Number(required(options, 'percent'));
      if (!Number.isInteger(percent) || percent < 1 || percent > 100) {
        throw new Error('--percent is a whole number from 1 to 100');
      }
      const reason = required(options, 'reason');
      const granted = await Effect.runPromise(
        grantPriceReduction(db, paddle, { userId, transactionId, percent, reason }),
      );
      process.stdout.write(
        `${username}: ${percent}% of ${transactionId} refunded as a price reduction, ${granted}\n`,
      );
    }
  } finally {
    await db.destroy();
  }
}
