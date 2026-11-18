import { randomBytes, timingSafeEqual } from 'node:crypto';

import { hasExactKeys, isRecord } from '@merkur/shared';
import { Effect } from 'effect';

import { parseRedisOptionalString, parseRedisPositiveSafeInteger } from './redis-reply';
import { defineRedisScript } from './redis-script';
import { evalRedisScript, type RedisError, type RedisService } from './redis-service';

const AUTH_FLOW_TTL_MS = 2 * 60 * 1_000;
/**
 * A flow waiting on a mailed code lives this long from the last send. Two
 * minutes covers an OPAQUE round trip; it does not cover opening a mailbox.
 */
export const AUTH_EMAIL_FLOW_TTL_MS = 10 * 60 * 1_000;
/** Guesses one flow gets at its code before the flow is destroyed. */
export const AUTH_EMAIL_CODE_MAX_ATTEMPTS = 5;
const EMAIL_CODE_MAC_PATTERN = /^[a-f0-9]{64}$/u;
const FLOW_ID_BYTES = 32;
const MAX_CREATE_ATTEMPTS = 3;
const FLOW_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/u;

const ATTACH_CODE_SCRIPT = defineRedisScript(
  'auth-email-code-attach',
  `
-- attach-email-code
if redis.call('PEXPIRE', KEYS[1], ARGV[1]) == 0 then return false end
redis.call('HSET', KEYS[2], 'mac', ARGV[2])
redis.call('PEXPIRE', KEYS[2], ARGV[1])
redis.call('HSETNX', KEYS[2], 'attempts', '0')
return redis.call('HINCRBY', KEYS[2], 'sends', 1)
`,
);
const CHECK_CODE_SCRIPT = defineRedisScript(
  'auth-email-code-check',
  `
-- check-email-code
local ttl = redis.call('PTTL', KEYS[1])
local mac = redis.call('HGET', KEYS[2], 'mac')
if ttl <= 0 or not mac then
  redis.call('DEL', KEYS[2])
  return false
end
redis.call('PEXPIRE', KEYS[2], ttl)
local attempts = redis.call('HINCRBY', KEYS[2], 'attempts', 1)
if attempts > tonumber(ARGV[1]) then
  redis.call('DEL', KEYS[1], KEYS[2])
  return 'exhausted'
end
return mac
`,
);

export interface AuthStartFlow {
  readonly kind: 'auth-start';
  readonly userId: string;
  readonly username: string;
  /** keyd's handle for the started login, whose state never leaves keyd. */
  readonly loginHandle: string;
  readonly accountExists: boolean;
  readonly credentialFingerprint: string | null;
  readonly registrationAllowed: boolean;
  readonly delegationIssuedAt: number;
  readonly delegationExpiresAt: number;
}

/**
 * A password reset waiting on the code mailed to `username`.
 *
 * It is created for every address asked about, so `accountExists` is false and
 * `userId` synthetic when there is no account; such a flow is never mailed a
 * code and never verifies. The fingerprint and epoch are the account as it was
 * when the code was requested.
 */
export interface PasswordResetCodeFlow {
  readonly kind: 'password-reset-code';
  readonly userId: string;
  readonly username: string;
  readonly accountExists: boolean;
  readonly credentialFingerprint: string | null;
  readonly rootEpoch: number;
}

/**
 * A password reset whose mailbox is proven: the capability to replace the
 * account's credential and root, once, while the account is still in the state
 * the fingerprint and epoch name.
 */
export interface PasswordResetFlow {
  readonly kind: 'password-reset';
  readonly userId: string;
  readonly username: string;
  readonly credentialFingerprint: string;
  readonly rootEpoch: number;
  readonly delegationIssuedAt: number;
  readonly delegationExpiresAt: number;
}

/**
 * A signed-in browser's password change, started against the account's current record. Its
 * finish verifies the current password and installs the new record in one keyd operation.
 */
export interface PasswordChangeFlow {
  readonly kind: 'password-change';
  readonly userId: string;
  readonly loginHandle: string;
  readonly credentialFingerprint: string;
}

