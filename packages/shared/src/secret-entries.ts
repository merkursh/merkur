/**
 * A secret profile's entries: what the browser seals and a box's daemon opens
 * and writes for its shells. One definition, so the two never disagree on
 * what a valid environment is.
 *
 * On the wire the entries are UTF-8 JSON, an array of `[key, value]` pairs in
 * the order the profile lists them.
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
/**
 * The most an encoded environment may take: `SECRET_DELIVERY_PLAINTEXT_MAX_BYTES`
 * in `merkur-e2e`, which a sealed delivery has to fit in one control frame.
 */
export const SECRET_ENVIRONMENT_MAX_BYTES = 8_192;

export type SecretEntry = readonly [key: string, value: string];

export type SecretEntriesProblem =
  | 'too_many'
  | 'invalid_key'
  | 'duplicate_key'
  | 'invalid_value'
  | 'too_large';

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder('utf-8', { fatal: true });

/** Why these entries cannot be delivered, or `null` when they can. */
export function secretEntriesProblem(entries: readonly SecretEntry[]): SecretEntriesProblem | null {
  if (entries.length > MAX_SECRET_ENTRIES) return 'too_many';
  const seen = new Set<string>();
  for (const [key, value] of entries) {
    if (!SECRET_KEY_PATTERN.test(key)) return 'invalid_key';
    if (seen.has(key)) return 'duplicate_key';
    seen.add(key);
    // An environment variable cannot hold NUL: the kernel ends the string there.
    if (value.includes('\0')) return 'invalid_value';
  }
  return ENCODER.encode(JSON.stringify(entries)).byteLength > SECRET_ENVIRONMENT_MAX_BYTES
    ? 'too_large'
    : null;
}

/** The entries as delivered. Throws on entries `secretEntriesProblem` refuses. */
export function encodeSecretEntries(entries: readonly SecretEntry[]): Uint8Array {
  const problem = secretEntriesProblem(entries);
  if (problem !== null) throw new Error(`Secret entries are not deliverable: ${problem}`);
  return ENCODER.encode(JSON.stringify(entries));
}

const EntryList = Type.Array(Type.Tuple([Type.String(), Type.String()]), {
  maxItems: MAX_SECRET_ENTRIES,
});
const isEntryList = compileCheck(EntryList);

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

/**
 * The delivery version a daemon's shells hold, and the daemon it was delivered
 * to, as `secrets-applied.json` records it: a machine linked again under
 * another id starts from none.
 */
export const isSecretsAppliedRecord = compileCheck(
  Type.Object(
    {
      daemonId: Type.String({ pattern: '^[\\s\\S]{1,128}$' }),
      deliveryVersion: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
    },
    { additionalProperties: false },
  ),
);

/**
 * What `merkur-dataplane identity-seal open-secrets` answers: the opened
 * environment, base64url, at most `SECRET_ENVIRONMENT_MAX_BYTES` decoded.
 */
export const isOpenedSecretDelivery = compileCheck(
  Type.Object(
    {
      plaintext: Type.String({
        pattern: `^[A-Za-z0-9_-]{0,${Math.ceil((SECRET_ENVIRONMENT_MAX_BYTES * 4) / 3)}}$`,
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

/** The entries a delivery carries, or `null` when it is not a valid environment. */
export function parseSecretEntries(bytes: Uint8Array): readonly SecretEntry[] | null {
  if (bytes.byteLength > SECRET_ENVIRONMENT_MAX_BYTES) return null;
  const parsed = parseJsonBytes(bytes);
  if (parsed === null || !isEntryList(parsed.value)) return null;
  return secretEntriesProblem(parsed.value) === null ? parsed.value : null;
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
