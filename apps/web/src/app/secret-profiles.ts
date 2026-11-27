import { createLogger } from '@merkur/logger';
import type { SecretBox, SecretProfileRecord } from '@merkur/shared/api-schema';
import {
  isSecretProfileContent,
  parseJsonBytes,
  type SecretEntriesProblem,
  type SecretEntry,
  secretEntriesProblem,
} from '@merkur/shared/secret-entries';
import { type Accessor, createOptimistic, refresh } from 'solid-js';

import {
  type ConnectionsResponse,
  createSecretProfile,
  deleteSecretProfile,
  listConnections,
  listSecretProfiles,
  type SealedSecretProfileVersion,
  type SecretDelivery,
  type SecretProfileListResponse,
  writeSecretProfiles,
} from '../api';
import type { ActiveBrowserAccount } from '../auth/account-workflow';
import { loadSecretVaultKey } from '../auth/delegation-vault';
import { decodeBase64Url, decodeBase64UrlExact, encodeBase64Url } from '../auth/encoding';
import { isApiError } from '../lib/api-error';
import { loadE2eWasmModule } from '../lib/e2e-wasm-module';
import { readForAccount, screenLifetime } from '../lib/skeleton-hold';
import {
  type DeliveryContents,
  type DeliveryProfile,
  type DeliverySigner,
  type DeliveryTargets,
  profileOf,
  sealDeliveries,
  verifiedDeliveryKeys,
  waitingBoxes,
  withDeliverySigner,
} from './box-deliveries';
import { boxConnectionsOf, type OpenedConnection, openConnection } from './connection-records';

const logger = createLogger('secret-profiles');

/** A profile name: 1 to 64 characters, not blank. */
export const SECRET_PROFILE_NAME_MAX = 64;
const AES_NONCE_BYTES = 12;

/** One profile, opened in this browser. */
export interface SecretProfile {
  readonly id: string;
  readonly version: number;
  readonly name: string;
  readonly entries: readonly SecretEntry[];
  /** The machines (daemon ids) that receive it, as sealed in it. */
  readonly recipients: readonly string[];
  readonly updatedAt: number;
}

/** Where a box stands with its secrets, as the screen says it. */
export type SecretBoxStatus =
  /** No profile, and nothing left to clear. */
  | 'none'
  /** Its daemon has not announced a key that verifies here: nothing can be sealed to it yet. */
  | 'waiting-for-box'
  /** Sealed and sent; the box has not said its shells hold it yet. */
  | 'sending'
  /** The box's shells hold the latest delivery. */
  | 'synced';

export interface SecretBoxView {
  readonly deviceId: string;
  readonly name: string;
  /** The profile it receives, as the profiles themselves say. */
  readonly profileId: string | null;
  readonly status: SecretBoxStatus;
}

export interface SecretProfilesView {
  /**
   * `locked`: this browser holds no key for the account's secrets, so nothing
   * can be opened or sealed here until the account signs in again.
   */
  readonly locked: boolean;
  readonly profiles: readonly SecretProfile[];
  /** Profiles stored for the account that this browser's key does not open. */
  readonly unreadable: number;
  readonly boxes: readonly SecretBoxView[];
}

export type SecretWriteOutcome =
  | 'saved'
  /** Another browser changed it first: the screen has the current state now. */
  | 'stale'
  /** A box that receives the profile did not prove its key; nothing was sent. */
  | 'unverified'
  | 'limit'
  | 'locked'
  | SecretEntriesProblem
  | 'failed';

/** What the account's secrets are read and changed through. */
export interface SecretProfilesSource {
  account(): ActiveBrowserAccount | null;
  /** Run one request with the account's live access token, refreshing it once on a 401. */
  authorize<T>(signal: AbortSignal, request: (accessToken: string) => Promise<T>): Promise<T>;
  /** Hears that the account's secrets changed, here or elsewhere; returns the unsubscribe. */
  onChanged(listener: () => void): () => void;
}

const EMPTY: SecretProfilesView = { locked: false, profiles: [], unreadable: 0, boxes: [] };

/**
 * Everything one read knows, with what the screen must not hold: the vault
 * key and each box's verified delivery key (`keys`, by device).
 */
