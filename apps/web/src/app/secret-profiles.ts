import { createLogger } from '@merkur/logger';
import type { SealedSecretsIndex, SecretBox, SecretProfileRecord } from '@merkur/shared/api-schema';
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
  type IndexSigner,
  profileOf,
  sealDeliveries,
  verifiedDeliveryKeys,
  waitingBoxes,
  withDeliverySigner,
} from './box-deliveries';
import { boxConnectionsOf, type OpenedConnection, openConnection } from './connection-records';
import {
  addableBoxes,
  type IndexedBox,
  indexedConnections,
  indexedProfiles,
  indexSeen,
  listedBoxes,
  markIndexSeen,
  openSecretsIndex,
  type SecretsIndex,
  sealSecretsIndex,
  withBox,
  withoutBox,
  withoutProfile,
  withProfiles,
} from './secrets-index';

const logger = createLogger('secret-profiles');

/** A profile name: 1 to 64 characters, not blank. */
export const SECRET_PROFILE_NAME_MAX = 64;
const AES_NONCE_BYTES = 12;
/** How many times a write that lost a compare-and-set to another browser is read and sealed again. */
const WRITE_ATTEMPTS = 3;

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

/** A box of the account's whose root binding verifies but that is not on the secrets index. */
export interface AddableBox {
  readonly deviceId: string;
  readonly name: string;
}

export interface SecretProfilesView {
  /**
   * `locked`: this browser holds no key for the account's secrets, so nothing
   * can be opened or sealed here until the account signs in again.
   */
  readonly locked: boolean;
  /**
   * `intact`: the secrets index opened, is no older than one this browser has
   * opened before, and every record it names is here. When it is not, nothing
   * is written or sealed: what the server served is an older or partial copy.
   */
  readonly intact: boolean;
  readonly profiles: readonly SecretProfile[];
  /** Profiles stored for the account that this browser's key does not open. */
  readonly unreadable: number;
  readonly boxes: readonly SecretBoxView[];
  /** Boxes not on the index, which the user may add one by one. */
  readonly addable: readonly AddableBox[];
}

export type SecretWriteOutcome =
  | 'saved'
  /** Another browser changed it first: the screen has the current state now. */
  | 'stale'
  /** A box that receives the profile did not prove its key; nothing was sent. */
  | 'unverified'
  /** The server served an older or partial copy of the account's secrets; nothing was written. */
  | 'untrusted'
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

const EMPTY: SecretProfilesView = {
  locked: false,
  intact: true,
  profiles: [],
  unreadable: 0,
  boxes: [],
  addable: [],
};

/**
 * Everything one read knows, with what the screen must not hold: the vault
 * key and each box's verified delivery key (`keys`, by device).
 */
interface SecretState extends DeliveryTargets {
  readonly account: ActiveBrowserAccount;
  /** How many profiles the account stores, opened here or not. */
  readonly storedProfiles: number;
  /** Whether the account stores a secrets index, opened here or not. */
  readonly storedIndex: boolean;
  readonly view: SecretProfilesView;
  readonly vaultKey: CryptoKey | null;
  readonly userId: string;
  /**
   * The account's secrets index as it opened here; `null` when the browser
   * holds no vault key or the record does not open.
   */
  readonly index: SecretsIndex | null;
  /** Whether the index and every record it names can be written from (`view.intact`). */
  readonly intact: boolean;
}

/** The account's state every delivery is composed from: its profiles and its connections. */
export interface DeliveryState extends SecretState {
  /** The connections the index names, active as it says, opened where this browser's key opens them. */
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
  box: Pick<SecretBox, 'deliveryRevision' | 'appliedRevision' | 'challenge'>,
  profileId: string | null,
  keyed: boolean,
): SecretBoxStatus {
  if (profileId === null && box.deliveryRevision === box.appliedRevision) return 'none';
  if (!keyed || box.challenge === null) return 'waiting-for-box';
  if (profileId !== null && box.deliveryRevision === 0) return 'waiting-for-box';
  return box.appliedRevision >= box.deliveryRevision ? 'synced' : 'sending';
}

/**
 * Opens the account's secrets index: `null` without a vault key or when it
 * does not open; `replayed` when it is older than one this browser opened
 * before (an absent one included), which this browser never writes over.
 */
