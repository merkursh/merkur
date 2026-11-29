/**
 * What a box is delivered: its secret profile's entries and the account's AI
 * subscription connections, which the browser seals and the box's daemon opens
 * and writes for its shells and for Codex. One definition, so the two never
 * disagree on what a valid delivery is.
 *
 * On the wire a delivery is UTF-8 JSON, `{ entries, connections }`: the
 * entries an array of `[key, value]` pairs in the order the profile lists
 * them, the connections each provider's box credential.
 */

import { Type } from 'typebox';

import { compileCheck } from './schema-check';

/** How many entries one profile holds. */
export const MAX_SECRET_ENTRIES = 100;
/**
 * A shell variable name: what bash, zsh and fish all accept as one, and short
 * enough to read in a list.
 */
export const SECRET_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
/** The most a profile's encoded entries may take, leaving the rest of a delivery to connections. */
export const SECRET_ENVIRONMENT_MAX_BYTES = 8_192;
/**
 * The most an encoded delivery may take: `SECRET_DELIVERY_PLAINTEXT_MAX_BYTES`
 * in `merkur-e2e`, which a sealed delivery has to fit in one control frame.
 */
export const BOX_DELIVERY_MAX_BYTES = 16_384;
/** The variable a Claude Code connection sets in a box's shells; no entry may name it. */
export const CLAUDE_CODE_TOKEN_KEY = 'CLAUDE_CODE_OAUTH_TOKEN';

export type SecretEntry = readonly [key: string, value: string];

export type SecretEntriesProblem =
  | 'too_many'
  | 'invalid_key'
  | 'reserved_key'
  | 'duplicate_key'
  | 'invalid_value'
  | 'too_large';

/** The box credential of each connected AI subscription, as a box receives it. */
export interface BoxConnections {
  readonly claude?: { readonly token: string };
  readonly codex?: {
    readonly accessToken: string;
    readonly idToken: string;
    readonly accountId: string;
    /** When the access token was issued, in milliseconds since the epoch. */
    readonly refreshedAt: number;
  };
}

/** Everything one box is delivered. */
export interface BoxDelivery {
  readonly entries: readonly SecretEntry[];
  readonly connections: BoxConnections;
}

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder('utf-8', { fatal: true });

/** Why these entries cannot be delivered, or `null` when they can. */
export function secretEntriesProblem(entries: readonly SecretEntry[]): SecretEntriesProblem | null {
  if (entries.length > MAX_SECRET_ENTRIES) return 'too_many';
  const seen = new Set<string>();
  for (const [key, value] of entries) {
    if (!SECRET_KEY_PATTERN.test(key)) return 'invalid_key';
    if (key === CLAUDE_CODE_TOKEN_KEY) return 'reserved_key';
    if (seen.has(key)) return 'duplicate_key';
    seen.add(key);
    // An environment variable cannot hold NUL: the kernel ends the string there.
    if (value.includes('\0')) return 'invalid_value';
  }
  return ENCODER.encode(JSON.stringify(entries)).byteLength > SECRET_ENVIRONMENT_MAX_BYTES
    ? 'too_large'
    : null;
}

const EntryList = Type.Array(Type.Tuple([Type.String(), Type.String()]), {
  maxItems: MAX_SECRET_ENTRIES,
});

/** A signed JWT, three base64url parts, at most 8 KiB. */
const Jwt = Type.String({
  pattern: '^(?=[\\s\\S]{1,8192}$)[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+$',
});