interface SecretState extends DeliveryTargets {
  readonly account: ActiveBrowserAccount;
  /** How many profiles the account stores, opened here or not. */
  readonly storedProfiles: number;
  readonly view: SecretProfilesView;
  readonly vaultKey: CryptoKey | null;
  readonly userId: string;
}

/** The account's state every delivery is composed from: its profiles and its connections. */
export interface DeliveryState extends SecretState {
  /** The account's connections, opened where this browser's key opens them. */
  readonly connections: readonly OpenedConnection[];
  /** Whether the account may keep connections: it has box pools. */
  readonly connectionsAvailable: boolean;
}

function profileAad(userId: string, profileId: string, version: number): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(`merkur-secret-profile\0${userId}\0${profileId}\0${version}`);
}

async function sealProfile(
  key: CryptoKey,
  userId: string,
  profile: Pick<SecretProfile, 'id' | 'version' | 'name' | 'entries' | 'recipients'>,
): Promise<SealedSecretProfileVersion> {
  const nonce = crypto.getRandomValues(new Uint8Array(AES_NONCE_BYTES));
  const plaintext = new TextEncoder().encode(
    JSON.stringify({
      name: profile.name,
      entries: profile.entries,
      recipients: profile.recipients,
    }),
  );
  try {
    const ciphertext = new Uint8Array(
      await crypto.subtle.encrypt(
        {
          name: 'AES-GCM',
          iv: nonce,
          additionalData: profileAad(userId, profile.id, profile.version),
        },
        key,
        plaintext,
      ),
    );
    return {
      id: profile.id,
      version: profile.version,
      nonce: encodeBase64Url(nonce),
      ciphertext: encodeBase64Url(ciphertext),
    };
  } finally {
    plaintext.fill(0);
  }
}

async function openProfile(
  key: CryptoKey,
  userId: string,
  record: SecretProfileRecord,
): Promise<SecretProfile | null> {
  let plaintext: Uint8Array;
  try {
    plaintext = new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: decodeBase64UrlExact(record.nonce, AES_NONCE_BYTES, 'profile nonce'),
          additionalData: profileAad(userId, record.id, record.version),
        },
        key,
        decodeBase64Url(record.ciphertext),
      ),
    );
  } catch (error) {
    // Another key, or a record moved to another id or version: it does not open.
    if (error instanceof DOMException && error.name === 'OperationError') return null;
    throw error;
  }
  try {
    const parsed = parseJsonBytes(plaintext);
    if (parsed === null || !isSecretProfileContent(parsed.value)) return null;
    return {
      id: record.id,
      version: record.version,
      name: parsed.value.name,
      entries: parsed.value.entries,
      recipients: parsed.value.recipients,
      updatedAt: record.updatedAt,
    };
  } finally {
    plaintext.fill(0);
  }
}

/** Where a box stands, from what it receives and holds and whether its key verified here. */
export function secretBoxStatus(
  box: Pick<SecretBox, 'deliveryVersion' | 'appliedVersion'>,
  profileId: string | null,
  keyed: boolean,
): SecretBoxStatus {
  if (profileId === null && box.deliveryVersion === box.appliedVersion) return 'none';
  if (!keyed) return 'waiting-for-box';
  if (profileId !== null && box.deliveryVersion === 0) return 'waiting-for-box';
  return box.appliedVersion >= box.deliveryVersion ? 'synced' : 'sending';
}

/** Reads the account's secrets and opens what this browser can. */
async function readSecretState(
  account: ActiveBrowserAccount,
  list: SecretProfileListResponse,
): Promise<SecretState> {
  const userId = account.session.userId;
  const vaultKey = await loadSecretVaultKey(userId);
  await loadE2eWasmModule();
  const keys = verifiedDeliveryKeys(account, list.boxes);
  const opened =
    vaultKey === null
      ? []
      : await Promise.all(list.profiles.map((record) => openProfile(vaultKey, userId, record)));
  const profiles = opened.filter((profile): profile is SecretProfile => profile !== null);
  return {
    view: {
      locked: vaultKey === null,
      profiles,
      unreadable: vaultKey === null ? 0 : list.profiles.length - profiles.length,
      boxes: list.boxes.map((box) => {
        const profileId = profileOf(profiles, box.deviceId)?.id ?? null;
        return {
          deviceId: box.deviceId,
          name: box.name,
          profileId,
          status: secretBoxStatus(box, profileId, keys.has(box.deviceId)),
        };
      }),
    },
    account,
    storedProfiles: list.profiles.length,
    vaultKey,
    userId,
    boxes: list.boxes,
    keys,
  };
}

