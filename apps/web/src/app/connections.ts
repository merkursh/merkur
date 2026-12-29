import { createLogger } from '@merkur/logger';
import type {
  BoxHostLink,
  ConnectionProvider,
  ConnectionRecord,
  ConnectorJobKind,
  ConnectorJobMessagesResponse,
  ConnectorJobReservedResponse,
  ConnectorJobStartedResponse,
} from '@merkur/shared/api-schema';
import {
  hasExactKeys,
  isRecord,
  type JsonRecord,
  readNonEmptyStringField,
  readStringField,
} from '@merkur/shared/parsing';
import { encodeBoxDelivery, parseJsonBytes } from '@merkur/shared/secret-entries';
import { type Accessor, createOptimistic, refresh } from 'solid-js';

import {
  cancelConnectorJob,
  createConnection,
  deleteConnection,
  leaseConnection,
  listBoxHosts,
  listSecretProfiles,
  pollConnectorJobMessages,
  reserveConnectorJob,
  type SecretDelivery,
  sendConnectorJobMessage,
  startConnectorJob,
  updateConnection,
} from '../api';
import type { ActiveBrowserAccount } from '../auth/account-workflow';
import { type CertifiedLinkKey, certifiedLinkKeys } from '../auth/box-link';
import { loadSecretVaultKey } from '../auth/delegation-vault';
import { decodeBase64Url, decodeBase64UrlExact, encodeBase64Url } from '../auth/encoding';
import { isApiError } from '../lib/api-error';
import { readForAccount, rememberAnswer, screenLifetime, startingFrom } from '../lib/skeleton-hold';
import {
  type DeliverySigner,
  everyBox,
  type IndexSigner,
  sealDeliveries,
  withDeliverySigner,
} from './box-deliveries';
import {
  boxConnectionsOf,
  boxCredentialOf,
  type ConnectionSecret,
  codexSecretOf,
  openConnection,
  sealConnection,
} from './connection-records';
import {
  type DeliveryState,
  openTrustedIndex,
  readConnections,
  readDeliveryState,
} from './secret-profiles';
import {
  indexedConnections,
  type SecretsIndex,
  sealSecretsIndex,
  withConnection,
  withoutConnection,
} from './secrets-index';

/**
 * The account's AI subscription connections: Claude Code and Codex, signed in
 * once and delivered to every box. Every exchange with a provider runs as a
 * connector job in a throwaway container on a box host, over a channel sealed
 * between this browser and that host's certified key; the server relays it
 * unread. What comes back is sealed under the account's vault key here, and
 * each box is sent the part it runs on, in the same write.
 *
 * This browser is the only renewer: a signed-in tab renews Codex once its
 * access token is four days old, under the server's lease, so no two holders
 * of the rotating refresh token ever race.
 */

const logger = createLogger('connections');

export const CONNECTION_PROVIDERS: readonly ConnectionProvider[] = ['claude', 'codex'];

export const PROVIDER_NAME: Readonly<Record<ConnectionProvider, string>> = {
  claude: 'Claude Code',
  codex: 'Codex',
};

/** The hosts a provider's sign-in pages live on: nothing else is shown or opened. */
const PROVIDER_HOSTS: Readonly<Record<ConnectionProvider, readonly string[]>> = {
  claude: ['claude.ai', 'claude.com', 'platform.claude.com'],
  codex: ['auth.openai.com', 'chatgpt.com'],
};

const DAY_MS = 86_400_000;
/** `claude setup-token` issues a token for a year. */
const CLAUDE_TOKEN_LIFETIME_MS = 365 * DAY_MS;
/** Claude asks to be signed in again this long before its token expires. */
const CLAUDE_REMIND_BEFORE_MS = 14 * DAY_MS;
/** Codex is renewed once its access token is this old; it lasts ten days. */
const CODEX_RENEW_AFTER_MS = 4 * DAY_MS;
/** How often a signed-in tab looks for a renewal that came due. */
export const RENEWAL_CHECK_MS = 30 * 60_000;
/** The longest the box host holds a poll for the job's next message. */
const POLL_WAIT_SECONDS = 25;
/**
 * Writes sealed over delivery revisions another browser moved meanwhile, or
 * under a challenge a box's daemon has since replaced, are
 * sealed again from a fresh read; one that keeps conflicting is reported.
 */
const WRITE_ATTEMPTS = 3;
/** A Codex device code: groups of letters and digits joined by dashes. */
const DEVICE_CODE_PATTERN = /^[A-Za-z0-9]{3,12}(?:-[A-Za-z0-9]{3,12}){0,3}$/;
/** What Claude's page shows to paste back: one word of visible ASCII. */
const CLAUDE_CODE_PATTERN = /^[!-~]{1,4096}$/;
const HOST_FAILURES = ['cli_exit', 'timeout', 'unauthorized', 'refused'] as const;

