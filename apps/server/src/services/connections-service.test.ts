import { beforeEach, describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import type { ConnectorJobMessagesResponse, SecretDelivery } from '@merkur/shared/api-schema';
import {
  createUserDelegationCertificate,
  deriveUserAuthorizationSigningKey,
  deriveUserRootKeyCommitment,
  encodeUserAuthorizationBytes,
  serializeUserDelegationCertificate,
  signSecretDelivery,
  signSecretsIndex,
  USER_DELEGATION_LIFETIME_MS,
} from '@merkur/shared/user-authorization';
import { Effect, Result } from 'effect';
import { type Kysely, sql } from 'kysely';

import { DatabaseService } from '../db/client';
import { createMigratedKyselyDatabase } from '../db/migrate';
import type { DatabaseSchema } from '../db/types';
import { createLogger } from '../logger';
import { insertTestSubscription } from './billing-test-fixture';
import { BoxHostError, type BoxHostService, type ConnectorJobStart } from './box-host-service';
import { insertTestBoxHosts, NO_STORE_CALLS } from './box-host-test-fixture';
import {
  CONNECTOR_JOB_LIFETIME_MS,
  CONNECTOR_JOB_RETENTION_MS,
  CONNECTOR_JOB_START_WINDOW_MS,
  CONNECTOR_JOBS_PER_DAY,
  CONNECTOR_JOBS_PER_HOST,
  ConnectionConflictError,
  ConnectionNotFoundError,
  ConnectionRenewingError,
  ConnectionsNeedBoxesError,
  ConnectorHostsBusyError,
  ConnectorJobNotFoundError,
  ConnectorJobRunningError,
  ConnectorJobsLimitError,
  createConnectionsService,
  maintainConnectionsEffect,
} from './connections-service';
import {
  CONNECTIONS_NOTIFICATION_PATH,
  connectionRenewalCopy,
  type PushNotificationService,
  PushNotificationServiceTag,
} from './push-notification-service';
import { SecretDeliveryConflictError } from './secret-deliveries';

interface Vector {
  readonly identityPublicKey: string;
  readonly identityP256PublicKey: string;
  readonly publicKey: string;
  readonly signature: string;
  readonly p256Signature: string;
  readonly sealed: string;
}

// SAFETY: the committed vector, written by merkur-e2e's own test, has these fields.
const vector = JSON.parse(
  await readFile(
    new URL('../../../../packages/shared/test-vectors/secret-delivery.json', import.meta.url),
    'utf8',
  ),
) as Vector;

const ORIGIN = 'https://merkur.example';
const ROOTS = {
  alice: deriveUserAuthorizationSigningKey(new Uint8Array(32).fill(0x11)),
  bob: deriveUserAuthorizationSigningKey(new Uint8Array(32).fill(0x12)),
};
const DELEGATE = deriveUserAuthorizationSigningKey(new Uint8Array(32).fill(0x22));
const ALICE = { userId: 'alice', delegationId: 'delegation-a' };
const BOB = { userId: 'bob', delegationId: 'delegation-b' };
const CONNECTION = 'a'.repeat(32);
const OTHER = 'b'.repeat(32);
const THIRD = 'c'.repeat(32);
const SEALED_RECORD = { nonce: 'A'.repeat(16), ciphertext: 'B'.repeat(40) };
const KEM_CIPHERTEXT = 'C'.repeat(2_091);
const HOST_NONCE = Buffer.alloc(32, 3).toString('base64url');

let db: Kysely<DatabaseSchema>;
let woken: string[];
let told: string[];
let host: ReturnType<typeof fakeHost>;

beforeEach(async () => {
  db = await createMigratedKyselyDatabase<DatabaseSchema>(':memory:');
  for (const id of ['alice', 'bob'] as const) {
    await db
      .insertInto('users')
      .values({
        id,
        username: id,
        opaque_registration_record: 'record',
        root_public_key: encodeUserAuthorizationBytes(ROOTS[id].publicKey),
        root_key_commitment: deriveUserRootKeyCommitment(ROOTS[id].publicKey),
        root_epoch: 1,
        root_envelope_nonce: 'nonce',
        root_envelope_ciphertext: 'ciphertext',
        created_at: 0,
      })
      .execute();
  }
  await insertTestSubscription(db, 'alice');
  await insertTestBoxHosts(db, ['host-a', 'host-b']);
  woken = [];
  told = [];
  host = fakeHost(['host-a', 'host-b']);
});

/** What the fake host was asked to start, and how it answers next. */
interface FakeHostState {
  started: ConnectorJobStart[];
  startFailure: BoxHostError | null;
  cancelFailure: BoxHostError | null;
  poll: ConnectorJobMessagesResponse;
}

/** A box host that records what it is asked and answers as told. */
function fakeHost(open: readonly string[]) {
  const calls: string[] = [];
  const state: FakeHostState = {
    started: [],
    startFailure: null,
    cancelFailure: null,
    poll: { messages: [], done: false },
  };
  const service: BoxHostService = {
    openHostIds: () => Effect.succeed(open),
    freeThreads: () => Effect.die(new Error('unexpected freeThreads')),
    createLinked: () => Effect.die(new Error('unexpected createLinked')),
    saveSnapshot: () => Effect.die(new Error('unexpected saveSnapshot')),
    snapshots: () => Effect.die(new Error('unexpected snapshots')),
    removeSnapshot: () => Effect.die(new Error('unexpected removeSnapshot')),
    ...NO_STORE_CALLS,
    start: () => Effect.die(new Error('unexpected start')),
    stop: () => Effect.die(new Error('unexpected stop')),
    remove: () => Effect.die(new Error('unexpected remove')),
    startConnectorJob: (hostId, job) =>
      Effect.suspend(() => {
        calls.push(`start ${hostId} ${job.jobId}`);
        if (state.startFailure !== null) return Effect.fail(state.startFailure);
        state.started.push(job);
        return Effect.succeed(HOST_NONCE);
      }),
    sendConnectorMessage: (hostId, jobId, sealed) =>
      Effect.sync(() => void calls.push(`send ${hostId} ${jobId} ${sealed}`)),
    pollConnectorMessages: (hostId, jobId, after, wait) =>
      Effect.sync(() => {
        calls.push(`poll ${hostId} ${jobId} ${after} ${wait}`);
        return state.poll;
      }),
    cancelConnectorJob: (hostId, jobId) =>
      Effect.suspend(() => {
        calls.push(`cancel ${hostId} ${jobId}`);
        return state.cancelFailure === null ? Effect.void : Effect.fail(state.cancelFailure);
      }),
  };
  return { service, calls, state };
}

function service() {
  return createConnectionsService(db, {
    boxHosts: host.service,
    deliveriesChanged: (userId) => Effect.sync(() => void woken.push(userId)),
    secretsChanged: (userId) => Effect.sync(() => void told.push(userId)),
  });
}

async function addBox(id: string, userId = 'alice'): Promise<void> {
  await db
    .insertInto('daemons')
    .values({
      id,
      user_id: userId,
      name: id,
      platform: 'linux',
      box_id: `box-${id}`,
      daemon_binding_json: '{}',
      daemon_identity_key_commitment: 'commitment',
      daemon_identity_public_key: vector.identityPublicKey,
      daemon_identity_p256_public_key: vector.identityP256PublicKey,
      identity_seal_backend: 'software',
      secret_key: vector.publicKey,
      secret_key_signature: vector.signature,
      secret_key_p256_signature: vector.p256Signature,
      secret_challenge: CHALLENGE,
    })
    .execute();
}

/** The delegation an account's root signed, as its browser holds it. */
function certificateOf(userId: 'alice' | 'bob'): string {
  const now = Date.now();
  return serializeUserDelegationCertificate(
    createUserDelegationCertificate(
      {
        userId,
        rootKeyCommitment: deriveUserRootKeyCommitment(ROOTS[userId].publicKey),
        delegationId: (userId === 'alice' ? ALICE : BOB).delegationId,
        delegatePublicKey: encodeUserAuthorizationBytes(DELEGATE.publicKey),
        scopes: ['terminal-session', 'session-revoke'],
        serverOrigin: ORIGIN,
        rootEpoch: 1,
        issuedAt: now - 1_000,
        expiresAt: now - 1_000 + USER_DELEGATION_LIFETIME_MS,
      },
      ROOTS[userId],
      new Uint8Array(32).fill(0x33),
    ),
  );
}

const CERTIFICATE = certificateOf('alice');

/** The challenge every test box's daemon holds. */
const CHALLENGE = Buffer.alloc(32, 7).toString('base64url');

/**
 * A delivery alice's browser sealed and signed as the box's `revision`,
 * composed at secrets index version `epoch`.
 */
const delivery = (deviceId: string, revision: number, epoch: number): SecretDelivery => ({
  deviceId,
  revision,
  challenge: CHALLENGE,
  epoch,
  sealed: vector.sealed,
  certificate: CERTIFICATE,
  signature: signSecretDelivery(
    DELEGATE,
    deviceId,
    new Uint8Array(Buffer.from(CHALLENGE, 'base64url')),
    epoch,
    new Uint8Array(Buffer.from(vector.sealed, 'base64url')),
  ),
});

/** The account's secrets index's next version, as its browser would sign and write it now. */
async function nextIndex(userId: 'alice' | 'bob') {
  const row = await db
    .selectFrom('users')
    .select('secrets_index_version')
    .where('id', '=', userId)
    .executeTakeFirstOrThrow();
  const version = row.secrets_index_version + 1;
  const [nonce, ciphertext] = ['A'.repeat(16), 'C'.repeat(40)] as const;
  return {
    version,
    nonce,
    ciphertext,
    certificate: certificateOf(userId),
    signature: signSecretsIndex(
      DELEGATE,
      userId,
      version,
      new Uint8Array(Buffer.from(nonce, 'base64url')),
      new Uint8Array(Buffer.from(ciphertext, 'base64url')),
    ),
  };
}

const record = (id: string, provider: 'claude' | 'codex' = 'codex') => ({
  id,
  provider,
  label: provider === 'codex' ? 'Codex' : 'Claude Code',
  ...SEALED_RECORD,
  renewAt: 1_000,
  expiresAt: 2_000,
});

const next = (version: number, renewAt = 5_000) => ({
  version,
  ...SEALED_RECORD,
  renewAt,
  expiresAt: renewAt + 1_000,
});

async function failure<A, E>(effect: Effect.Effect<A, E>): Promise<E> {
  const result = await Effect.runPromise(Effect.result(effect));
  if (!Result.isFailure(result)) throw new Error('expected a failure');
  return result.failure;
}

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

async function connectionRow(id: string) {
  return db
    .selectFrom('connections')
    .select(['version', 'active', 'renewing_until', 'renew_at'])
    .where('id', '=', id)
    .executeTakeFirst();
}

describe('connections', () => {
  test('only an account with pools, or an operator account, connects', async () => {
    const connections = service();
    // Listed to every account, which keeps what its secrets index names.
    expect(await run(connections.list('bob'))).toMatchObject({ available: false, connections: [] });
    for (const refused of [
      connections.create(BOB, record(CONNECTION), await nextIndex('bob'), []),
      connections.lease('bob', CONNECTION, 1),
      connections.reserveJob('bob', 'codex', 'sign-in'),
    ]) {
      expect(await failure<unknown, unknown>(refused)).toBeInstanceOf(ConnectionsNeedBoxesError);
    }
    await db.updateTable('users').set({ privileged_at: 1 }).where('id', '=', 'bob').execute();
    await run(connections.create(BOB, record(CONNECTION), await nextIndex('bob'), []));
    expect(await run(connections.list('bob'))).toMatchObject({ available: true });
    expect((await run(connections.list('bob'))).connections).toHaveLength(1);
  });

  test('a new connection becomes its provider’s active one, and the one before stays inactive', async () => {
    const connections = service();
    await run(connections.create(ALICE, record(CONNECTION), await nextIndex('alice'), []));
    await run(connections.create(ALICE, record(THIRD, 'claude'), await nextIndex('alice'), []));
    await run(connections.create(ALICE, record(OTHER), await nextIndex('alice'), []));
    const listed = (await run(connections.list('alice'))).connections;
    // Listed by creation time; rows made in the same millisecond come by id.
    expect(listed.map((row) => [row.id, row.provider, row.active, row.version]).sort()).toEqual([
      [CONNECTION, 'codex', false, 1],
      [OTHER, 'codex', true, 1],
      [THIRD, 'claude', true, 1],
    ]);
    expect(listed.find((row) => row.id === CONNECTION)).toMatchObject({
      label: 'Codex',
      ...SEALED_RECORD,
      renewAt: 1_000,
      expiresAt: 2_000,
      renewingUntil: null,
    });
    // An id is taken once, by whichever account.
    await db.updateTable('users').set({ privileged_at: 1 }).where('id', '=', 'bob').execute();
    expect(
      await failure(connections.create(BOB, record(CONNECTION), await nextIndex('bob'), [])),
    ).toEqual(new ConnectionConflictError({ reason: 'exists' }));
    expect(told).toEqual(['alice', 'alice', 'alice']);
    expect(woken).toEqual([]);
  });

  test('a write names the version it replaces, and ends the renewal lease', async () => {
    const connections = service();
    await run(connections.create(ALICE, record(CONNECTION), await nextIndex('alice'), []));
    await run(connections.lease('alice', CONNECTION, 1));
    expect(
      await failure(connections.update(ALICE, CONNECTION, next(3), await nextIndex('alice'), [])),
    ).toEqual(new ConnectionConflictError({ reason: 'version' }));
    expect(
      await failure(connections.update(BOB, CONNECTION, next(2), await nextIndex('bob'), [])),
    ).toBeInstanceOf(ConnectionsNeedBoxesError);
    await db.updateTable('users').set({ privileged_at: 1 }).where('id', '=', 'bob').execute();
    expect(
      await failure(connections.update(BOB, CONNECTION, next(2), await nextIndex('bob'), [])),
    ).toBeInstanceOf(ConnectionNotFoundError);
    await run(connections.update(ALICE, CONNECTION, next(2), await nextIndex('alice'), []));
    expect(await connectionRow(CONNECTION)).toEqual({
      version: 2,
      active: 1,
      renewing_until: null,
      renew_at: 5_000,
    });
    // The same version again is stale: another browser wrote it first.
    expect(
      await failure(connections.update(ALICE, CONNECTION, next(2), await nextIndex('alice'), [])),
    ).toBeInstanceOf(ConnectionConflictError);
  });

  test('of two browsers taking the renewal lease at once, one gets it', async () => {
    const connections = service();
    await run(connections.create(ALICE, record(CONNECTION), await nextIndex('alice'), []));
    const [first, second] = await Promise.all([
      Effect.runPromise(Effect.result(connections.lease('alice', CONNECTION, 1))),
      Effect.runPromise(Effect.result(connections.lease('alice', CONNECTION, 1))),
    ]);
    const outcomes = [first, second];
    expect(outcomes.filter(Result.isSuccess)).toHaveLength(1);
    const refused = outcomes.find(Result.isFailure);
    expect(refused?.failure).toBeInstanceOf(ConnectionRenewingError);
    // A lease on a version that moved on is stale, not busy.
    expect(await failure(connections.lease('alice', CONNECTION, 2))).toBeInstanceOf(
      ConnectionConflictError,
    );
    expect(await failure(connections.lease('alice', OTHER, 1))).toBeInstanceOf(
      ConnectionNotFoundError,
    );
    // A lease that ran out can be taken.
    await db
      .updateTable('connections')
      .set({ renewing_until: Date.now() - 1 })
      .execute();
    const until = await run(connections.lease('alice', CONNECTION, 1));
    expect(until).toBeGreaterThan(Date.now());
    expect((await connectionRow(CONNECTION))?.renewing_until).toBe(until);
  });

  test('deliveries move each box by one, in the same step as the record', async () => {
    await addBox('box-1');
    const connections = service();
    await run(
      connections.create(ALICE, record(CONNECTION), await nextIndex('alice'), [
        delivery('box-1', 1, 1),
      ]),
    );
    const box = () =>
      db
        .selectFrom('daemons')
        .select(['secret_delivery_revision', 'secret_delivery'])
        .where('id', '=', 'box-1')
        .executeTakeFirstOrThrow();
    expect(await box()).toEqual({ secret_delivery_revision: 1, secret_delivery: vector.sealed });
    expect(woken).toEqual(['alice']);
    // A delivery that skips a version refuses the whole write.
    expect(
      await failure(
        connections.update(ALICE, CONNECTION, next(2), await nextIndex('alice'), [
          delivery('box-1', 3, 2),
        ]),
      ),
    ).toBeInstanceOf(SecretDeliveryConflictError);
    expect((await connectionRow(CONNECTION))?.version).toBe(1);
    expect(
      await failure(
        connections.create(ALICE, record(OTHER), await nextIndex('alice'), [
          delivery('box-1', 1, 2),
        ]),
      ),
    ).toBeInstanceOf(SecretDeliveryConflictError);
    expect(await connectionRow(OTHER)).toBeUndefined();
    expect((await run(connections.list('alice'))).connections[0]?.active).toBe(true);
    await run(
      connections.update(ALICE, CONNECTION, next(2), await nextIndex('alice'), [
        delivery('box-1', 2, 2),
      ]),
    );
    await run(
      connections.remove(ALICE, CONNECTION, await nextIndex('alice'), [delivery('box-1', 3, 3)]),
    );
    expect((await box()).secret_delivery_revision).toBe(3);
    expect(await connectionRow(CONNECTION)).toBeUndefined();
    expect(
      await failure(connections.remove(ALICE, CONNECTION, await nextIndex('alice'), [])),
    ).toBeInstanceOf(ConnectionNotFoundError);
  });
});

describe('connector jobs', () => {
  test('one job per account runs at once; a cancelled one frees the slot', async () => {
    const connections = service();
    const job = await run(connections.reserveJob('alice', 'codex', 'sign-in'));
    expect(job.hostId).toBe('host-a');
    expect(job.jobId).toMatch(/^[0-9a-f]{32}$/u);
    expect(await failure(connections.reserveJob('alice', 'claude', 'sign-in'))).toBeInstanceOf(
      ConnectorJobRunningError,
    );
    await run(connections.cancelJob('alice', job.jobId));
    expect(host.calls).toEqual([`cancel host-a ${job.jobId}`]);
    await run(connections.reserveJob('alice', 'claude', 'sign-in'));
  });

  test('an account starts at most its daily number of jobs', async () => {
    const now = Date.now();
    await db
      .insertInto('connector_jobs')
      .values(
        Array.from({ length: CONNECTOR_JOBS_PER_DAY }, (_, index) => ({
          id: `done-${index}`,
          user_id: 'alice',
          host_id: 'host-a',
          provider: 'codex',
          kind: 'renew',
          created_at: now - 60_000,
          ended_at: now - 30_000,
        })),
      )
      .execute();
    expect(await failure(service().reserveJob('alice', 'codex', 'renew'))).toEqual(
      new ConnectorJobsLimitError({ limit: CONNECTOR_JOBS_PER_DAY }),
    );
    // Jobs from before the window no longer count.
    await db
      .updateTable('connector_jobs')
      .set({ created_at: now - CONNECTOR_JOB_RETENTION_MS - 1 })
      .execute();
    await run(service().reserveJob('alice', 'codex', 'renew'));
  });

  test('an unlimited account has no daily limit, but still runs one job at once', async () => {
    const now = Date.now();
    await db.updateTable('users').set({ privileged_at: 1 }).where('id', '=', 'bob').execute();
    await db
      .insertInto('connector_jobs')
      .values(
        Array.from({ length: CONNECTOR_JOBS_PER_DAY }, (_, index) => ({
          id: `done-${index}`,
          user_id: 'bob',
          host_id: 'host-a',
          provider: 'codex',
          kind: 'renew',
          created_at: now - 60_000,
          ended_at: now - 30_000,
        })),
      )
      .execute();
    await run(service().reserveJob('bob', 'codex', 'renew'));
    expect(await failure(service().reserveJob('bob', 'claude', 'sign-in'))).toBeInstanceOf(
      ConnectorJobRunningError,
    );
  });

  test('a job goes to the first open host with room, and none has room when all are full', async () => {
    const fill = async (hostId: string) => {
      await db
        .insertInto('connector_jobs')
        .values(
          Array.from({ length: CONNECTOR_JOBS_PER_HOST }, (_, index) => ({
            id: `${hostId}-${index}`,
            user_id: 'bob',
            host_id: hostId,
            provider: 'claude',
            kind: 'sign-in',
            created_at: Date.now(),
          })),
        )
        .execute();
    };
    await fill('host-a');
    const job = await run(service().reserveJob('alice', 'codex', 'sign-in'));
    expect(job.hostId).toBe('host-b');
    await run(service().cancelJob('alice', job.jobId));
    await fill('host-b');
    expect(await failure(service().reserveJob('alice', 'codex', 'sign-in'))).toBeInstanceOf(
      ConnectorHostsBusyError,
    );
  });

  test('messages are relayed to the job’s host unread, and only for the account’s own job', async () => {
    const connections = service();
    const { jobId } = await run(connections.reserveJob('alice', 'codex', 'sign-in'));
    expect(await run(connections.startJob('alice', jobId, KEM_CIPHERTEXT))).toEqual({
      hostNonce: HOST_NONCE,
    });
    expect(host.state.started).toEqual([
      { jobId, provider: 'codex', kind: 'sign-in', ciphertext: KEM_CIPHERTEXT },
    ]);
    await run(connections.sendJobMessage('alice', jobId, 'sealed-code'));
    host.state.poll = { messages: [{ index: 0, sealed: 'sealed-link' }], done: false };
    expect(await run(connections.pollJob('alice', jobId, -1, 25))).toEqual(host.state.poll);
    for (const refused of [
      connections.sendJobMessage('bob', jobId, 'x'),
      connections.pollJob('bob', jobId, -1, 25),
      connections.cancelJob('bob', jobId),
      connections.startJob('bob', jobId, KEM_CIPHERTEXT),
    ]) {
      expect(await failure<unknown, unknown>(refused)).toBeInstanceOf(ConnectorJobNotFoundError);
    }
    expect(host.calls).toEqual([
      `start host-a ${jobId}`,
      `send host-a ${jobId} sealed-code`,
      `poll host-a ${jobId} -1 25`,
    ]);
    // The host's last answer ends the job, and the account may start another.
    host.state.poll = { messages: [{ index: 1, sealed: 'sealed-credential' }], done: true };
    await run(connections.pollJob('alice', jobId, 0, 25));
    await run(connections.reserveJob('alice', 'codex', 'renew'));
  });

  test('a host at capacity ends the job and answers busy', async () => {
    const connections = service();
    const { jobId } = await run(connections.reserveJob('alice', 'claude', 'sign-in'));
    host.state.startFailure = new BoxHostError({
      operation: 'startConnectorJob',
      message: 'connector_capacity',
      status: 409,
    });
    expect(await failure(connections.startJob('alice', jobId, KEM_CIPHERTEXT))).toBeInstanceOf(
      ConnectorHostsBusyError,
    );
    expect(host.calls).toEqual([`start host-a ${jobId}`]);
    // An ended job cannot be started again; a new one can be reserved.
    expect(await failure(connections.startJob('alice', jobId, KEM_CIPHERTEXT))).toBeInstanceOf(
      ConnectorJobNotFoundError,
    );
    await run(connections.reserveJob('alice', 'claude', 'sign-in'));
  });

  test('a reservation starts once and only inside its window; an unstarted one lapses', async () => {
    const connections = service();
    const first = await run(connections.reserveJob('alice', 'codex', 'sign-in'));
    await run(connections.startJob('alice', first.jobId, KEM_CIPHERTEXT));
    // A second start never reaches the host.
    const again = await failure(connections.startJob('alice', first.jobId, KEM_CIPHERTEXT));
    expect(again).toBeInstanceOf(BoxHostError);
    expect(host.calls).toEqual([`start host-a ${first.jobId}`]);
    await run(connections.cancelJob('alice', first.jobId));

    const late = await run(connections.reserveJob('alice', 'codex', 'sign-in'));
    await db
      .updateTable('connector_jobs')
      .set({ created_at: Date.now() - CONNECTOR_JOB_START_WINDOW_MS - 1 })
      .where('id', '=', late.jobId)
      .execute();
    expect(await failure(connections.startJob('alice', late.jobId, KEM_CIPHERTEXT))).toBeInstanceOf(
      ConnectorJobNotFoundError,
    );
    // Never started and out of its window, it no longer holds the account's one job.
    await run(connections.reserveJob('alice', 'codex', 'sign-in'));
  });

  test('a job its host may be running stays live until the host confirms or its time runs out', async () => {
    const connections = service();
    const { jobId } = await run(connections.reserveJob('alice', 'codex', 'renew'));
    host.state.startFailure = new BoxHostError({
      operation: 'startConnectorJob',
      message: 'timed out',
    });
    host.state.cancelFailure = new BoxHostError({
      operation: 'cancelConnectorJob',
      message: 'timed out',
    });
    expect(await failure(connections.startJob('alice', jobId, KEM_CIPHERTEXT))).toBeInstanceOf(
      BoxHostError,
    );
    // The host may have it running: no second job may overlap it.
    expect(await failure(connections.reserveJob('alice', 'codex', 'renew'))).toBeInstanceOf(
      ConnectorJobRunningError,
    );
    await db
      .updateTable('connector_jobs')
      .set({ started_at: Date.now() - CONNECTOR_JOB_LIFETIME_MS - 31_000 })
      .where('id', '=', jobId)
      .execute();
    await run(connections.reserveJob('alice', 'codex', 'renew'));
  });

  test('two reservations racing for the account’s one job: one wins', async () => {
    const connections = service();
    const results = await Promise.all([
      failure(connections.reserveJob('alice', 'codex', 'sign-in')).catch(() => 'reserved'),
      failure(connections.reserveJob('alice', 'claude', 'sign-in')).catch(() => 'reserved'),
    ]);
    expect(results.filter((result) => result === 'reserved')).toHaveLength(1);
    expect(results.filter((result) => result instanceof ConnectorJobRunningError)).toHaveLength(1);
  });
});

describe('connection maintenance', () => {
  test('a due renewal is nudged once, again after the next renewal comes due, and old jobs go', async () => {
    const nudged: string[] = [];
    const unused = () => Effect.die(new Error('unexpected push call'));
    const push: PushNotificationService = {
      getVapidPublicKey: () => null,
      upsertSubscription: unused,
      deleteSubscription: unused,
      notifyTerminalBell: unused,
      notifyFailedSignIn: unused,
      notifyConnectionRenewal: (input) =>
        Effect.sync(() => void nudged.push(`${input.userId} ${input.provider} ${input.state}`)),
    };
    const maintain = () =>
      Effect.runPromise(
        maintainConnectionsEffect(createLogger('connections-test')).pipe(
          Effect.provideService(DatabaseService, db),
          Effect.provideService(PushNotificationServiceTag, push),
        ),
      );
    const connections = service();
    const now = Date.now();
    const later = now + 86_400_000;
    await run(
      connections.create(
        ALICE,
        { ...record(CONNECTION), renewAt: now - 1_000, expiresAt: later },
        await nextIndex('alice'),
        [],
      ),
    );
    // Due, but replaced by a connection that is not: an inactive one is never nudged.
    await run(
      connections.create(
        ALICE,
        { ...record(OTHER, 'claude'), renewAt: now - 1_000, expiresAt: later },
        await nextIndex('alice'),
        [],
      ),
    );
    await run(
      connections.create(
        ALICE,
        { ...record(THIRD, 'claude'), renewAt: now + 60_000, expiresAt: later },
        await nextIndex('alice'),
        [],
      ),
    );
    await db
      .insertInto('connector_jobs')
      .values([
        {
          id: 'old',
          user_id: 'alice',
          host_id: 'host-a',
          provider: 'codex',
          kind: 'renew',
          created_at: now - CONNECTOR_JOB_RETENTION_MS - 1,
        },
        {
          id: 'recent',
          user_id: 'alice',
          host_id: 'host-a',
          provider: 'codex',
          kind: 'renew',
          created_at: now - 1_000,
          ended_at: now,
        },
      ])
      .execute();
    await maintain();
    await maintain();
    expect(nudged).toEqual(['alice codex due']);
    const jobs = await db.selectFrom('connector_jobs').select('id').execute();
    expect(jobs).toEqual([{ id: 'recent' }]);
    // A renewal that has come due again since the last nudge is nudged again:
    // both moved into the past, the renewal after the nudge.
    await db
      .updateTable('connections')
      .set({
        nudged_at: sql<number>`nudged_at - 10000`,
        renew_at: sql<number>`nudged_at - 5000`,
      })
      .where('id', '=', CONNECTION)
      .execute();
    await maintain();
    expect(nudged).toEqual(['alice codex due', 'alice codex due']);
  });

  test('each notice says what the owner does about it, and opens Connections', () => {
    const notice = { userId: 'alice', expiresAt: Date.UTC(2027, 10, 7, 12) } as const;
    expect(connectionRenewalCopy({ ...notice, provider: 'codex', state: 'due' })).toEqual({
      title: 'Codex renewal due',
      body: 'Open Merkur so it can renew Codex for your boxes.',
    });
    expect(connectionRenewalCopy({ ...notice, provider: 'claude', state: 'due' })).toEqual({
      title: 'Claude Code expires soon',
      body: 'Its sign-in stops working on 7 November 2027. Renew it in Settings, Connections.',
    });
    expect(connectionRenewalCopy({ ...notice, provider: 'claude', state: 'expired' })).toEqual({
      title: 'Claude Code sign-in expired',
      body: 'Your boxes can no longer use Claude Code. Renew it in Settings, Connections.',
    });
    expect(CONNECTIONS_NOTIFICATION_PATH).toBe('/#settings=connections');
  });

  test('an unrenewed connection gets one expiry notice, and the reminder it overtook is not sent', async () => {
    const nudged: string[] = [];
    const unused = () => Effect.die(new Error('unexpected push call'));
    const push: PushNotificationService = {
      getVapidPublicKey: () => null,
      upsertSubscription: unused,
      deleteSubscription: unused,
      notifyTerminalBell: unused,
      notifyFailedSignIn: unused,
      notifyConnectionRenewal: (input) =>
        Effect.sync(() => void nudged.push(`${input.provider} ${input.state}`)),
    };
    const maintain = () =>
      Effect.runPromise(
        maintainConnectionsEffect(createLogger('connections-test')).pipe(
          Effect.provideService(DatabaseService, db),
          Effect.provideService(PushNotificationServiceTag, push),
        ),
      );
    const connections = service();
    const now = Date.now();
    // Reminded while it still worked, then left to expire.
    await run(
      connections.create(
        ALICE,
        { ...record(CONNECTION), renewAt: now - 1_000, expiresAt: now + 86_400_000 },
        await nextIndex('alice'),
        [],
      ),
    );
    await maintain();
    // Then it expires: both moved into the past, the expiry after the reminder.
    await db
      .updateTable('connections')
      .set({ nudged_at: sql<number>`nudged_at - 10000`, expires_at: sql<number>`nudged_at - 5000` })
      .where('id', '=', CONNECTION)
      .execute();
    await maintain();
    await maintain();
    expect(nudged).toEqual(['codex due', 'codex expired']);

    // Never reminded before it expired (the server was down): one expiry notice only.
    await run(
      connections.create(
        ALICE,
        { ...record(OTHER, 'claude'), renewAt: now - 2_000, expiresAt: now - 1_000 },
        await nextIndex('alice'),
        [],
      ),
    );
    await maintain();
    expect(nudged).toEqual(['codex due', 'codex expired', 'claude expired']);
  });
});