/**
 * What the account's boxes are sent once `profiles` are its profiles, with its
 * active connections as they are; null when an active connection does not open
 * here, since sealing without it would take it from the boxes.
 */
function contentsOf(
  state: DeliveryState,
  profiles: readonly DeliveryProfile[],
): DeliveryContents | null {
  const connections = boxConnectionsOf(state.connections);
  return connections === null ? null : { profiles, connections };
}

/** The profiles with `profile` in place of the one with its id. */
function replacing(
  profiles: readonly SecretProfile[],
  profile: SecretProfile,
): readonly SecretProfile[] {
  return profiles.map((candidate) => (candidate.id === profile.id ? profile : candidate));
}

/** The recipients that are still this account's boxes: a deleted box drops out. */
function liveRecipients(state: SecretState, recipients: readonly string[]): string[] {
  return recipients.filter((deviceId) => state.boxes.some((box) => box.deviceId === deviceId));
}

function newProfileId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

/** The profiles alone, for a write that seals no delivery. */
async function readState(
  source: Pick<SecretProfilesSource, 'account' | 'authorize'>,
  signal: AbortSignal,
): Promise<SecretState | null> {
  const account = source.account();
  if (account === null) return null;
  const list = await source.authorize(signal, (token) => listSecretProfiles(token, signal));
  return readSecretState(account, list);
}

/** The account's connections, or null for an account without box pools, which keeps none. */
export async function readConnections(
  source: Pick<SecretProfilesSource, 'authorize'>,
  signal: AbortSignal,
): Promise<ConnectionsResponse | null> {
  try {
    return await source.authorize(signal, (token) => listConnections(token, signal));
  } catch (error) {
    if (isApiError(error) && error.code === 'connections_need_boxes') return null;
    throw error;
  }
}

/**
 * Reads everything a delivery is composed from, afresh: the profiles, the
 * boxes and their keys, and the connections, opened where this browser can.
 */
export async function readDeliveryState(
  source: Pick<SecretProfilesSource, 'account' | 'authorize'>,
  signal: AbortSignal,
): Promise<DeliveryState | null> {
  const account = source.account();
  if (account === null) return null;
  const [list, connections] = await Promise.all([
    source.authorize(signal, (token) => listSecretProfiles(token, signal)),
    readConnections(source, signal),
  ]);
  const state = await readSecretState(account, list);
  const records = connections?.connections ?? [];
  const { vaultKey, userId } = state;
  return {
    ...state,
    connectionsAvailable: connections !== null,
    connections: await Promise.all(
      records.map(async (record) => ({
        record,
        secret: vaultKey === null ? null : await openConnection(vaultKey, userId, record),
      })),
    ),
  };
}

/**
 * Seals what each box is sent to every box that has never been sealed
 * anything, once its key verifies and the account gives it something: a box
 * added to a profile before its daemon announced a key, or one created while
 * the account had a connection. Any browser of the account may do it; the
 * delivery version makes a second browser's attempt a refused duplicate.
 */
export async function deliverToWaitingBoxes(
  source: Pick<SecretProfilesSource, 'account' | 'authorize'>,
  signal: AbortSignal,
): Promise<void> {
  const state = await readDeliveryState(source, signal);
  if (state === null || state.vaultKey === null) return;
  const contents = contentsOf(state, state.view.profiles);
  if (contents === null) {
    logger.warn('secret_waiting_delivery_locked', {});
    return;
  }
  const waiting = waitingBoxes(state, contents);
  if (waiting.length === 0) return;
  const deliveries = await withDeliverySigner(state.account, async (sign) =>
    // Every waiting box's key verified, so none is refused here.
    sealDeliveries(state, sign, waiting, contents),
  );
  if (deliveries === null || deliveries.length === 0) return;
  await source.authorize(signal, (token) => writeSecretProfiles(token, [], deliveries, signal));
}

/**
 * Adds a box that has just been linked to `profileId`'s recipients, sealed in
 * the profile, so the box receives it once its daemon announces its key.
 */
