import '@merkur/shared/e2e-wasm-bun';
/**
 * Makes one account unlimited, or ordinary again: `users.privileged_at`, which lifts the plan's
 * limits (machines, box pools, snapshots, connector jobs a day) and refuses every purchase.
 *
 * No route, flag or screen sets it. Whoever runs this needs the database itself, which in
 * production listens only on the host's loopback, so the authority is root on the host:
 *
 *   ssh -N -L 8880:127.0.0.1:8880 root@<app host>
 *   bun run apps/server/scripts/account-privilege.ts show   --url http://127.0.0.1:8880 --username <name>
 *   bun run apps/server/scripts/account-privilege.ts grant  --url http://127.0.0.1:8880 --username <name>
 *   bun run apps/server/scripts/account-privilege.ts revoke --url http://127.0.0.1:8880 --username <name>
 *
 * `DB_AUTH_TOKEN` carries the database's token when it has one. Each command names one account
 * by its unique username, and a name that matches none changes nothing and fails.
 */

import type { Kysely } from 'kysely';

import { createDatabase } from '../src/db/client';
import type { DatabaseSchema } from '../src/db/types';

/** What the tool reports of an account. */
export interface AccountStanding {
  readonly username: string;
  /** When the account became unlimited, or null. */
  readonly privilegedAt: number | null;
  /** A Paddle subscription that still bills, which an unlimited account should cancel. */
  readonly billingSubscription: string | null;
}

export class UnknownAccountError extends Error {
  constructor(username: string) {
    super(`no account is named ${JSON.stringify(username)}; nothing changed`);
    this.name = 'UnknownAccountError';
  }
}

export async function readStanding(
  db: Kysely<DatabaseSchema>,
  username: string,
): Promise<AccountStanding> {
  const row = await db
    .selectFrom('users')
    .leftJoin('subscriptions', (join) =>
      join
        .onRef('subscriptions.user_id', '=', 'users.id')
        .on('subscriptions.status', '!=', 'canceled'),
    )
    .select(['users.username', 'users.privileged_at', 'subscriptions.subscription_id'])
    .where('users.username', '=', username)
    .executeTakeFirst();
  if (row === undefined) throw new UnknownAccountError(username);
  return {
    username: row.username,
    privilegedAt: row.privileged_at,
    billingSubscription: row.subscription_id,
  };
}

/**
 * Grants or revokes, for the one account named. A grant keeps the time of an earlier one, so
 * running it twice changes nothing.
 */
export async function setPrivilege(
  db: Kysely<DatabaseSchema>,
  username: string,
  grant: boolean,
  now: number,
): Promise<AccountStanding> {
  const updated = await db
    .updateTable('users')
    .set((eb) => ({
      privileged_at: grant ? eb.fn.coalesce('privileged_at', eb.val(now)) : null,
    }))
    .where('username', '=', username)
    .executeTakeFirst();
  if (Number(updated.numUpdatedRows) !== 1) throw new UnknownAccountError(username);
  return readStanding(db, username);
}

function describe(standing: AccountStanding): string {
  const access =
    standing.privilegedAt === null
      ? 'metered by its plan'
      : `unlimited since ${new Date(standing.privilegedAt).toISOString()}`;
  const billing =
    standing.billingSubscription === null
      ? ''
      : `\n  still billed by Paddle subscription ${standing.billingSubscription}`;
  return `${standing.username}: ${access}${billing}\n`;
}

if (import.meta.main) {
  const [command, ...rest] = process.argv.slice(2);
  const options = parseOptions(rest);
  const url = required(options, 'url');
  const username = required(options, 'username');
  const db = createDatabase(url, process.env.DB_AUTH_TOKEN);
  try {
    if (command === 'show') {
      process.stdout.write(describe(await readStanding(db, username)));
    } else if (command === 'grant' || command === 'revoke') {
      process.stdout.write(`before  ${describe(await readStanding(db, username))}`);
      const after = await setPrivilege(db, username, command === 'grant', Date.now());
      process.stdout.write(`after   ${describe(after)}`);
      if (command === 'grant' && after.billingSubscription !== null) {
        process.stdout.write(
          'Cancel that subscription in Paddle: an unlimited account cannot change it here.\n',
        );
      }
    } else {
      throw new Error(
        'usage: account-privilege.ts <show|grant|revoke> --url <url> --username <name>',
      );
    }
  } finally {
    await db.destroy();
  }
}

function parseOptions(argv: readonly string[]): Map<string, string> {
  const options = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (key === undefined || !key.startsWith('--') || value === undefined) {
      throw new Error(`malformed option near ${key ?? 'end of arguments'}`);
    }
    options.set(key.slice(2), value);
  }
  return options;
}

function required(options: Map<string, string>, name: string): string {
  const value = options.get(name);
  if (value === undefined) throw new Error(`--${name} is required`);
  return value;
}