/** Refusals the server answers with, each said in its own words on screen. */
export const SERVER_PROBLEMS = [
  'connections_need_boxes',
  'connection_not_found',
  'connection_stale',
  'connection_exists',
  'connection_limit',
  'connection_renewing',
  'connection_job_not_found',
  'connection_job_running',
  'connection_jobs_limit',
  'connection_hosts_busy',
  'connection_job_started',
  'box_host_unavailable',
  'box_not_found',
  'secret_delivery_unauthorized',
] as const;

type ServerProblem = (typeof SERVER_PROBLEMS)[number];
type HostFailure = (typeof HOST_FAILURES)[number];

/** Why a connection change did not happen. */
export type ConnectionProblem =
  | ServerProblem
  | HostFailure
  /** This browser holds no key that opens the account's connections and profiles. */
  | 'locked'
  /** A box announced a key that did not verify: nothing was sent. */
  | 'unverified'
  /** The server served an older or partial copy of the account's secrets: nothing was written. */
  | 'untrusted'
  /** The box host's key is not certified by the authority this build pins. */
  | 'uncertified'
  /** The host sent a sign-in page off the provider's hosts. */
  | 'untrusted_link'
  /** The host sent something out of order or of the wrong shape. */
  | 'protocol'
  /** The renewal lease ran too short to send the refresh token: nothing was renewed. */
  | 'lease_expired'
  | 'failed';

export type ConnectionOutcome = 'done' | 'cancelled' | ConnectionProblem;

class JobProblem extends Error {
  constructor(readonly problem: ConnectionProblem) {
    super(`connector job: ${problem}`);
    this.name = 'JobProblem';
  }
}

function isServerProblem(code: string): code is ServerProblem {
  return SERVER_PROBLEMS.some((problem) => problem === code);
}

function isHostFailure(value: string | null): value is HostFailure {
  return HOST_FAILURES.some((reason) => reason === value);
}

/**
 * `value` when it is an https page on one of `provider`'s sign-in hosts, as
 * the host's message gave it; null for anything else, which is never shown.
 */
export function trustedProviderUrl(provider: ConnectionProvider, value: string): string | null {
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  return url.protocol === 'https:' &&
    url.username === '' &&
    url.password === '' &&
    url.port === '' &&
    PROVIDER_HOSTS[provider].includes(url.hostname)
    ? url.href
    : null;
}

/** What the sign-in asks of the user, from the host. */
export type ConnectPrompt =
  /** Claude: sign in at `url`, then paste the code its page shows. */
  | { readonly kind: 'link'; readonly url: string }
  /** Codex: enter `code` at `url`. */
  | { readonly kind: 'device'; readonly url: string; readonly code: string };

/** What a running sign-in takes from the user. */
export interface ConnectorJobControl {
  /** Sends Claude's code to the host; refused unless it is one word of visible ASCII. */
  sendCode(code: string): Promise<void>;
}

/** The credential a job ends with, as the host sent it. */
export type ConnectorCredential = ConnectionSecret;

/** What the browser sends the host: Claude's pasted code, or a renewal's refresh token. */
type BrowserMessage =
  | { readonly t: 'code'; readonly code: string }
  | { readonly t: 'refresh'; readonly refreshToken: string };

type HostMessage =
  | { readonly t: 'prompt'; readonly prompt: ConnectPrompt }
  | { readonly t: 'credential'; readonly secret: ConnectionSecret }
  | { readonly t: 'failed'; readonly reason: HostFailure };

/** The keys each credential carries besides `t`. */
const CREDENTIAL_KEYS: Readonly<Record<ConnectionProvider, readonly string[]>> = {
  claude: ['t', 'token'],
  codex: ['t', 'accessToken', 'idToken', 'accountId', 'refreshToken', 'refreshedAt', 'expiresAt'],
};

/** The connection a credential makes, as it is sealed: Claude's expiry is set here. */
function secretOf(
  provider: ConnectionProvider,
  fields: JsonRecord,
  now: number,
): ConnectionSecret | null {
  if (!hasExactKeys(fields, CREDENTIAL_KEYS[provider])) return null;
  if (provider === 'codex') return codexSecretOf(fields);
  const token = readNonEmptyStringField(fields, 'token');
  return token === null ? null : { provider, token, expiresAt: now + CLAUDE_TOKEN_LIFETIME_MS };
}

/** Whether a box can be sent this credential: the same check the box makes on receipt. */
function deliverable(secret: ConnectionSecret): boolean {
  try {
    encodeBoxDelivery({ entries: [], connections: boxCredentialOf(secret) }).fill(0);
    return true;
  } catch {
    return false;
  }
}