async function openIndex(
  account: ActiveBrowserAccount,
  vaultKey: CryptoKey | null,
  sealed: SealedSecretsIndex | null,
): Promise<{ readonly index: SecretsIndex | null; readonly replayed: boolean }> {
  if (vaultKey === null) return { index: null, replayed: false };
  const index = await openSecretsIndex(vaultKey, account.session.userId, sealed);
  if (index === null) {
    logger.warn('secrets_index_unreadable', {});
    return { index: null, replayed: false };
  }
  const seen = indexSeen(account);
  if (index.version < seen) {
    logger.warn('secrets_index_replayed', { version: index.version, seen });
    return { index, replayed: true };
  }
  // The record's own version, which the open bound through its associated
  // data: the mark is a count, and holds nothing the index says.
  markIndexSeen(account, sealed?.version ?? 0);
  return { index, replayed: false };
}

/**
 * The account's secrets index as this browser may read from it: `null`
 * without a vault key, when it does not open, or when it is older than one
 * this browser opened before.
 */
export async function openTrustedIndex(
  account: ActiveBrowserAccount,
  vaultKey: CryptoKey | null,
  sealed: SealedSecretsIndex | null,
): Promise<SecretsIndex | null> {
  const { index, replayed } = await openIndex(account, vaultKey, sealed);
  return replayed ? null : index;
}