export async function addBoxToProfile(
  source: Pick<SecretProfilesSource, 'account' | 'authorize'>,
  profileId: string,
  deviceId: string,
  signal: AbortSignal,
): Promise<void> {
  const state = await readState(source, signal);
  if (state === null || state.vaultKey === null) throw new Error('Secrets are locked');
  const profile = state.view.profiles.find((candidate) => candidate.id === profileId);
  if (profile === undefined) throw new Error('Secret profile is not available');
  const sealed = await sealProfile(state.vaultKey, state.userId, {
    ...profile,
    version: profile.version + 1,
    recipients: [...liveRecipients(state, profile.recipients), deviceId],
  });
  await source.authorize(signal, (token) => writeSecretProfiles(token, [sealed], [], signal));
}

/**
 * Drops a machine that is about to be unlinked from every profile that names
 * it. Its link binding outlives the unlink, so this sealed list is what keeps
 * a later save from sealing to it, whatever box list a server serves.
 */
export async function removeBoxFromProfiles(
  source: Pick<SecretProfilesSource, 'account' | 'authorize'>,
  deviceId: string,
  signal: AbortSignal,
): Promise<void> {
  const state = await readState(source, signal);
  if (state === null) return;
  if (state.vaultKey === null) {
    // A browser that cannot open the profiles cannot take the machine out of
    // them, so it does not unlink one that might still be named there.
    if (state.storedProfiles > 0) throw new Error('Secret profiles are locked in this browser');
    return;
  }
  for (const profile of state.view.profiles) {
    if (!profile.recipients.includes(deviceId)) continue;
    const sealed = await sealProfile(state.vaultKey, state.userId, {
      ...profile,
      version: profile.version + 1,
      recipients: profile.recipients.filter((recipient) => recipient !== deviceId),
    });
    await source.authorize(signal, (token) => writeSecretProfiles(token, [sealed], [], signal));
  }
}

export interface SecretProfiles {
  /** The account's secrets, as an async read: under `<Loading>` until it first lands. */
  readonly view: Accessor<SecretProfilesView>;
  refresh(): void;
  create(name: string, entries: readonly SecretEntry[]): Promise<SecretWriteOutcome>;
  save(
    profileId: string,
    name: string,
    entries: readonly SecretEntry[],
  ): Promise<SecretWriteOutcome>;
  remove(profileId: string): Promise<SecretWriteOutcome>;
  /** Makes `profileId` (or none) what box `deviceId` receives, sealing it now. */
  assign(deviceId: string, profileId: string | null): Promise<SecretWriteOutcome>;
}

/**
 * The account's secret profiles, for the screen that shows them: created by
 * it, read while it is mounted, released with it. Every write reads the state
 * afresh, seals in this browser before anything leaves it, and lands whole or
 * not at all.
 */