/** A page the host named, once it is on the provider's own hosts. */
function trustedPage(provider: ConnectionProvider, fields: JsonRecord): string {
  const url = trustedProviderUrl(provider, readNonEmptyStringField(fields, 'url') ?? '');
  if (url === null) throw new JobProblem('untrusted_link');
  return url;
}

/**
 * One host message, opened, checked against what this job's provider and kind
 * may send; anything else ends the job.
 */
function hostMessageOf(
  provider: ConnectionProvider,
  kind: ConnectorJobKind,
  plaintext: Uint8Array,
  now: number,
): HostMessage {
  const parsed = parseJsonBytes(plaintext);
  if (parsed === null || !isRecord(parsed.value)) throw new JobProblem('protocol');
  const fields = parsed.value;
  const type = readStringField(fields, 't');
  const reason = readStringField(fields, 'reason');
  if (type === 'failed' && hasExactKeys(fields, ['t', 'reason']) && isHostFailure(reason)) {
    return { t: 'failed', reason };
  }
  if (type === 'credential') {
    const secret = secretOf(provider, fields, now);
    if (secret === null || !deliverable(secret)) throw new JobProblem('protocol');
    return { t: 'credential', secret };
  }
  const signIn = kind === 'sign-in';
  if (signIn && provider === 'claude' && type === 'link' && hasExactKeys(fields, ['t', 'url'])) {
    return { t: 'prompt', prompt: { kind: 'link', url: trustedPage(provider, fields) } };
  }
  const code = readStringField(fields, 'code');
  if (
    signIn &&
    provider === 'codex' &&
    type === 'device' &&
    hasExactKeys(fields, ['t', 'url', 'code']) &&
    code !== null &&
    DEVICE_CODE_PATTERN.test(code)
  ) {
    return { t: 'prompt', prompt: { kind: 'device', url: trustedPage(provider, fields), code } };
  }
  throw new JobProblem('protocol');
}

/** The server routes a job runs through, each with the account's live access token. */
export interface ConnectorJobApi {
  reserve(
    provider: ConnectionProvider,
    kind: ConnectorJobKind,
    signal: AbortSignal,
  ): Promise<ConnectorJobReservedResponse>;
  hosts(signal: AbortSignal): Promise<readonly BoxHostLink[]>;
  start(
    jobId: string,
    ciphertext: string,
    signal: AbortSignal,
  ): Promise<ConnectorJobStartedResponse>;
  send(jobId: string, sealed: string, signal: AbortSignal): Promise<void>;
  poll(jobId: string, after: number, signal: AbortSignal): Promise<ConnectorJobMessagesResponse>;
  cancel(jobId: string): Promise<void>;
}

export interface ConnectorJobOptions {
  readonly api: ConnectorJobApi;
  readonly certified: CertifiedLinkKey;
  readonly origin: string;
  readonly provider: ConnectionProvider;
  readonly kind: ConnectorJobKind;
  /** Aborting it cancels the job on its host. */
  readonly signal: AbortSignal;
  /** The browser's first message, sent once the channel is bound: a renewal's refresh token. */
  readonly opening?: Extract<BrowserMessage, { readonly t: 'refresh' }>;
  /**
   * The latest time (on `now`) the opening may still be sent. A refresh token
   * sent after its lease has run out could reach the provider beside another
   * browser's, and two uses of one refresh token end the sign-in.
   */
  readonly openingBy?: number;
  readonly now?: () => number;
  onPrompt?(prompt: ConnectPrompt, job: ConnectorJobControl): void;
}

/**
 * Runs one connector job to its credential: reserves it, seals a channel to
 * the certified key of the host the server chose, starts it there, and reads
 * the host's messages in order until the host says the job is done. A job
 * that ends any other way, the signal's abort included, is cancelled on its
 * host. The channel's keys never leave Wasm and are freed however it ends.
 */