const isBoxDeliveryContent = compileCheck(
  Type.Object(
    {
      entries: EntryList,
      connections: Type.Object(
        {
          claude: Type.Optional(
            Type.Object(
              // Printable ASCII: it is written into a shell file as one word.
              { token: Type.String({ pattern: '^[!-~]{1,4096}$' }) },
              { additionalProperties: false },
            ),
          ),
          codex: Type.Optional(
            Type.Object(
              {
                accessToken: Jwt,
                idToken: Jwt,
                accountId: Type.String({ pattern: '^[!-~]{1,128}$' }),
                // Up to the last instant a `Date` holds, so it always has an ISO form.
                refreshedAt: Type.Integer({ minimum: 0, maximum: 8_640_000_000_000_000 }),
              },
              { additionalProperties: false },
            ),
          ),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
);

/**
 * A box's delivery as sealed. Throws on entries `secretEntriesProblem`
 * refuses, a connection of the wrong shape, or a delivery over
 * `BOX_DELIVERY_MAX_BYTES`: it encodes only what `parseBoxDelivery` accepts.
 */
export function encodeBoxDelivery(delivery: BoxDelivery): Uint8Array {
  const problem = secretEntriesProblem(delivery.entries);
  if (problem !== null) throw new Error(`Secret entries are not deliverable: ${problem}`);
  const { claude, codex } = delivery.connections;
  // Each credential's fields by name, so nothing else a caller holds, such as
  // a renewable token, can ride along. JSON leaves out an absent provider.
  const connections = {
    claude: claude === undefined ? undefined : { token: claude.token },
    codex:
      codex === undefined
        ? undefined
        : {
            accessToken: codex.accessToken,
            idToken: codex.idToken,
            accountId: codex.accountId,
            refreshedAt: codex.refreshedAt,
          },
  } satisfies BoxConnections;
  const bytes = ENCODER.encode(JSON.stringify({ entries: delivery.entries, connections }));
  if (bytes.byteLength > BOX_DELIVERY_MAX_BYTES) {
    throw new Error('Box delivery is not deliverable: too_large');
  }
  if (parseBoxDelivery(bytes) === null) {
    throw new Error('Box delivery is not deliverable: invalid_connection');
  }
  return bytes;
}

/** The delivery these bytes hold, or `null` when they are not a valid one. */
export function parseBoxDelivery(bytes: Uint8Array): BoxDelivery | null {
  if (bytes.byteLength > BOX_DELIVERY_MAX_BYTES) return null;
  const parsed = parseJsonBytes(bytes);
  if (parsed === null || !isBoxDeliveryContent(parsed.value)) return null;
  return secretEntriesProblem(parsed.value.entries) === null ? parsed.value : null;
}

/** How many machines one profile reaches. */
export const MAX_SECRET_RECIPIENTS = 200;

/**
 * A profile as the browser seals it: its name, its entries, and the machines
 * (daemon ids) that receive it. The recipients are sealed with the rest, so a
 * server that stores the profile cannot add a machine to them.
 */
export const isSecretProfileContent = compileCheck(
  Type.Object(
    {
      name: Type.String({ pattern: '^[\\s\\S]{1,64}$' }),
      entries: EntryList,
      recipients: Type.Array(Type.String({ pattern: '^[\\s\\S]{1,128}$' }), {
        maxItems: MAX_SECRET_RECIPIENTS,
      }),
    },
    { additionalProperties: false },
  ),
);

/** How many boxes the secrets index holds: as many as one write can deliver to. */
export const MAX_INDEXED_BOXES = 200;
/**
 * How many removed boxes the secrets index remembers, newest kept: a resource
 * bound on the sealed record. A box removed longer ago than that many
 * removals can be offered to add again.
 */
export const MAX_REMOVED_BOXES = 1_000;

/** A record the secrets index names: its id and the one version a browser opens. */
const IndexedRecord = Type.Object(
  {
    id: Type.String({ pattern: '^[0-9a-f]{32}$' }),
    version: Type.Integer({ minimum: 1, maximum: 4_294_967_295 }),
  },
  { additionalProperties: false },
);

/**
 * A connection the secrets index names, and whether it is its provider's
 * active one, the one boxes are delivered: the index says so, not the
 * server's own flag.
 */
const IndexedConnection = Type.Object(
  {
    id: Type.String({ pattern: '^[0-9a-f]{32}$' }),
    version: Type.Integer({ minimum: 1, maximum: 4_294_967_295 }),
    active: Type.Boolean(),
  },
  { additionalProperties: false },
);

/**
 * The account's secrets index, as the browser seals it under the vault key:
 * each box (daemon id) a browser of the account linked, with the commitment of
 * the identity the root bound it to, one entry per daemon id; the daemon ids
 * of the boxes taken off it, oldest first, which are never offered to add
 * again; and the id and version of every profile and connection record the
 * account holds.
 */
export const isSecretsIndexContent = compileCheck(
  Type.Object(
    {
      boxes: Type.Array(
        Type.Object(
          {
            deviceId: Type.String({ pattern: '^[\\s\\S]{1,128}$' }),
            identity: Type.String({ pattern: '^[A-Za-z0-9_-]{86}$' }),
          },
          { additionalProperties: false },
        ),
        { maxItems: MAX_INDEXED_BOXES },
      ),
      removed: Type.Array(Type.String({ pattern: '^[\\s\\S]{1,128}$' }), {
        maxItems: MAX_REMOVED_BOXES,
      }),
      profiles: Type.Array(IndexedRecord, { maxItems: 50 }),
      connections: Type.Array(IndexedConnection, { maxItems: 16 }),
    },
    { additionalProperties: false },
  ),
);

/**
 * The challenge a daemon's next delivery must be sealed under, the epoch of
 * the delivery its shells hold, and the daemon and account root they belong
 * to, as `secrets-applied.json` records them: a machine linked again under
 * another id or root draws a new challenge at epoch 0. `codexAuth` holds the SHA-256 (hex) of
 * each Codex `auth.json` the daemon wrote that may still be on disk, so it
 * removes only a file of its own, never the user's own Codex login.
 */
export const isSecretsAppliedRecord = compileCheck(
  Type.Object(
    {
      daemonId: Type.String({ pattern: '^[\\s\\S]{1,128}$' }),
      /** The commitment of the account root the daemon was linked under. */
      root: Type.String({ pattern: '^[\\s\\S]{1,128}$' }),
      challenge: Type.String({ pattern: '^[A-Za-z0-9_-]{43}$' }),
      /** The secrets index version of the delivery the shells hold; 0 for none. */
      epoch: Type.Integer({ minimum: 0, maximum: 4_294_967_295 }),
      codexAuth: Type.Optional(
        Type.Array(Type.String({ pattern: '^[0-9a-f]{64}$' }), { minItems: 1, maxItems: 2 }),
      ),
    },
    { additionalProperties: false },
  ),
);

/**
 * The Codex digests a `secrets-applied.json` that is not whole still names:
 * they name files the daemon wrote, which are its to remove.
 */
export const isCodexDigestsRecord = compileCheck(
  Type.Object({
    codexAuth: Type.Array(Type.String({ pattern: '^[0-9a-f]{64}$' }), { maxItems: 2 }),
  }),
);

/**
 * What `merkur-dataplane identity-seal open-secrets` answers: the opened
 * delivery, base64url, at most `BOX_DELIVERY_MAX_BYTES` decoded.
 */
export const isOpenedSecretDelivery = compileCheck(
  Type.Object(
    {
      plaintext: Type.String({
        pattern: `^[A-Za-z0-9_-]{0,${Math.ceil((BOX_DELIVERY_MAX_BYTES * 4) / 3)}}$`,
      }),
    },
    { additionalProperties: false },
  ),
);

/** JSON from UTF-8, or `null` when the bytes are not both. */
export function parseJsonBytes(bytes: Uint8Array): { readonly value: unknown } | null {
  let text: string;
  try {
    text = DECODER.decode(bytes);
  } catch (error) {
    // The fatal decoder refuses invalid UTF-8 with a TypeError and nothing else.
    if (error instanceof TypeError) return null;
    throw error;
  }
  try {
    return { value: JSON.parse(text) };
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

/**
 * `export KEY='value'` lines for bash and zsh. Single quotes take every byte
 * literally, so the one character to escape is the quote itself.
 */
export function renderPosixSecrets(entries: readonly SecretEntry[]): string {
  return entries
    .map(([key, value]) => `export ${key}='${value.replaceAll("'", "'\\''")}'\n`)
    .join('');
}

/**
 * `set -gx KEY 'value'` lines for fish. Inside fish's single quotes a
 * backslash escapes a backslash or a quote, so both are escaped.
 */
export function renderFishSecrets(entries: readonly SecretEntry[]): string {
  return entries
    .map(
      ([key, value]) =>
        `set -gx ${key} '${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'\n`,
    )
    .join('');
}
