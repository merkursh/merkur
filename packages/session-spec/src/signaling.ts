/** §3.3 signaling JSON: strict parse and validation (§12.1), and encoders. */

import { b64, refuse, unb64, utf8 } from './bytes';
import { MLDSA_SIG, MLKEM_CT, MLKEM_EK, P256_SIG } from './identity';
import {
  exactKeys,
  type JsonValue,
  jsonBool,
  jsonInteger,
  jsonObject,
  jsonString,
  parseStrictJson,
} from './json';
import {
  canonicalCertificateJson,
  type DelegationCertificate,
  parseDelegationCertificate,
} from './records';

const U32_MAX = 0xffff_ffff;
const SAFE = Number.MAX_SAFE_INTEGER;

type Field =
  | { readonly t: 'str'; readonly min: number; readonly max: number }
  | { readonly t: 'bytes'; readonly min: number; readonly max: number }
  | { readonly t: 'int'; readonly min: number; readonly max: number }
  | { readonly t: 'bool' }
  | { readonly t: 'cert' }
  | { readonly t: 'hex'; readonly length: number }
  | { readonly t: 'tempPeer' };

const str = (min: number, max: number) => ({ t: 'str', min, max }) as const;
const bytes = (min: number, max: number = min) => ({ t: 'bytes', min, max }) as const;
const NOISE = bytes(1, 256);
const int = (min: number, max: number) => ({ t: 'int', min, max }) as const;
const ID = str(1, 128);
const COUNTER = int(0, SAFE - 1);

export const CLIENT_MESSAGES = {
  session_auth: {
    session_token: str(1, 8192),
    session_id: ID,
    client_nonce: bytes(32),
    encapsulation_key: bytes(MLKEM_EK),
    delegation_certificate: { t: 'cert' },
    delegation_signature: bytes(MLDSA_SIG),
    noise_msg1: NOISE,
  },
  noise_final: { data: NOISE, mac: bytes(64) },
  session_rebind: {
    session_id: ID,
    browser_node_id: ID,
    rebind_counter: COUNTER,
    attempt: int(1, SAFE),
    client_nonce: bytes(32),
    encapsulation_key: bytes(MLKEM_EK),
    mac: bytes(64),
    noise_msg1: NOISE,
  },
  rebind_final: { data: NOISE, mac: bytes(64) },
  session_rebind_reconcile: {
    session_id: ID,
    browser_node_id: ID,
    rebind_counter: COUNTER,
    client_nonce: bytes(32),
    attempt_digest: bytes(64),
    mac: bytes(64),
    successor_mac: bytes(64),
  },
  session_rebind_join: {
    session_id: ID,
    browser_node_id: ID,
    rebind_counter: COUNTER,
    mac: bytes(64),
  },
  session_renew: {
    session_id: ID,
    browser_node_id: ID,
    rebind_counter: COUNTER,
    client_nonce: bytes(32),
    session_token: str(1, 8192),
    delegation_certificate: { t: 'cert' },
    delegation_signature: bytes(MLDSA_SIG),
    mac: bytes(64),
  },
  webtransport_upgrade_init: { browser_node_id: ID },
  webtransport_upgrade_proof: { proof_hex: { t: 'hex', length: 128 } },
} as const satisfies Record<string, Record<string, Field>>;

export const DAEMON_MESSAGES = {
  session_ready: {
    daemon_nonce: bytes(32),
    ciphertext: bytes(MLKEM_CT),
    next_expected_input_seq: int(1, U32_MAX),
    daemon_signature: bytes(MLDSA_SIG),
    p256_signature: bytes(P256_SIG),
    noise_msg2: NOISE,
  },
  auth_failed: { reason: str(1, Number.POSITIVE_INFINITY) },
  session_rebound: {
    daemon_nonce: bytes(32),
    ciphertext: bytes(MLKEM_CT),
    next_expected_input_seq: int(1, U32_MAX),
    mac: bytes(64),
    noise_msg2: NOISE,
  },
  session_rebind_refused: { reason: str(1, 96), mac: bytes(64) },
  session_rebind_reconciled: {
    client_nonce: bytes(32),
    rebind_counter: int(0, SAFE),
    mac: bytes(64),
  },
  session_rebind_joined: {
    rebind_counter: int(0, SAFE),
    mac: bytes(64),
  },
  session_renewed: {
    client_nonce: bytes(32),
    rebind_counter: int(0, SAFE),
    accepted: { t: 'bool' },
    expires_at_ms: int(0, SAFE),
    generation_base: int(0, SAFE),
    mac: bytes(64),
  },
  webtransport_upgrade_challenge: {
    nonce_hex: { t: 'hex', length: 64 },
    temp_peer_id: { t: 'tempPeer' },
  },
} as const satisfies Record<string, Record<string, Field>>;

