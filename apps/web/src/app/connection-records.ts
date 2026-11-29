import type { ConnectionProvider, ConnectionRecord } from '@merkur/shared/api-schema';
import {
  hasExactKeys,
  type JsonRecord,
  readFiniteNumberField,
  readNonEmptyStringField,
  readStringField,
} from '@merkur/shared/parsing';
import { type BoxConnections, parseJsonBytes } from '@merkur/shared/secret-entries';

import { decodeBase64Url, decodeBase64UrlExact, encodeBase64Url } from '../auth/encoding';

/**
 * An AI subscription connection's renewable material, sealed in the browser
 * under the account's vault key: the server keeps the ciphertext and the
 * times it may know, and only a browser of the account opens it. Boxes are
 * delivered the part they run on (`boxCredentialOf`), never the refresh token.
 */

const AES_NONCE_BYTES = 12;

/** Claude Code's year-long `claude setup-token` token. */
export interface ClaudeConnectionSecret {
  readonly provider: 'claude';
  readonly token: string;
  readonly expiresAt: number;
}

/** Codex's ChatGPT sign-in; `refreshToken` stays here, with the browser that renews it. */
export interface CodexConnectionSecret {
  readonly provider: 'codex';
  readonly accessToken: string;
  readonly idToken: string;
  readonly accountId: string;
  readonly refreshToken: string;
  /** When the access token was issued, in milliseconds. */
  readonly refreshedAt: number;
  /** The access token's `exp`, in milliseconds. */
  readonly expiresAt: number;
}

export type ConnectionSecret = ClaudeConnectionSecret | CodexConnectionSecret;

/** A connection as listed, with its secret when it opened here. */
export interface OpenedConnection {
  readonly record: ConnectionRecord;
  /** Null when this browser's vault key does not open it. */
  readonly secret: ConnectionSecret | null;
}

/** What the server stores for one version of a connection. */
export interface SealedConnectionRecord {
  readonly nonce: string;
  readonly ciphertext: string;
}

function connectionAad(userId: string, connectionId: string, version: number) {
  return new TextEncoder().encode(`merkur-connection\0${userId}\0${connectionId}\0${version}`);
}

/** A time in milliseconds since the epoch, or null when the field is anything else. */
export function readTimeField(fields: JsonRecord, key: string): number | null {
  const value = readFiniteNumberField(fields, key);
  return value !== null && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Codex's sign-in from the fields that carry it: a record, or the host's credential. */
export function codexSecretOf(fields: JsonRecord): CodexConnectionSecret | null {
  const accessToken = readNonEmptyStringField(fields, 'accessToken');
  const idToken = readNonEmptyStringField(fields, 'idToken');
  const accountId = readNonEmptyStringField(fields, 'accountId');
  const refreshToken = readNonEmptyStringField(fields, 'refreshToken');
  const refreshedAt = readTimeField(fields, 'refreshedAt');
  const expiresAt = readTimeField(fields, 'expiresAt');
  return accessToken === null ||
    idToken === null ||
    accountId === null ||
    refreshToken === null ||
    refreshedAt === null ||
    expiresAt === null
    ? null
    : { provider: 'codex', accessToken, idToken, accountId, refreshToken, refreshedAt, expiresAt };
}

const RECORD_KEYS: Readonly<Record<ConnectionProvider, readonly string[]>> = {
  claude: ['provider', 'token', 'expiresAt'],
  codex: [
    'provider',
    'accessToken',
    'idToken',
    'accountId',
    'refreshToken',
    'refreshedAt',
    'expiresAt',
  ],
};

/** An opened record's plaintext as a secret of `provider`, or null when it is anything else. */
export function connectionSecretOf(
  provider: ConnectionProvider,
  plaintext: Uint8Array,
): ConnectionSecret | null {
  const parsed = parseJsonBytes(plaintext);
  if (parsed === null || !hasExactKeys(parsed.value, RECORD_KEYS[provider])) return null;
  const fields = parsed.value;
  if (readStringField(fields, 'provider') !== provider) return null;
  if (provider === 'codex') return codexSecretOf(fields);
  const token = readNonEmptyStringField(fields, 'token');
  const expiresAt = readTimeField(fields, 'expiresAt');
  return token === null || expiresAt === null ? null : { provider, token, expiresAt };
}

/** Seals `secret` as version `version` of connection `connectionId`. */
export async function sealConnection(
  key: CryptoKey,
  userId: string,
  connectionId: string,
  version: number,
  secret: ConnectionSecret,
): Promise<SealedConnectionRecord> {
  const nonce = crypto.getRandomValues(new Uint8Array(AES_NONCE_BYTES));
  const plaintext = new TextEncoder().encode(JSON.stringify(secret));
  try {
    const ciphertext = new Uint8Array(
      await crypto.subtle.encrypt(
        {
          name: 'AES-GCM',
          iv: nonce,
          additionalData: connectionAad(userId, connectionId, version),
        },
        key,
        plaintext,
      ),
    );
    return { nonce: encodeBase64Url(nonce), ciphertext: encodeBase64Url(ciphertext) };
  } finally {
    plaintext.fill(0);
  }
}

/**
 * A sealed record's plaintext, or null when it does not open under `key` with
 * `additionalData`: another key, or a record moved to another id or version.
 * The caller wipes the plaintext.
 */
export async function openSealedRecord(
  key: CryptoKey,
  record: { readonly nonce: string; readonly ciphertext: string },
  additionalData: BufferSource,
  nonceLabel: string,
): Promise<Uint8Array | null> {
  try {
    return new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: decodeBase64UrlExact(record.nonce, AES_NONCE_BYTES, nonceLabel),
          additionalData,
        },
        key,
        decodeBase64Url(record.ciphertext),
      ),
    );
  } catch (error) {
    if (error instanceof DOMException && error.name === 'OperationError') return null;
    throw error;
  }
}

/**
 * Opens `record`, or null when it does not open under `key` as the connection
 * and version it is listed as, or holds anything but its provider's secret.
 */
export async function openConnection(
  key: CryptoKey,
  userId: string,
  record: ConnectionRecord,
): Promise<ConnectionSecret | null> {
  const plaintext = await openSealedRecord(
    key,
    record,
    connectionAad(userId, record.id, record.version),
    'connection nonce',
  );
  if (plaintext === null) return null;
  try {
    return connectionSecretOf(record.provider, plaintext);
  } finally {
    plaintext.fill(0);
  }
}

/** The part of a connection a box runs on. */
export function boxCredentialOf(secret: ConnectionSecret): BoxConnections {
  return secret.provider === 'claude'
    ? { claude: { token: secret.token } }
    : {
        codex: {
          accessToken: secret.accessToken,
          idToken: secret.idToken,
          accountId: secret.accountId,
          refreshedAt: secret.refreshedAt,
        },
      };
}

/**
 * The box credentials of the account's active connections, with `provider`'s
 * replaced by `replacement` (none, for a connection being dropped); null when
 * another active connection does not open here, since sealing without it
 * would take it from every box.
 */
export function boxConnectionsOf(
  connections: readonly OpenedConnection[],
  provider: ConnectionProvider | null = null,
  replacement: ConnectionSecret | null = null,
): BoxConnections | null {
  let credentials: BoxConnections = {};
  for (const { record, secret } of connections) {
    if (!record.active || record.provider === provider) continue;
    if (secret === null) return null;
    credentials = { ...credentials, ...boxCredentialOf(secret) };
  }
  return replacement === null ? credentials : { ...credentials, ...boxCredentialOf(replacement) };
}