export async function runConnectorJob(options: ConnectorJobOptions): Promise<ConnectorCredential> {
  const { api, provider, kind, signal } = options;
  const now = options.now ?? Date.now;
  const { jobId, hostId } = await api.reserve(provider, kind, signal);
  let ended = false;
  let free = () => {};
  try {
    const host = (await api.hosts(signal)).find((candidate) => candidate.id === hostId);
    const linkKey = host === undefined ? null : options.certified(host, options.origin);
    if (linkKey === null) throw new JobProblem('uncertified');
    const { ConnectorChannelRequest } = await import(
      '../../../../packages/e2e-wasm/pkg/e2e_wasm.js'
    );
    const request = new ConnectorChannelRequest(
      linkKey,
      jobId,
      hostId,
      options.origin,
      provider,
      kind,
      crypto.getRandomValues(new Uint8Array(32)),
    );
    free = () => request.free();
    const { hostNonce } = await api.start(jobId, encodeBase64Url(request.ciphertext), signal);
    request.bind(decodeBase64UrlExact(hostNonce, 32, 'connector host nonce'));
    const bound = request;

    const send = async (message: BrowserMessage): Promise<void> => {
      const plaintext = new TextEncoder().encode(JSON.stringify(message));
      let sealed: Uint8Array;
      try {
        sealed = bound.seal(plaintext);
      } finally {
        plaintext.fill(0);
      }
      await api.send(jobId, encodeBase64Url(sealed), signal);
    };
    if (options.opening !== undefined) {
      if (options.openingBy !== undefined && now() > options.openingBy) {
        throw new JobProblem('lease_expired');
      }
      await send(options.opening);
    }
    const control: ConnectorJobControl = {
      async sendCode(code) {
        const trimmed = code.trim();
        if (!CLAUDE_CODE_PATTERN.test(trimmed)) throw new JobProblem('protocol');
        await send({ t: 'code', code: trimmed });
      },
    };

    let after = 0;
    let secret: ConnectionSecret | null = null;
    let failure: HostFailure | null = null;
    while (!ended) {
      let answer: ConnectorJobMessagesResponse;
      try {
        answer = await api.poll(jobId, after, signal);
      } catch (error) {
        // The credential is in hand: a poll that only waits for the host to
        // tear the container down does not lose it.
        if (secret !== null && !signal.aborted) {
          logger.warn('connector_job_final_poll_failed', { error: String(error) });
          return secret;
        }
        throw error;
      }
      for (const message of answer.messages) {
        if (message.index !== after + 1) throw new JobProblem('protocol');
        after = message.index;
        // After the job's last word, the host has nothing more to say.
        if (secret !== null || failure !== null) throw new JobProblem('protocol');
        const opened = bound.open(decodeBase64Url(message.sealed));
        let hostMessage: HostMessage;
        try {
          hostMessage = hostMessageOf(provider, kind, opened, now());
        } finally {
          opened.fill(0);
        }
        if (hostMessage.t === 'prompt') options.onPrompt?.(hostMessage.prompt, control);
        else if (hostMessage.t === 'failed') failure = hostMessage.reason;
        else secret = hostMessage.secret;
      }
      ended = answer.done;
    }
    if (failure !== null) throw new JobProblem(failure);
    if (secret === null) throw new JobProblem('protocol');
    return secret;
  } finally {
    if (!ended) await cancelJob(api, jobId);
    free();
  }
}

/** Ends a job on its host; one the host no longer answers for ends with its time limit. */
async function cancelJob(api: ConnectorJobApi, jobId: string): Promise<void> {
  try {
    await api.cancel(jobId);
  } catch (error) {
    logger.warn('connector_job_cancel_failed', { error: String(error) });
  }
}

/** Whether `connection` is a Codex connection whose renewal came due and that no browser is renewing. */
export function renewalDue(
  connection: Pick<ConnectionRecord, 'provider' | 'active' | 'renewAt' | 'renewingUntil'>,
  now: number,
): boolean {
  return renewable(connection, now) && connection.renewAt <= now;
}

/** Whether `connection` is the active Codex connection and no browser is renewing it. */
export function renewable(
  connection: Pick<ConnectionRecord, 'provider' | 'active' | 'renewingUntil'>,
  now: number,
): boolean {
  return (
    connection.provider === 'codex' &&
    connection.active &&
    (connection.renewingUntil === null || connection.renewingUntil <= now)
  );
}

/** When a new connection is due again: Codex for renewal, Claude for a fresh sign-in. */
function renewAtOf(secret: ConnectionSecret): number {
  return secret.provider === 'codex'
    ? secret.refreshedAt + CODEX_RENEW_AFTER_MS
    : secret.expiresAt - CLAUDE_REMIND_BEFORE_MS;
}

function newConnectionId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

/** What the connections are read and changed through. */
export interface ConnectionsSource {
  account(): ActiveBrowserAccount | null;
  /** Run one request with the account's live access token, refreshing it once on a 401. */
  authorize<T>(signal: AbortSignal, request: (accessToken: string) => Promise<T>): Promise<T>;
  /** Hears that the account's connections or boxes changed, here or elsewhere. */
  onChanged(listener: () => void): () => void;
}

