import type { Kysely } from 'kysely';

import type { DatabaseSchema } from '../src/db/types';

/** A script's `--name value` pairs, refusing a flag without its value or a value without a flag. */
export function parseOptions(argv: readonly string[]): Map<string, string> {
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

export function required(options: Map<string, string>, name: string): string {
  const value = options.get(name);
  if (value === undefined) throw new Error(`--${name} is required`);
  return value;
}

/** The id of the account named `username`, for a script an operator runs against one account. */
export async function accountId(db: Kysely<DatabaseSchema>, username: string): Promise<string> {
  const account = await db
    .selectFrom('users')
    .select('id')
    .where('username', '=', username)
    .executeTakeFirst();
  if (account?.id == null) throw new Error(`no account is named ${JSON.stringify(username)}`);
  return account.id;
}