/**
 * A sign-in whose password keyd has verified: the capability, once, to install
 * a delegation at `rootEpoch` while the account still holds the credential the
 * fingerprint names. Only this flow tells a caller the account's epoch.
 */
export interface LoginVerifiedFlow {
  readonly kind: 'login-verified';
  readonly userId: string;
  readonly credentialFingerprint: string;
  readonly rootEpoch: number;
  readonly delegationIssuedAt: number;
  readonly delegationExpiresAt: number;
}

type StoredFlow =
  | AuthStartFlow
  | PasswordResetCodeFlow
  | PasswordResetFlow
  | PasswordChangeFlow
  | LoginVerifiedFlow;

export type EmailCodeCheck = 'match' | 'mismatch' | 'exhausted' | 'missing';

/**
 * Every flow lives under one key space and names its kind. A reader asks for
 * one kind and is given nothing for an id of another, so an id minted for a
 * reset finishes no sign-in and the reverse.
 */
export interface AuthFlowStore {
  createStart(flow: AuthStartFlow): Effect.Effect<string, RedisError>;
  consumeStart(flowId: string): Effect.Effect<AuthStartFlow | null, RedisError>;
  /** Reads a flow without consuming it; a code request must leave it for the finish. */
  peekStart(flowId: string): Effect.Effect<AuthStartFlow | null, RedisError>;
  /** Lives for the mailed-code lifetime from creation; its code is attached next. */
  createResetCode(flow: PasswordResetCodeFlow): Effect.Effect<string, RedisError>;
  /** Reads whose reset a code guess is aimed at, before the guess is counted. */
  peekResetCode(flowId: string): Effect.Effect<PasswordResetCodeFlow | null, RedisError>;
  consumeResetCode(flowId: string): Effect.Effect<PasswordResetCodeFlow | null, RedisError>;
  createReset(flow: PasswordResetFlow): Effect.Effect<string, RedisError>;
  /** Reads a proven reset without consuming it; only its finish spends it. */
  peekReset(flowId: string): Effect.Effect<PasswordResetFlow | null, RedisError>;
  consumeReset(flowId: string): Effect.Effect<PasswordResetFlow | null, RedisError>;
  createPasswordChange(flow: PasswordChangeFlow): Effect.Effect<string, RedisError>;
  consumePasswordChange(flowId: string): Effect.Effect<PasswordChangeFlow | null, RedisError>;
  createLoginVerified(flow: LoginVerifiedFlow): Effect.Effect<string, RedisError>;
  consumeLoginVerified(flowId: string): Effect.Effect<LoginVerifiedFlow | null, RedisError>;
  /**
   * Extends the flow to the mailed-code lifetime and records `mac` as its code,
   * replacing any earlier one. Attempts carry over a resend, so resending buys
   * no extra guesses. Returns the send ordinal (1 for the first), or `null`
   * when the flow is already gone.
   */
  attachEmailCode(flowId: string, mac: string): Effect.Effect<number | null, RedisError>;
  /**
   * Spends one attempt and compares `mac` with the recorded code. Exhausting
   * the attempts destroys the flow; a match leaves it for `consumeStart`.
   */
  checkEmailCode(flowId: string, mac: string): Effect.Effect<EmailCodeCheck, RedisError>;
  /** Drops a flow's code once the flow is consumed. */
  discardEmailCode(flowId: string): Effect.Effect<void, RedisError>;
}