/** Reads the account's secrets and opens what this browser can. */
async function readSecretState(
  account: ActiveBrowserAccount,
  list: SecretProfileListResponse,
): Promise<SecretState> {
  const userId = account.session.userId;
  const vaultKey = await loadSecretVaultKey(userId);
  await loadE2eWasmModule();
  const { index, replayed } = await openIndex(account, vaultKey, list.index);
  // Only a box on the index, under the identity its binding names, is one of
  // the account's boxes here; any other the server shows is left out.
  const trusted = replayed ? null : index;
  const listed = listedBoxes(account, trusted, list.boxes);
  const keys = verifiedDeliveryKeys(account, list.boxes, listed);
  // Only the records the index names, at the versions it names, are opened.
  const named =
    trusted === null ? { records: [], whole: false } : indexedProfiles(trusted, list.profiles);
  const opened =
    vaultKey === null
      ? []
      : await Promise.all(named.records.map((record) => openProfile(vaultKey, userId, record)));
  const profiles = opened.filter((profile): profile is SecretProfile => profile !== null);
  const intact = trusted !== null && named.whole && profiles.length === named.records.length;
  return {
    view: {
      locked: vaultKey === null,
      intact: vaultKey === null || intact,
      profiles,
      unreadable: vaultKey === null ? 0 : named.records.length - profiles.length,
      boxes: list.boxes
        .filter((box) => listed.has(box.deviceId))
        .map((box) => {
          const profileId = profileOf(profiles, box.deviceId)?.id ?? null;
          return {
            deviceId: box.deviceId,
            name: box.name,
            profileId,
            status: secretBoxStatus(box, profileId, keys.has(box.deviceId)),
          };
        }),
      addable: addableBoxes(account, trusted, list.boxes).map((entry) => ({
        deviceId: entry.deviceId,
        name: list.boxes.find((box) => box.deviceId === entry.deviceId)?.name ?? entry.deviceId,
      })),
    },
    account,
    storedProfiles: list.profiles.length,
    storedIndex: list.index !== null,
    vaultKey,
    userId,
    index: trusted,
    intact,
    boxes: list.boxes,
    listed,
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

/**
 * The recipients still on the account's secrets index: a box taken off it
 * drops out. One the server leaves out of what it shows stays, so the server
 * cannot take a box out of a profile by hiding it during a save.
 */
function liveRecipients(state: SecretState, recipients: readonly string[]): string[] {
  const listed = new Set(state.index?.boxes.map((box) => box.deviceId));
  return recipients.filter((deviceId) => listed.has(deviceId));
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

/**
 * The account's connections, and whether it may make them: an account without
 * box pools still lists those it keeps, which its secrets index names.
 */
export function readConnections(
  source: Pick<SecretProfilesSource, 'authorize'>,
  signal: AbortSignal,
): Promise<ConnectionsResponse> {
  return source.authorize(signal, (token) => listConnections(token, signal));
}

/**
 * Reads everything a delivery is composed from, afresh: the profiles, the
 * boxes and their keys, and the connections the index names, opened where
 * this browser can. Both reads carry the index; they must agree, or the state
 * is not one to write from.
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
  const { vaultKey, userId, index } = state;
  const sameIndex = (connections.index?.version ?? 0) === (list.index?.version ?? 0);
  const named =
    index === null
      ? { records: [], whole: false }
      : indexedConnections(index, connections.connections);
  return {
    ...state,
    intact: state.intact && sameIndex && named.whole,
    view: { ...state.view, intact: state.view.intact && sameIndex && named.whole },
    connectionsAvailable: connections.available,
    connections: await Promise.all(
      named.records.map(async (record) => ({
        record,
        secret: vaultKey === null ? null : await openConnection(vaultKey, userId, record),
      })),
    ),
  };
}

/** Raised inside a write to end it with an outcome. */
class WriteRefused extends Error {
  constructor(readonly outcome: Exclude<SecretWriteOutcome, 'saved'>) {
    super(outcome);
  }
}

/**
 * Reads afresh and runs `write` from a state it may write from: the vault key
 * opens the index, which is whole and no older than one seen here. Read and
 * sealed again when another browser wrote first.
 */
async function writeFromIntact<S extends SecretState>(
  read: () => Promise<S | null>,
  write: (
    state: S,
    key: CryptoKey,
    index: SecretsIndex,
    sign: DeliverySigner,
    signIndex: IndexSigner,
  ) => Promise<void>,
): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    const state = await read();
    if (state === null || state.vaultKey === null) throw new WriteRefused('locked');
    if (!state.intact || state.index === null) throw new WriteRefused('untrusted');
    const { vaultKey, index } = state;
    try {
      await withDeliverySigner(state.account, (sign, signIndex) =>
        write(state, vaultKey, index, sign, signIndex),
      );
      return;
    } catch (error) {
      const stale = isApiError(error) && error.code === 'secret_profile_stale';
      if (!stale || attempt >= WRITE_ATTEMPTS) throw error;
    }
  }
}

/**
 * Seals what each box is sent to every box on the secrets index that needs
 * it, once its key verifies and the account gives it something: a box added
 * to a profile before its daemon announced a key, one created while the
 * account had a connection, one whose last delivery was sealed under a
 * challenge its daemon has replaced, or one whose daemon refused a delivery of
 * another delegation. Any browser of the account may do it; the delivery
 * revision makes a second browser's attempt a refused duplicate.
 */
export async function deliverToWaitingBoxes(
  source: Pick<SecretProfilesSource, 'account' | 'authorize'>,
  signal: AbortSignal,
): Promise<void> {
  const state = await readDeliveryState(source, signal);
  if (state === null || state.vaultKey === null || !state.intact || state.index === null) return;
  const contents = contentsOf(state, state.view.profiles);
  if (contents === null) {
    logger.warn('secret_waiting_delivery_locked', {});
    return;
  }
  const waiting = waitingBoxes(state, contents);
  if (waiting.length === 0) return;
  const epoch = state.index.version;
  const deliveries = await withDeliverySigner(state.account, async (sign) =>
    // Every waiting box's key verified, so none is refused here.
    sealDeliveries(state, sign, waiting, contents, epoch),
  );
  if (deliveries === null || deliveries.length === 0) return;
  await source.authorize(signal, (token) =>
    writeSecretProfiles(token, [], null, deliveries, signal),
  );
}

/** Whether this browser can open, and so write, the account's secrets index. */
export async function canListBoxes(
  source: Pick<SecretProfilesSource, 'account' | 'authorize'>,
  signal: AbortSignal,
): Promise<boolean> {
  const state = await readState(source, signal);
  return state !== null && state.vaultKey !== null && state.intact;
}

/**
 * Puts a box on the account's secrets index, under the identity its binding
 * names, and on `profileId`'s recipients when one is given, in one write: the
 * box receives its delivery once its daemon announces its key. A box just
 * linked comes here, and so does one the user adds by hand. Refused when the
 * index already holds the box's id under another identity.
 */
export async function addLinkedBox(
  source: Pick<SecretProfilesSource, 'account' | 'authorize'>,
  entry: IndexedBox,
  profileId: string | null,
  signal: AbortSignal,
): Promise<void> {
  await writeFromIntact(
    () => readState(source, signal),
    async (state, key, index, _sign, signIndex) => {
      const listed = withBox(index, entry);
      if (listed === null)
        throw new Error(
          'Box id was removed, is listed under another identity, or the index is full',
        );
      // A profile deleted meanwhile is left out: the box still goes on the
      // index, which is the one place it can be put afterwards.
      const profile =
        profileId === null
          ? undefined
          : state.view.profiles.find((candidate) => candidate.id === profileId);
      if (profileId !== null && profile === undefined) {
        logger.warn('box_secret_profile_gone', { profileId });
      }
      const changed =
        profile === undefined
          ? []
          : [
              {
                ...profile,
                version: profile.version + 1,
                recipients: [...liveRecipients(state, profile.recipients), entry.deviceId],
              },
            ];
      if (listed === index && changed.length === 0) return;
      const next = changed.length === 0 ? listed : withProfiles(listed, changed);
      const sealedIndex = signIndex(await sealSecretsIndex(key, state.userId, next));
      const profiles = await Promise.all(
        changed.map((profile) => sealProfile(key, state.userId, profile)),
      );
      await source.authorize(signal, (token) =>
        writeSecretProfiles(token, profiles, sealedIndex, [], signal),
      );
    },
  );
}

/**
 * Takes a machine that is about to be unlinked off the secrets index and out
 * of every profile that names it. Its link binding outlives the unlink, so
 * these sealed records are what keep a later write from sealing to it,
 * whatever boxes a server serves.
 */
export async function removeBoxFromProfiles(
  source: Pick<SecretProfilesSource, 'account' | 'authorize'>,
  deviceId: string,
  signal: AbortSignal,
): Promise<void> {
  const read = await readState(source, signal);
  if (read === null) return;
  if (read.vaultKey === null) {
    // A browser that cannot open the secrets cannot take the machine off
    // them, so it does not unlink one that might still be there.
    if (read.storedProfiles > 0 || read.storedIndex) {
      throw new Error('Secret profiles are locked in this browser');
    }
    return;
  }
  // As many profiles as one write carries, the index with them, until none
  // names the machine and the index no longer holds it.
  for (;;) {
    let done = false;
    await writeFromIntact(
      () => readState(source, signal),
      async (state, key, index, _sign, signIndex) => {
        const changed = state.view.profiles
          .filter((profile) => profile.recipients.includes(deviceId))
          .slice(0, 2)
          .map((profile) => ({
            ...profile,
            version: profile.version + 1,
            recipients: profile.recipients.filter((recipient) => recipient !== deviceId),
          }));
        const unlisted = withoutBox(index, deviceId);
        if (unlisted === index && changed.length === 0) {
          done = true;
          return;
        }
        const next = changed.length === 0 ? unlisted : withProfiles(unlisted, changed);
        const sealedIndex = signIndex(await sealSecretsIndex(key, state.userId, next));
        const profiles = await Promise.all(
          changed.map((profile) => sealProfile(key, state.userId, profile)),
        );
        await source.authorize(signal, (token) =>
          writeSecretProfiles(token, profiles, sealedIndex, [], signal),
        );
      },
    );
    if (done) return;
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
  /** Puts box `deviceId`, which the user chose as theirs, on the secrets index. */
  addBox(deviceId: string): Promise<SecretWriteOutcome>;
}

/**
 * The account's secret profiles, for the screen that shows them: created by
 * it, read while it is mounted, released with it. Every write reads the state
 * afresh, seals in this browser before anything leaves it, and lands whole or
 * not at all, with the secrets index's next version that names what changed.
 */
export function createSecretProfiles(source: () => SecretProfilesSource): SecretProfiles {
  const [view] = createOptimistic<SecretProfilesView>((previous) => {
    const { account, authorize } = source();
    return readForAccount(previous, account(), EMPTY, async (current, signal) => {
      const [list, connections] = await Promise.all([
        authorize(signal, (token) => listSecretProfiles(token, signal)),
        readConnections({ authorize }, signal),
      ]);
      const state = await readSecretState(current, list);
      const sameIndex = (connections.index?.version ?? 0) === (list.index?.version ?? 0);
      return { ...state.view, intact: state.view.intact && sameIndex };
    });
  });

  const lifetime = {
    signal: screenLifetime(
      (listener) => source().onChanged(listener),
      () => refresh(view),
    ),
  };

  /**
   * Runs one change and answers how it ended: its own outcome, or what a
   * refusal or failure on the way means. The view is read again either way.
   */
  const settle = async (change: () => Promise<SecretWriteOutcome>): Promise<SecretWriteOutcome> => {
    try {
      return await change();
    } catch (error) {
      if (error instanceof WriteRefused) return error.outcome;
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

  /**
   * One write from an intact state, with this browser's signer: `run` answers
   * the profiles it changes, the index after them, and the deliveries to seal
   * from the contents they leave.
   */
  const write = async (
    entries: readonly SecretEntry[],
    run: (
      state: DeliveryState,
      key: CryptoKey,
      index: SecretsIndex,
      sign: DeliverySigner,
      signIndex: IndexSigner,
    ) => Promise<void>,
  ): Promise<SecretWriteOutcome> => {
    const problem = secretEntriesProblem(entries);
    if (problem !== null) return problem;
    return settle(async () => {
      await writeFromIntact(() => readDeliveryState(source(), lifetime.signal), run);
      return 'saved';
    });
  };

  /** The deliveries for `deviceIds` from `contents` at `epoch`; refused when a key did not verify. */
  const seal = (
    state: DeliveryState,
    sign: DeliverySigner,
    deviceIds: readonly string[],
    contents: DeliveryContents | null,
    epoch: number,
  ): SecretDelivery[] => {
    if (contents === null) throw new WriteRefused('locked');
    const deliveries = sealDeliveries(state, sign, deviceIds, contents, epoch);
    if (deliveries === null) throw new WriteRefused('unverified');
    return deliveries;
  };

  /** Writes `changed` profiles, the index after them, and their deliveries. */
  const writeProfiles = async (
    state: DeliveryState,
    key: CryptoKey,
    index: SecretsIndex,
    sign: DeliverySigner,
    signIndex: IndexSigner,
    changed: readonly SecretProfile[],
    deviceIds: readonly string[],
  ): Promise<void> => {
    const next = withProfiles(index, changed);
    const contents = contentsOf(
      state,
      changed.reduce<readonly SecretProfile[]>(replacing, state.view.profiles),
    );
    const deliveries = seal(state, sign, deviceIds, contents, next.version);
    const [sealedIndex, profiles] = await Promise.all([
      sealSecretsIndex(key, state.userId, next).then(signIndex),
      Promise.all(changed.map((profile) => sealProfile(key, state.userId, profile))),
    ]);
    await source().authorize(lifetime.signal, (token) =>
      writeSecretProfiles(token, profiles, sealedIndex, deliveries, lifetime.signal),
    );
  };

  return {
    view,
    refresh: () => refresh(view),
    create: (name, entries) =>
      write(entries, async (state, key, index, _sign, signIndex) => {
        const id = newProfileId();
        const [sealed, sealedIndex] = await Promise.all([
          sealProfile(key, state.userId, { id, version: 1, name, entries, recipients: [] }),
          sealSecretsIndex(key, state.userId, withProfiles(index, [{ id, version: 1 }])).then(
            signIndex,
          ),
        ]);
        await source().authorize(lifetime.signal, (token) =>
          createSecretProfile(
            token,
            id,
            { nonce: sealed.nonce, ciphertext: sealed.ciphertext },
            sealedIndex,
            lifetime.signal,
          ),
        );
      }),
    save: (profileId, name, entries) =>
      write(entries, async (state, key, index, sign, signIndex) => {
        const profile = state.view.profiles.find((candidate) => candidate.id === profileId);
        if (profile === undefined) throw new WriteRefused('stale');
        const next: SecretProfile = {
          ...profile,
          version: profile.version + 1,
          name,
          entries,
          recipients: liveRecipients(state, profile.recipients),
        };
        await writeProfiles(state, key, index, sign, signIndex, [next], next.recipients);
      }),
    remove: (profileId) =>
      write([], async (state, key, index, sign, signIndex) => {
        const profile = state.view.profiles.find((candidate) => candidate.id === profileId);
        if (profile === undefined) throw new WriteRefused('stale');
        const next = withoutProfile(index, profileId);
        // Every box it reached loses its environment in the same step, and
        // keeps its connections.
        const contents = contentsOf(
          state,
          state.view.profiles.filter((candidate) => candidate.id !== profileId),
        );
        const deliveries = seal(state, sign, profile.recipients, contents, next.version);
        const sealedIndex = signIndex(await sealSecretsIndex(key, state.userId, next));
        await source().authorize(lifetime.signal, (token) =>
          deleteSecretProfile(token, profileId, sealedIndex, deliveries, lifetime.signal),
        );
      }),
    assign: (deviceId, profileId) =>
      write([], async (state, key, index, sign, signIndex) => {
        const before = profileOf(state.view.profiles, deviceId);
        if (before?.id === (profileId ?? undefined)) return;
        const after =
          profileId === null
            ? null
            : state.view.profiles.find((candidate) => candidate.id === profileId);
        if (after === undefined) throw new WriteRefused('stale');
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
        // The box's own delivery changes now if it can be sealed to; a box
        // with no key yet is sealed it once its key arrives.
        await writeProfiles(state, key, index, sign, signIndex, changed, [deviceId]);
      }),
    addBox: (deviceId) =>
      settle(async () => {
        const state = await readState(source(), lifetime.signal);
        if (state === null || state.vaultKey === null) return 'locked';
        // Against every box shown: an id the server shows twice is never addable.
        const entry = addableBoxes(state.account, state.index, state.boxes).find(
          (candidate) => candidate.deviceId === deviceId,
        );
        if (entry === undefined) return 'stale';
        await addLinkedBox(source(), entry, null, lifetime.signal);
        return 'saved';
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