/** The job routes, through the account's live access token. */
function jobApi(source: Pick<ConnectionsSource, 'authorize'>): ConnectorJobApi {
  return {
    reserve: (provider, kind, signal) =>
      source.authorize(signal, (token) => reserveConnectorJob(token, provider, kind, signal)),
    hosts: (signal) => source.authorize(signal, (token) => listBoxHosts(token, null)),
    start: (jobId, ciphertext, signal) =>
      source.authorize(signal, (token) => startConnectorJob(token, jobId, ciphertext, signal)),
    send: (jobId, sealed, signal) =>
      source.authorize(signal, (token) => sendConnectorJobMessage(token, jobId, sealed, signal)),
    poll: (jobId, after, signal) =>
      source.authorize(signal, (token) =>
        pollConnectorJobMessages(token, jobId, after, POLL_WAIT_SECONDS, signal),
      ),
    cancel: (jobId) => {
      // A cancel outlives the abort that asked for it.
      const signal = new AbortController().signal;
      return source.authorize(signal, (token) => cancelConnectorJob(token, jobId, signal));
    },
  };
}

/**
 * The deliveries that give every box the account's connections with
 * `provider`'s set to `secret` (none, for a disconnect), and each box's own
 * profile. Refused rather than sealed when part of what a box holds does not
 * open here, since the box would lose it.
 */
function deliveriesForAll(
  state: DeliveryState,
  sign: DeliverySigner,
  provider: ConnectionProvider,
  secret: ConnectionSecret | null,
  epoch: number,
): SecretDelivery[] {
  const connections = boxConnectionsOf(state.connections, provider, secret);
  if (connections === null || state.view.unreadable > 0) throw new JobProblem('locked');
  const deliveries = sealDeliveries(
    state,
    sign,
    everyBox(state),
    { profiles: state.view.profiles, connections },
    epoch,
  );
  if (deliveries === null) throw new JobProblem('unverified');
  return deliveries;
}

/**
 * Reads the state afresh and runs `write` with this browser's signer and the
 * account's secrets index, from a state it may write from (the index whole and
 * no older than one seen here), again from a fresh read while the server finds
 * the index, a box's delivery revision or its challenge moved on.
 */
async function writeFresh(
  source: Pick<ConnectionsSource, 'account' | 'authorize'>,
  signal: AbortSignal,
  write: (
    state: DeliveryState,
    key: CryptoKey,
    index: SecretsIndex,
    sign: DeliverySigner,
    signIndex: IndexSigner,
  ) => Promise<void>,
): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    const state = await readDeliveryState(source, signal);
    if (state === null || state.vaultKey === null) throw new JobProblem('locked');
    if (!state.intact || state.index === null) throw new JobProblem('untrusted');
    const { vaultKey: key, index } = state;
    try {
      await withDeliverySigner(state.account, (sign, signIndex) =>
        write(state, key, index, sign, signIndex),
      );
      return;
    } catch (error) {
      if (attempt < WRITE_ATTEMPTS && isApiError(error) && error.code === 'connection_stale') {
        continue;
      }
      throw error;
    }
  }
}

/**
 * Whether a box the secrets index names announced a key that did not verify here. A
 * box it does not name is sealed nothing, so it holds up no connection.
 */
function hasUnverifiedBox(state: DeliveryState): boolean {
  return state.boxes.some(
    (box) =>
      state.listed.has(box.deviceId) && box.deliveryKey !== null && !state.keys.has(box.deviceId),
  );
}

/**
 * Removes `provider`'s inactive connections but `keep`: an earlier sign-in,
 * replaced. Inactive as the secrets index says, one write each.
 */
async function retireInactive(
  source: Pick<ConnectionsSource, 'account' | 'authorize'>,
  provider: ConnectionProvider,
  keep: string | null,
  signal: AbortSignal,
): Promise<void> {
  for (;;) {
    let retired = false;
    await writeFresh(source, signal, async (state, key, index, _sign, signIndex) => {
      const stale = state.connections.find(
        ({ record }) => record.provider === provider && !record.active && record.id !== keep,
      );
      if (stale === undefined) return;
      const sealedIndex = signIndex(
        await sealSecretsIndex(key, state.userId, withoutConnection(index, stale.record.id)),
      );
      await source.authorize(signal, (token) =>
        deleteConnection(token, stale.record.id, sealedIndex, [], signal),
      );
      retired = true;
    });
    if (!retired) return;
  }
}

/** How one step ended: its value, or why it did not happen. */
type Settled<T> =
  | { readonly done: true; readonly value: T }
  | { readonly done: false; readonly outcome: Exclude<ConnectionOutcome, 'done'> };

/** Runs one step and names whatever stopped it: an abort, a refusal, or a failure. */
async function settle<T>(
  signal: AbortSignal,
  operation: string,
  run: () => Promise<T>,
): Promise<Settled<T>> {
  try {
    return { done: true, value: await run() };
  } catch (error) {
    if (signal.aborted) return { done: false, outcome: 'cancelled' };
    if (error instanceof JobProblem) return { done: false, outcome: error.problem };
    if (isApiError(error) && isServerProblem(error.code)) {
      return { done: false, outcome: error.code };
    }
    logger.warn('connection_change_failed', { operation, error: String(error) });
    return { done: false, outcome: 'failed' };
  }
}

