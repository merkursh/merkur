import { beforeEach, describe, expect, test } from 'bun:test';
import type { Kysely } from 'kysely';

import { createMigratedKyselyDatabase } from '../src/db/migrate';
import type { DatabaseSchema } from '../src/db/types';
import { insertTestSubscription } from '../src/services/billing-test-fixture';
import { readStanding, setPrivilege, UnknownAccountError } from './account-privilege';

let db: Kysely<DatabaseSchema>;

async function addUser(id: string): Promise<void> {
  await db
    .insertInto('users')
    .values({
      id,
      username: `${id}@example.test`,
      opaque_registration_record: 'record',
      root_public_key: 'root-public-key',
      root_key_commitment: `${id}-commitment`,
      root_epoch: 1,
      root_envelope_nonce: 'nonce',
      root_envelope_ciphertext: 'ciphertext',
      created_at: 1,
    })
    .execute();
}

async function privileged(): Promise<Record<string, number | null>> {
  const rows = await db.selectFrom('users').select(['id', 'privileged_at']).execute();
  return Object.fromEntries(rows.map((row) => [row.id ?? '', row.privileged_at]));
}

beforeEach(async () => {
  db = await createMigratedKyselyDatabase<DatabaseSchema>(':memory:');
  await addUser('alice');
  await addUser('bob');
});

describe('account privilege', () => {
  test('a grant changes the one account named, keeps its first time, and a revoke undoes it', async () => {
    const granted = await setPrivilege(db, 'alice@example.test', true, 100);
    expect(granted).toEqual({
      username: 'alice@example.test',
      privilegedAt: 100,
      billingSubscription: null,
    });
    await setPrivilege(db, 'alice@example.test', true, 200);
    expect(await privileged()).toEqual({ alice: 100, bob: null });
    await setPrivilege(db, 'alice@example.test', false, 300);
    expect(await privileged()).toEqual({ alice: null, bob: null });
  });

  test('a name that matches no account changes nothing and fails', async () => {
    await expect(setPrivilege(db, 'nobody@example.test', true, 100)).rejects.toBeInstanceOf(
      UnknownAccountError,
    );
    await expect(setPrivilege(db, '%', true, 100)).rejects.toBeInstanceOf(UnknownAccountError);
    expect(await privileged()).toEqual({ alice: null, bob: null });
  });

  test('a subscription still billing is reported, a cancelled one is not', async () => {
    await insertTestSubscription(db, 'alice', { plan: 'ultra' });
    expect((await readStanding(db, 'alice@example.test')).billingSubscription).not.toBeNull();
    await db.updateTable('subscriptions').set({ status: 'canceled' }).execute();
    expect((await readStanding(db, 'alice@example.test')).billingSubscription).toBeNull();
  });
});