export function createSecretProfiles(source: () => SecretProfilesSource): SecretProfiles {
  const [view] = createOptimistic<SecretProfilesView>((previous) => {
    const { account, authorize } = source();
    return readForAccount(previous, account(), EMPTY, async (current, signal) => {
      const list = await authorize(signal, (token) => listSecretProfiles(token, signal));
      return (await readSecretState(current, list)).view;
    });
  });

  const lifetime = {
    signal: screenLifetime(
      (listener) => source().onChanged(listener),
      () => refresh(view),
    ),
  };

  const write = async (
    entries: readonly SecretEntry[],
    run: (
      state: DeliveryState,
      key: CryptoKey,
      sign: DeliverySigner,
    ) => Promise<SecretWriteOutcome>,
  ): Promise<SecretWriteOutcome> => {
    const problem = secretEntriesProblem(entries);
    if (problem !== null) return problem;
    try {
      const state = await readDeliveryState(source(), lifetime.signal);
      if (state === null || state.vaultKey === null) return 'locked';
      const vaultKey = state.vaultKey;
      return await withDeliverySigner(state.account, (sign) => run(state, vaultKey, sign));
    } catch (error) {
      if (isApiError(error)) {
        if (error.code === 'secret_profile_stale' || error.code === 'secret_profile_not_found') {
          return 'stale';
        }
        if (error.code === 'secret_profile_limit') return 'limit';
      }
      logger.warn('secret_profile_write_failed', { error: String(error) });
      return 'failed';
    } finally {
      refresh(view);
    }
  };

  const send = (
    profiles: readonly SealedSecretProfileVersion[],
    deliveries: readonly SecretDelivery[],
  ): Promise<SecretWriteOutcome> =>
    source()
      .authorize(lifetime.signal, (token) =>
        writeSecretProfiles(token, profiles, deliveries, lifetime.signal),
      )
      .then(() => 'saved' as const);

  return {
    view,
    refresh: () => refresh(view),
    create: (name, entries) =>
      write(entries, async (state, key) => {
        const id = newProfileId();
        const sealed = await sealProfile(key, state.userId, {
          id,
          version: 1,
          name,
          entries,
          recipients: [],
        });
        await source().authorize(lifetime.signal, (token) =>
          createSecretProfile(
            token,
            id,
            { nonce: sealed.nonce, ciphertext: sealed.ciphertext },
            lifetime.signal,
          ),
        );
        return 'saved';
      }),
    save: (profileId, name, entries) =>
      write(entries, async (state, key, sign) => {
        const profile = state.view.profiles.find((candidate) => candidate.id === profileId);
        if (profile === undefined) return 'stale';
        const next: SecretProfile = {
          ...profile,
          version: profile.version + 1,
          name,
          entries,
          recipients: liveRecipients(state, profile.recipients),
        };
        const contents = contentsOf(state, replacing(state.view.profiles, next));
        if (contents === null) return 'locked';
        const deliveries = sealDeliveries(state, sign, next.recipients, contents);
        if (deliveries === null) return 'unverified';
        return send([await sealProfile(key, state.userId, next)], deliveries);
      }),
    remove: (profileId) =>
      write([], async (state, _key, sign) => {
        const profile = state.view.profiles.find((candidate) => candidate.id === profileId);
        if (profile === undefined) return 'stale';
        // Every box it reached loses its environment in the same step, and
        // keeps its connections.
        const contents = contentsOf(
          state,
          state.view.profiles.filter((candidate) => candidate.id !== profileId),
        );
        if (contents === null) return 'locked';
        const deliveries = sealDeliveries(state, sign, profile.recipients, contents);
        if (deliveries === null) return 'unverified';
        await source().authorize(lifetime.signal, (token) =>
          deleteSecretProfile(token, profileId, deliveries, lifetime.signal),
        );
        return 'saved';
      }),
    assign: (deviceId, profileId) =>
      write([], async (state, key, sign) => {
        const before = profileOf(state.view.profiles, deviceId);
        if (before?.id === (profileId ?? undefined)) return 'saved';
        const after =
          profileId === null
            ? null
            : state.view.profiles.find((candidate) => candidate.id === profileId);
        if (after === undefined) return 'stale';
        const changed: SecretProfile[] = [];
        if (before !== undefined) {
          changed.push({
            ...before,
            version: before.version + 1,
            recipients: liveRecipients(state, before.recipients).filter(
              (recipient) => recipient !== deviceId,
            ),
          });
        }
        if (after !== null) {
          changed.push({
            ...after,
            version: after.version + 1,
            recipients: [...liveRecipients(state, after.recipients), deviceId],
          });
        }
        const contents = contentsOf(
          state,
          changed.reduce<readonly SecretProfile[]>(replacing, state.view.profiles),
        );
        if (contents === null) return 'locked';
        // The box's own delivery changes now if it can be sealed to; a box
        // with no key yet is sealed it once its key arrives.
        const deliveries = sealDeliveries(state, sign, [deviceId], contents);
        if (deliveries === null) return 'unverified';
        const profiles: SealedSecretProfileVersion[] = await Promise.all(
          changed.map((profile) => sealProfile(key, state.userId, profile)),
        );
        return send(profiles, deliveries);
      }),
  };
}

/**
 * The entries of `sources`, in order, merged into one profile: a later source
 * wins a key both hold. Answers which keys were overridden, for the screen to
 * name before the import is saved.
 */
export function importEntries(sources: readonly Pick<SecretProfile, 'entries'>[]) {
  const merged = new Map<string, string>();
  const overridden = new Set<string>();
  for (const profile of sources) {
    for (const [key, value] of profile.entries) {
      if (merged.has(key) && merged.get(key) !== value) overridden.add(key);
      merged.set(key, value);
    }
  }
  return { entries: [...merged], overridden: [...overridden] };
}