function outcomeOf<T extends string>(settled: Settled<T>): T | ConnectionOutcome {
  return settled.done ? settled.value : settled.outcome;
}

/**
 * Signs in to `provider` and makes the result the connection every box is
 * sent, replacing the one before it. `onPrompt` hears what to show the user.
 */
export async function connectProvider(
  source: Pick<ConnectionsSource, 'account' | 'authorize'>,
  provider: ConnectionProvider,
  onPrompt: (prompt: ConnectPrompt, job: ConnectorJobControl) => void,
  signal: AbortSignal,
): Promise<ConnectionOutcome> {
  const settled = await settle(signal, 'connect', async (): Promise<ConnectionOutcome> => {
    // Everything a refusal after the sign-in would depend on, checked first,
    // so nobody signs in for a credential that could not be kept.
    const before = await readDeliveryState(source, signal);
    if (before === null || before.vaultKey === null) return 'locked';
    if (!before.connectionsAvailable) return 'connections_need_boxes';
    if (boxConnectionsOf(before.connections, provider) === null || before.view.unreadable > 0) {
      return 'locked';
    }
    if (hasUnverifiedBox(before)) return 'unverified';
    const secret = await runConnectorJob({
      api: jobApi(source),
      certified: await certifiedLinkKeys(),
      origin: globalThis.location.origin,
      provider,
      kind: 'sign-in',
      signal,
      onPrompt,
    });
    const id = newConnectionId();
    await writeFresh(source, signal, async (state, key, index, sign, signIndex) => {
      // The new one is its provider's active connection; every other of that
      // provider stops being, on the index as on the server.
      const sameProvider = new Set(
        state.connections
          .filter(({ record }) => record.provider === provider)
          .map(({ record }) => record.id),
      );
      const next = withConnection(index, { id, version: 1, active: true }, sameProvider);
      const deliveries = deliveriesForAll(state, sign, provider, secret, next.version);
      const [sealed, sealedIndex] = await Promise.all([
        sealConnection(key, state.userId, id, 1, secret),
        sealSecretsIndex(key, state.userId, next).then(signIndex),
      ]);
      await source.authorize(signal, (token) =>
        createConnection(
          token,
          {
            id,
            provider,
            label: PROVIDER_NAME[provider],
            ...sealed,
            renewAt: renewAtOf(secret),
            expiresAt: secret.expiresAt,
          },
          sealedIndex,
          deliveries,
          signal,
        ),
      );
    });
    try {
      await retireInactive(source, provider, id, signal);
    } catch (error) {
      // The new connection is in place; an earlier one left inactive goes on the next sign-in.
      logger.warn('connection_retire_failed', { error: String(error) });
    }
    return 'done';
  });
  return outcomeOf(settled);
}

/** Drops `provider`'s connection and takes it from every box in the same write. */
export async function disconnectProvider(
  source: Pick<ConnectionsSource, 'account' | 'authorize'>,
  provider: ConnectionProvider,
  signal: AbortSignal,
): Promise<ConnectionOutcome> {
  const settled = await settle(signal, 'disconnect', async () => {
    await writeFresh(source, signal, async (state, key, index, sign, signIndex) => {
      const active = state.connections.find(
        ({ record }) => record.provider === provider && record.active,
      );
      if (active === undefined) return;
      const next = withoutConnection(index, active.record.id);
      const deliveries = deliveriesForAll(state, sign, provider, null, next.version);
      const sealedIndex = signIndex(await sealSecretsIndex(key, state.userId, next));
      await source.authorize(signal, (token) =>
        deleteConnection(token, active.record.id, sealedIndex, deliveries, signal),
      );
    });
    await retireInactive(source, provider, null, signal);
    return 'done' as const;
  });
  return outcomeOf(settled);
}

export type RenewalOutcome = 'not_due' | ConnectionOutcome;

/**
 * How long after its lease is granted a renewal may still send the refresh
 * token: half the server's two-minute lease, so the grant the token buys and
 * the write that stores its successor land well inside it.
 */
const RENEWAL_OPENING_WINDOW_MS = 60_000;

/** Outcomes a renewal of the same version is not tried again after: the job ran and failed. */
const FINAL_RENEWAL_FAILURES: ReadonlySet<RenewalOutcome> = new Set([
  ...HOST_FAILURES,
  'protocol',
  'untrusted_link',
]);