export function createAuthFlowStore(redis: RedisService): AuthFlowStore {
  return {
    createStart: (flow) => createFlow(redis, flow, AUTH_FLOW_TTL_MS),
    consumeStart: (flowId) => readFlow(redis, 'GETDEL', flowId).pipe(Effect.map(authStartOf)),
    peekStart: (flowId) => readFlow(redis, 'GET', flowId).pipe(Effect.map(authStartOf)),
    createResetCode: (flow) => createFlow(redis, flow, AUTH_EMAIL_FLOW_TTL_MS),
    peekResetCode: (flowId) => readFlow(redis, 'GET', flowId).pipe(Effect.map(resetCodeOf)),
    consumeResetCode: (flowId) => readFlow(redis, 'GETDEL', flowId).pipe(Effect.map(resetCodeOf)),
    createReset: (flow) => createFlow(redis, flow, AUTH_EMAIL_FLOW_TTL_MS),
    peekReset: (flowId) => readFlow(redis, 'GET', flowId).pipe(Effect.map(resetOf)),
    consumeReset: (flowId) => readFlow(redis, 'GETDEL', flowId).pipe(Effect.map(resetOf)),
    createPasswordChange: (flow) => createFlow(redis, flow, AUTH_FLOW_TTL_MS),
    consumePasswordChange: (flowId) =>
      readFlow(redis, 'GETDEL', flowId).pipe(Effect.map(passwordChangeOf)),
    createLoginVerified: (flow) => createFlow(redis, flow, AUTH_FLOW_TTL_MS),
    consumeLoginVerified: (flowId) =>
      readFlow(redis, 'GETDEL', flowId).pipe(Effect.map(loginVerifiedOf)),
    attachEmailCode: (flowId, mac) => attachEmailCode(redis, flowId, mac),
    checkEmailCode: (flowId, mac) => checkEmailCode(redis, flowId, mac),
    discardEmailCode: (flowId) =>
      isCanonicalFlowId(flowId)
        ? redis.useCommands((client) => client.sendCommand<unknown>(['DEL', codeKey(flowId)]))
        : Effect.void,
  };
}

function createFlow(
  redis: RedisService,
  flow: StoredFlow,
  ttlMs: number,
): Effect.Effect<string, RedisError> {
  const raw = JSON.stringify(flow);
  return Effect.gen(function* () {
    for (let attempt = 0; attempt < MAX_CREATE_ATTEMPTS; attempt += 1) {
      const flowId = randomBytes(FLOW_ID_BYTES).toString('base64url');
      const result = yield* redis.useCommands((client) =>
        client.sendCommand<unknown>(['SET', flowKey(flowId), raw, 'NX', 'PX', String(ttlMs)]),
      );
      if (result === 'OK') return flowId;
    }
    return yield* redis.useCommands(() => {
      throw new Error('Unable to allocate a unique authentication flow id');
    });
  });
}

/** `GETDEL` consumes the flow whatever its kind: a wrong-kind id is spent, not kept. */
function readFlow(
  redis: RedisService,
  command: 'GET' | 'GETDEL',
  flowId: string,
): Effect.Effect<StoredFlow | null, RedisError> {
  if (!isCanonicalFlowId(flowId)) return Effect.succeed(null);
  return redis
    .useCommands((client) => client.sendCommand<unknown>([command, flowKey(flowId)]))
    .pipe(Effect.map(parseStoredFlow));
}

function authStartOf(flow: StoredFlow | null): AuthStartFlow | null {
  return flow?.kind === 'auth-start' ? flow : null;
}

function resetCodeOf(flow: StoredFlow | null): PasswordResetCodeFlow | null {
  return flow?.kind === 'password-reset-code' ? flow : null;
}

function resetOf(flow: StoredFlow | null): PasswordResetFlow | null {
  return flow?.kind === 'password-reset' ? flow : null;
}

function passwordChangeOf(flow: StoredFlow | null): PasswordChangeFlow | null {
  return flow?.kind === 'password-change' ? flow : null;
}

function loginVerifiedOf(flow: StoredFlow | null): LoginVerifiedFlow | null {
  return flow?.kind === 'login-verified' ? flow : null;
}

function attachEmailCode(
  redis: RedisService,
  flowId: string,
  mac: string,
): Effect.Effect<number | null, RedisError> {
  if (!isCanonicalFlowId(flowId) || !EMAIL_CODE_MAC_PATTERN.test(mac)) {
    return Effect.succeed(null);
  }
  return redis.useCommands(async (client) => {
    const sends = await evalRedisScript<unknown>(
      client,
      ATTACH_CODE_SCRIPT,
      [flowKey(flowId), codeKey(flowId)],
      [String(AUTH_EMAIL_FLOW_TTL_MS), mac],
    );
    return sends === null ? null : parseRedisPositiveSafeInteger(sends, 'auth flow code sends');
  });
}

