import '@merkur/shared/e2e-wasm-bun';
/**
 * Sets an alternative transitional period for one account's data transfer when 30 days are
 * technically infeasible (EU Data Act Art. 25(4)), and emails the owner the reason and the date.
 * The `data_request_overdue` alert says when to consider it; the notice must reach the owner
 * within 14 working days of the request. The date may be at most 7 months after the request.
 *
 * Like every operator change, it needs the database itself, which in production listens only on
 * the host's loopback:
 *
 *   ssh -N -L 8880:127.0.0.1:8880 root@<app host>
 *   RESEND_API_KEY=... EMAIL_FROM='Merkur <hello@merkur.sh>' \
 *   bun run apps/server/scripts/data-request-infeasible.ts --url http://127.0.0.1:8880 \
 *     --username <name> --until 2027-03-01 --reason "<why, as the owner will read it>"
 *
 * `DB_AUTH_TOKEN` carries the database's token when it has one, `RESEND_API_URL` overrides
 * Resend's address, and `PUBLIC_ORIGIN` the app origin the email links to.
 */

import { DateTime, Effect, Redacted } from 'effect';

import { createDatabase } from '../src/db/client';
import { setInfeasibleTransition } from '../src/services/data-request-service';
import { createResendMailSender } from '../src/services/mail-sender';
import { parseOptions, required } from './script-options';

if (import.meta.main) {
  const options = parseOptions(process.argv.slice(2));
  const url = required(options, 'url');
  const username = required(options, 'username');
  const reason = required(options, 'reason');
  const untilDay = required(options, 'until');
  const until = Date.parse(`${untilDay}T23:59:59Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(untilDay) || !Number.isFinite(until)) {
    throw new Error('--until is a calendar day, YYYY-MM-DD');
  }
  const resendApiKey = process.env.RESEND_API_KEY;
  const from = process.env.EMAIL_FROM;
  if (resendApiKey === undefined || from === undefined) {
    throw new Error('RESEND_API_KEY and EMAIL_FROM are required: the owner must be told');
  }
  const mail = createResendMailSender(
    {
      resendApiKey: Redacted.make(resendApiKey),
      from,
      resendApiUrl: process.env.RESEND_API_URL ?? 'https://api.resend.com',
    },
    process.env.PUBLIC_ORIGIN ?? 'https://app.merkur.sh',
  );
  const db = createDatabase(url, process.env.DB_AUTH_TOKEN);
  try {
    const account = await db
      .selectFrom('users')
      .select('id')
      .where('username', '=', username)
      .executeTakeFirst();
    if (account?.id == null) throw new Error(`no account is named ${JSON.stringify(username)}`);
    const userId = account.id;
    // The owner's own extension may already end later, and is never shortened.
    const set = await Effect.runPromise(setInfeasibleTransition(db, userId, until, reason));
    const ends = DateTime.formatIsoDateUtc(DateTime.makeUnsafe(set.until));
    await Effect.runPromise(
      mail.sendTransitionExtended({
        to: set.to,
        reason,
        until: ends,
        idempotencyKey: `${userId}:transition-extended:${set.until}`,
      }),
    );
    process.stdout.write(`${username}: transition now ends ${ends}; the owner was emailed\n`);
  } finally {
    await db.destroy();
  }
}