/**
 * Renews the account's Codex connection if its renewal came due, or at once
 * when `force` is set (the owner pressed Renew): takes the lease on its
 * current version, runs a renewal job with its refresh token, and writes the
 * next version with the deliveries that carry it to every box. A version in
 * `refused` is left alone; one whose job the host refused is added to it.
 */
export async function renewDueConnection(
  source: Pick<ConnectionsSource, 'account' | 'authorize'>,
  signal: AbortSignal,
  refused: Set<string> = new Set(),
  now: number = Date.now(),
  force = false,
): Promise<RenewalOutcome> {
  const settled = await settle(signal, 'renew', async (): Promise<RenewalOutcome> => {
    const state = await readDeliveryState(source, signal);
    if (state === null || state.vaultKey === null) return 'locked';
    const due = state.connections.find(
      ({ record }) =>
        (force ? renewable(record, now) : renewalDue(record, now)) &&
        !refused.has(`${record.id}:${record.version}`),
    );
    if (due === undefined) return 'not_due';
    if (due.secret?.provider !== 'codex') return 'locked';
    const { record } = due;
    await source.authorize(signal, (token) =>
      leaseConnection(token, record.id, record.version, signal),
    );
    // Timed on this clock from the lease's grant, not the server's end of it:
    // the refresh token goes out only while most of the lease is left.
    const openingBy = Date.now() + RENEWAL_OPENING_WINDOW_MS;
    const refreshToken = due.secret.refreshToken;
    const job = await settle(signal, 'renew', async () =>
      runConnectorJob({
        api: jobApi(source),
        certified: await certifiedLinkKeys(),
        origin: globalThis.location.origin,
        provider: 'codex',
        kind: 'renew',
        signal,
        opening: { t: 'refresh', refreshToken },
        openingBy,
      }),
    );
    if (!job.done) {
      if (FINAL_RENEWAL_FAILURES.has(job.outcome)) refused.add(`${record.id}:${record.version}`);
      return job.outcome;
    }
    const secret = job.value;
    await writeFresh(source, signal, async (current, key, index, sign, signIndex) => {
      const held = current.connections.find((candidate) => candidate.record.id === record.id);
      if (held === undefined) throw new JobProblem('connection_not_found');
      const version = held.record.version + 1;
      const next = withConnection(
        index,
        { id: record.id, version, active: held.record.active },
        new Set(),
      );
      const deliveries = held.record.active
        ? deliveriesForAll(current, sign, 'codex', secret, next.version)
        : [];
      const [sealed, sealedIndex] = await Promise.all([
        sealConnection(key, current.userId, record.id, version, secret),
        sealSecretsIndex(key, current.userId, next).then(signIndex),
      ]);
      await source.authorize(signal, (token) =>
        updateConnection(
          token,
          record.id,
          { version, ...sealed, renewAt: renewAtOf(secret), expiresAt: secret.expiresAt },
          sealedIndex,
          deliveries,
          signal,
        ),
      );
    });
    return 'done';
  });
  return outcomeOf(settled);
}

/**
 * The renewer of a signed-in tab: looks on start and every 30 minutes, one
 * pass at a time. The server's lease makes it the only renewer of a version;
 * a renewal the host refused is not retried here, so a dead refresh token
 * does not spend the account's daily jobs.
 */
export function createConnectionRenewals(source: Pick<ConnectionsSource, 'account' | 'authorize'>) {
  let timer: ReturnType<typeof setInterval> | null = null;
  let lifetime: AbortController | null = null;
  let running = false;
  const refused = new Set<string>();

  const check = async (signal: AbortSignal): Promise<void> => {
    if (running) return;
    running = true;
    try {
      const outcome = await renewDueConnection(source, signal, refused);
      if (outcome !== 'done' && outcome !== 'not_due' && outcome !== 'cancelled') {
        logger.warn('connection_renewal_failed', { outcome });
      }
    } finally {
      running = false;
    }
  };

  return {
    start(): void {
      if (timer !== null) return;
      const controller = new AbortController();
      lifetime = controller;
      void check(controller.signal);
      timer = setInterval(() => void check(controller.signal), RENEWAL_CHECK_MS);
    },
    stop(): void {
      if (timer !== null) clearInterval(timer);
      timer = null;
      lifetime?.abort();
      lifetime = null;
    },
  };
}

/** One provider's active connection, as the screen shows it. */
export interface ConnectionSummary {
  readonly id: string;
  readonly provider: ConnectionProvider;
  readonly connectedAt: number;
  readonly renewAt: number;
  readonly expiresAt: number;
  /** Whether this browser's key opens it. */
  readonly readable: boolean;
}

export interface ConnectionsView {
  /** False for an account without box pools: connections come with them. */
  readonly available: boolean;
  /** This browser holds no key for the account's sealed state. */
  readonly locked: boolean;
  /** The account's boxes, which every connection reaches. */
  readonly boxes: number;
  readonly connections: Readonly<Record<ConnectionProvider, ConnectionSummary | null>>;
}