function checkEmailCode(
  redis: RedisService,
  flowId: string,
  mac: string,
): Effect.Effect<EmailCodeCheck, RedisError> {
  if (!isCanonicalFlowId(flowId) || !EMAIL_CODE_MAC_PATTERN.test(mac)) {
    return Effect.succeed('missing');
  }
  return redis.useCommands(async (client): Promise<EmailCodeCheck> => {
    const stored = parseRedisOptionalString(
      await evalRedisScript<unknown>(
        client,
        CHECK_CODE_SCRIPT,
        [flowKey(flowId), codeKey(flowId)],
        [String(AUTH_EMAIL_CODE_MAX_ATTEMPTS)],
      ),
      'auth flow code check',
    );
    if (stored === null) return 'missing';
    if (stored === 'exhausted') return 'exhausted';
    if (!EMAIL_CODE_MAC_PATTERN.test(stored)) {
      throw new Error('Authentication flow code is malformed');
    }
    return timingSafeEqual(Buffer.from(stored, 'hex'), Buffer.from(mac, 'hex'))
      ? 'match'
      : 'mismatch';
  });
}

function parseStoredFlow(value: unknown): StoredFlow | null {
  if (value === null) return null;
  if (typeof value !== 'string') throw new Error('Authentication flow reply is not text');
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    throw new Error('Authentication flow JSON is malformed', { cause: error });
  }
  if (!isRecord(parsed)) throw new Error('Authentication flow is malformed');
  const flow =
    parseAuthStartFlow(parsed) ??
    parseResetCodeFlow(parsed) ??
    parseResetFlow(parsed) ??
    parsePasswordChangeFlow(parsed) ??
    parseLoginVerifiedFlow(parsed);
  if (flow === null) throw new Error('Authentication flow fields are malformed');
  return flow;
}

/** A stored flow's fields as JSON gave them, before one kind's parser admits them. */
type StoredFlowFields = Record<string, unknown>;

function parseAuthStartFlow(parsed: StoredFlowFields): AuthStartFlow | null {
  if (
    parsed.kind === 'auth-start' &&
    hasExactKeys(parsed, [
      'kind',
      'userId',
      'username',
      'loginHandle',
      'accountExists',
      'credentialFingerprint',
      'registrationAllowed',
      'delegationIssuedAt',
      'delegationExpiresAt',
    ]) &&
    isIdentifier(parsed.userId) &&
    typeof parsed.username === 'string' &&
    parsed.username.length > 0 &&
    isLoginHandle(parsed.loginHandle) &&
    typeof parsed.accountExists === 'boolean' &&
    (parsed.credentialFingerprint === null || isFingerprint(parsed.credentialFingerprint)) &&
    typeof parsed.registrationAllowed === 'boolean' &&
    isTimestamp(parsed.delegationIssuedAt) &&
    isTimestamp(parsed.delegationExpiresAt)
  ) {
    return {
      kind: 'auth-start',
      userId: parsed.userId,
      username: parsed.username,
      loginHandle: parsed.loginHandle,
      accountExists: parsed.accountExists,
      credentialFingerprint: parsed.credentialFingerprint,
      registrationAllowed: parsed.registrationAllowed,
      delegationIssuedAt: parsed.delegationIssuedAt,
      delegationExpiresAt: parsed.delegationExpiresAt,
    };
  }
  return null;
}