type Decoded<F> = F extends { t: 'str' }
  ? string
  : F extends { t: 'bytes' }
    ? Uint8Array
    : F extends { t: 'int' }
      ? number
      : F extends { t: 'bool' }
        ? boolean
        : F extends { t: 'cert' }
          ? DelegationCertificate
          : string;

type Messages<Table extends Record<string, Record<string, Field>>> = {
  [K in keyof Table]: { readonly type: K } & {
    readonly [F in keyof Table[K]]: Decoded<Table[K][F]>;
  };
}[keyof Table];

export type ClientMessage = Messages<typeof CLIENT_MESSAGES>;
export type DaemonMessage = Messages<typeof DAEMON_MESSAGES>;

const U64_MAX = 18_446_744_073_709_551_615n;

/** What a decoded field holds. */
type FieldValue = string | Uint8Array | number | boolean | DelegationCertificate;

function decodeField(field: Field, value: JsonValue | undefined): FieldValue {
  switch (field.t) {
    case 'str': {
      const text = jsonString(value);
      const length = utf8(text).length;
      if (length < field.min || length > field.max) refuse('string bound');
      return text;
    }
    case 'bytes':
      return unb64(jsonString(value), field.min, field.max);
    case 'int': {
      const number = jsonInteger(value);
      if (number < field.min || number > field.max) refuse('integer bound');
      return number;
    }
    case 'bool':
      return jsonBool(value);
    case 'cert':
      return parseDelegationCertificate(value);
    case 'hex': {
      const text = jsonString(value);
      if (text.length !== field.length || !/^[0-9a-f]*$/.test(text)) refuse('hex field');
      return text;
    }
    case 'tempPeer': {
      const text = jsonString(value);
      const match = /^wt-pending-(0|[1-9][0-9]*)$/.exec(text);
      if (match === null || BigInt(match[1] ?? '') > U64_MAX) refuse('temp peer id');
      return text;
    }
  }
}

function parseWith<T>(
  table: Readonly<Record<string, Readonly<Record<string, Field>>>>,
  text: string,
): T {
  const entries = jsonObject(parseStrictJson(text));
  const type = jsonString(entries.get('type'));
  const fields = Object.hasOwn(table, type) ? table[type] : undefined;
  if (fields === undefined) refuse('unknown type');
  exactKeys(entries, ['type', ...Object.keys(fields)]);
  const decoded = new Map<string, FieldValue>([['type', type]]);
  for (const [key, field] of Object.entries(fields))
    decoded.set(key, decodeField(field, entries.get(key)));
  // SAFETY: `decoded` holds `type`, one of the table's message names, and exactly that
  // message's fields, each decoded by `decodeField` into the `Decoded` type `T` names for it.
  return Object.fromEntries(decoded) as T;
}

/** §12.1 for the daemon: throws on anything to drop. */
export function parseClientMessage(text: string): ClientMessage {
  return parseWith<ClientMessage>(CLIENT_MESSAGES, text);
}

/** §12.1 for the client: throws on anything to drop. */
export function parseDaemonMessage(text: string): DaemonMessage {
  const message = parseWith<DaemonMessage>(DAEMON_MESSAGES, text);
  if (message.type === 'session_renewed' && message.generation_base > message.rebind_counter) {
    refuse('generation base');
  }
  return message;
}

function wireValue(value: FieldValue): string | number | boolean | DelegationCertificate {
  if (value instanceof Uint8Array) return b64(value);
  if (value instanceof Object) return JSON.parse(canonicalCertificateJson(value));
  return value;
}

/** Serializes a message, base64url-encoding byte fields, in the table's key order. */
export function encodeMessage(message: ClientMessage | DaemonMessage): string {
  const fields: [string, FieldValue][] = Object.entries(message);
  return JSON.stringify(Object.fromEntries(fields.map(([key, value]) => [key, wireValue(value)])));
}