const SIGNED_OUT: ConnectionsView = {
  available: false,
  locked: false,
  boxes: 0,
  connections: { claude: null, codex: null },
};

/** When each connection ends and is renewed, never its tokens: a summary holds no secret. */
const lastView = rememberAnswer<ConnectionsView>();
const lastProviders = rememberAnswer<readonly ConnectionProvider[]>();

async function readView(
  source: Pick<ConnectionsSource, 'authorize'>,
  account: ActiveBrowserAccount,
  signal: AbortSignal,
): Promise<ConnectionsView> {
  const [connections, list] = await Promise.all([
    readConnections(source, signal),
    source.authorize(signal, (token) => listSecretProfiles(token, signal)),
  ]);
  const userId = account.session.userId;
  const vaultKey = await loadSecretVaultKey(userId);
  const summaries: Record<ConnectionProvider, ConnectionSummary | null> = {
    claude: null,
    codex: null,
  };
  // Only the connections the secrets index names, active as it says, from an
  // index no older than one this browser opened before.
  const index = await openTrustedIndex(account, vaultKey, list.index);
  const named = index === null ? [] : indexedConnections(index, connections.connections).records;
  for (const record of named) {
    if (!record.active) continue;
    const secret = vaultKey === null ? null : await openConnection(vaultKey, userId, record);
    summaries[record.provider] = {
      id: record.id,
      provider: record.provider,
      connectedAt: record.createdAt,
      renewAt: record.renewAt,
      expiresAt: record.expiresAt,
      readable: secret !== null,
    };
  }
  return {
    available: connections.available,
    locked: vaultKey === null,
    boxes: list.boxes.length,
    connections: summaries,
  };
}

export interface Connections {
  /** The account's connections, as an async read: under `<Loading>` until it first lands. */
  readonly view: Accessor<ConnectionsView>;
  refresh(): void;
  connect(
    provider: ConnectionProvider,
    onPrompt: (prompt: ConnectPrompt, job: ConnectorJobControl) => void,
    signal: AbortSignal,
  ): Promise<ConnectionOutcome>;
  disconnect(provider: ConnectionProvider): Promise<ConnectionOutcome>;
  /**
   * Renews Codex now, with the refresh token it holds: what Renew does for a
   * Codex connection that is due or has expired. `not_due` means there was
   * nothing to renew: none connected, or another browser is renewing it.
   */
  renewCodex(): Promise<RenewalOutcome>;
}

/**
 * The account's connections, for the screen that shows them: created by it,
 * read while it is mounted, released with it.
 */
export function createConnections(source: () => ConnectionsSource): Connections {
  const [view] = createOptimistic<ConnectionsView>(
    (previous) => {
      const { account, authorize } = source();
      return readForAccount(
        previous,
        account(),
        SIGNED_OUT,
        (current, signal) => readView({ authorize }, current, signal),
        lastView,
      );
    },
    startingFrom(lastView, () => source().account()),
  );

  const lifetime = {
    signal: screenLifetime(
      (listener) => source().onChanged(listener),
      () => refresh(view),
    ),
  };

  /** One change of a connection, which makes the last view untrue, and the view read again after it. */
  const change = <T>(run: () => Promise<T>): Promise<T> => {
    lastView.forget();
    lastProviders.forget();
    return run().finally(() => refresh(view));
  };

  return {
    view,
    refresh: () => refresh(view),
    connect: (provider, onPrompt, signal) =>
      change(() =>
        connectProvider(source(), provider, onPrompt, AbortSignal.any([signal, lifetime.signal])),
      ),
    disconnect: (provider) => change(() => disconnectProvider(source(), provider, lifetime.signal)),
    renewCodex: () =>
      change(() => renewDueConnection(source(), lifetime.signal, new Set(), Date.now(), true)),
  };
}

/**
 * Which providers the account has connected, for a screen that only names
 * them (the new-box dialog); none for an account without box pools.
 */
export function createConnectedProviders(
  source: () => Pick<ConnectionsSource, 'account' | 'authorize'>,
): Accessor<readonly ConnectionProvider[]> {
  const [providers] = createOptimistic<readonly ConnectionProvider[]>(
    (previous) => {
      const { account, authorize } = source();
      return readForAccount(
        previous,
        account(),
        [],
        async (_current, signal) => {
          const list = await readConnections({ authorize }, signal);
          return CONNECTION_PROVIDERS.filter((provider) =>
            list.connections.some((record) => record.provider === provider && record.active),
          );
        },
        lastProviders,
      );
    },
    startingFrom(lastProviders, () => source().account()),
  );
  return providers;
}