function parseResetCodeFlow(parsed: StoredFlowFields): PasswordResetCodeFlow | null {
  if (
    parsed.kind === 'password-reset-code' &&
    hasExactKeys(parsed, [
      'kind',
      'userId',
      'username',
      'accountExists',
      'credentialFingerprint',
      'rootEpoch',
    ]) &&
    isIdentifier(parsed.userId) &&
    typeof parsed.username === 'string' &&
    parsed.username.length > 0 &&
    typeof parsed.accountExists === 'boolean' &&
    (parsed.credentialFingerprint === null || isFingerprint(parsed.credentialFingerprint)) &&
    isRootEpoch(parsed.rootEpoch)
  ) {
    return {
      kind: 'password-reset-code',
      userId: parsed.userId,
      username: parsed.username,
      accountExists: parsed.accountExists,
      credentialFingerprint: parsed.credentialFingerprint,
      rootEpoch: parsed.rootEpoch,
    };
  }
  return null;
}

function parseResetFlow(parsed: StoredFlowFields): PasswordResetFlow | null {
  if (
    parsed.kind === 'password-reset' &&
    hasExactKeys(parsed, [
      'kind',
      'userId',
      'username',
      'credentialFingerprint',
      'rootEpoch',
      'delegationIssuedAt',
      'delegationExpiresAt',
    ]) &&
    isIdentifier(parsed.userId) &&
    typeof parsed.username === 'string' &&
    parsed.username.length > 0 &&
    isFingerprint(parsed.credentialFingerprint) &&
    isRootEpoch(parsed.rootEpoch) &&
    isTimestamp(parsed.delegationIssuedAt) &&
    isTimestamp(parsed.delegationExpiresAt)
  ) {
    return {
      kind: 'password-reset',
      userId: parsed.userId,
      username: parsed.username,
      credentialFingerprint: parsed.credentialFingerprint,
      rootEpoch: parsed.rootEpoch,
      delegationIssuedAt: parsed.delegationIssuedAt,
      delegationExpiresAt: parsed.delegationExpiresAt,
    };
  }
  return null;
}

function parsePasswordChangeFlow(parsed: StoredFlowFields): PasswordChangeFlow | null {
  if (
    parsed.kind === 'password-change' &&
    hasExactKeys(parsed, ['kind', 'userId', 'loginHandle', 'credentialFingerprint']) &&
    isIdentifier(parsed.userId) &&
    isLoginHandle(parsed.loginHandle) &&
    isFingerprint(parsed.credentialFingerprint)
  ) {
    return {
      kind: 'password-change',
      userId: parsed.userId,
      loginHandle: parsed.loginHandle,
      credentialFingerprint: parsed.credentialFingerprint,
    };
  }
  return null;
}

function parseLoginVerifiedFlow(parsed: StoredFlowFields): LoginVerifiedFlow | null {
  if (
    parsed.kind === 'login-verified' &&
    hasExactKeys(parsed, [
      'kind',
      'userId',
      'credentialFingerprint',
      'rootEpoch',
      'delegationIssuedAt',
      'delegationExpiresAt',
    ]) &&
    isIdentifier(parsed.userId) &&
    isFingerprint(parsed.credentialFingerprint) &&
    isRootEpoch(parsed.rootEpoch) &&
    isTimestamp(parsed.delegationIssuedAt) &&
    isTimestamp(parsed.delegationExpiresAt)
  ) {
    return {
      kind: 'login-verified',
      userId: parsed.userId,
      credentialFingerprint: parsed.credentialFingerprint,
      rootEpoch: parsed.rootEpoch,
      delegationIssuedAt: parsed.delegationIssuedAt,
      delegationExpiresAt: parsed.delegationExpiresAt,
    };
  }
  return null;
}

/** keyd's 32-byte login handle, as canonical base64url: the shape of a flow id. */
function isLoginHandle(value: unknown): value is string {
  return typeof value === 'string' && isCanonicalFlowId(value);
}

function flowKey(flowId: string): string {
  return `auth:flow:${flowId}`;
}

function codeKey(flowId: string): string {
  return `auth:flow-code:${flowId}`;
}

function isCanonicalFlowId(value: string): boolean {
  if (!FLOW_ID_PATTERN.test(value)) return false;
  const decoded = Buffer.from(value, 'base64url');
  return decoded.byteLength === FLOW_ID_BYTES && decoded.toString('base64url') === value;
}

function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128;
}

function isFingerprint(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function isRootEpoch(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
