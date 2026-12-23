import { type Static, Type } from 'typebox';

import { BROWSER_CLIENT_NAME_MAX_LENGTH } from './browser-client';

/**
 * The HTTP responses the browser reads, written once.
 *
 * The server declares each of these as a route's `response`, and the browser
 * checks what arrives against the same object (`schema-check.ts`): it does not
 * take the server's word for a response. A rule belongs here when JSON Schema
 * can state it. What it cannot state — two fields agreeing, a commitment
 * matching its key — stays in the code that reads the response.
 *
 * A string is `Text`, `Base64Url`, or a literal: its whole rule is one
 * `pattern`, which the server's validator and the browser's checker compile
 * the same way, with the `u` flag. `minLength` and `maxLength` are not used:
 * TypeBox counts them in grapheme clusters by its own segmentation, which no
 * other reader of a response reproduces.
 *
 * Built with the `Type` builder only. `typebox/value` and `typebox/compile` are
 * the validator and must not be imported here: this module ships to the
 * browser.
 */

/** The last character of a base64url value whose final group holds one byte: its low four bits are zero. */
const ONE_BYTE_TAIL = '[AQgw]';

/** The last character when the final group holds two bytes: its low two bits are zero. */
const TWO_BYTE_TAIL = '[AEIMQUYcgkosw048]';

const TAILS = ['', ONE_BYTE_TAIL, TWO_BYTE_TAIL];

/**
 * Canonical unpadded base64url of exactly `bytes` bytes, as one pattern: the
 * length the byte count gives, in the alphabet, with the spare bits of the last
 * character zero. A value that passes decodes to `bytes` bytes and encodes back
 * to itself, so no reader has to decode it to check it.
 */
export function Base64Url(bytes: number) {
  const spare = bytes % 3;
  const free = Math.floor(bytes / 3) * 4 + spare;

  return Type.String({ pattern: `^[A-Za-z0-9_-]{${free}}${TAILS[spare] ?? ''}$` });
}

/**
 * Text of `minimum` to `maximum` code points, any of them; no upper bound when
 * `maximum` is omitted. Under the `u` flag `[\s\S]` is one code point, a lone
 * surrogate included, so the bound is the same count on every engine.
 */
function Text(minimum: number, maximum?: number) {
  return Type.String({ pattern: `^[\\s\\S]{${minimum},${maximum ?? ''}}$` });
}

/** A safe non-negative integer: an instant in epoch milliseconds, or a count. */
const Timestamp = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });

/** A user, delegation, daemon or claim id: issued in the protocol id alphabet, not as bytes. */
const Id = Text(1, 128);

/** Names one OPAQUE or reset flow: 32 random bytes. */
const FlowId = Base64Url(32);

/**
 * What a machine is called. Every request that writes a name is held to this
 * object, so a stored name is always one a response can carry.
 */
export const DeviceName = Text(1, 128);

export const DevicePlatform = Text(1, 64);

/** A SHA-512 hash. */
const Commitment = Base64Url(64);

const MlDsaPublicKey = Base64Url(2_592);

const OpaqueRegistrationResponse = Base64Url(64);

export const AuthSessionResponse = Type.Object(
  {
    // Two base64url segments joined by a dot, not one encoding of a byte string.
    accessToken: Text(1),
    userId: Id,
    delegationId: Id,
    delegationExpiresAt: Timestamp,
    serverTimeMs: Timestamp,
    /** True when this sign-in called off a scheduled erasure of the account. */
    deletionCancelled: Type.Boolean(),
  },
  { additionalProperties: false },
);

export type AuthSessionResponse = Static<typeof AuthSessionResponse>;

const OpaqueLoginResponse = Base64Url(320);

/** The account root, sealed under a key only the password's export key derives. */
const RootEnvelope = Type.Object(
  {
    nonce: Base64Url(12),
    ciphertext: Base64Url(48),
  },
  { additionalProperties: false },
);

const AuthLoginStartResponse = Type.Object(
  {
    flowId: FlowId,
    userId: Id,
    loginResponse: OpaqueLoginResponse,
    rootPublicKey: MlDsaPublicKey,
    rootEnvelope: RootEnvelope,
    delegationIssuedAt: Timestamp,
    delegationExpiresAt: Timestamp,
  },
  { additionalProperties: false },
);

/**
 * A proven password: the flow that installs this browser's delegation and the
 * root epoch it must name, which no start tells.
 */
export const AuthLoginVerifiedResponse = Type.Object(
  {
    flowId: FlowId,
    rootEpoch: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  },
  { additionalProperties: false },
);

export type AuthLoginVerifiedResponse = Static<typeof AuthLoginVerifiedResponse>;

const AuthRegistrationStartResponse = Type.Object(
  {
    flowId: FlowId,
    userId: Id,
    registrationResponse: OpaqueRegistrationResponse,
    delegationIssuedAt: Timestamp,
    delegationExpiresAt: Timestamp,
  },
  { additionalProperties: false },
);

export const AuthStartResponse = Type.Object(
  {
    login: AuthLoginStartResponse,
    registration: AuthRegistrationStartResponse,
  },
  { additionalProperties: false },
);

export type AuthStartResponse = Static<typeof AuthStartResponse>;

/** A signed-in browser's password change: both OPAQUE halves and the envelope to rewrap. */
export const AuthPasswordChangeStartResponse = Type.Object(
  {
    flowId: FlowId,
    loginResponse: OpaqueLoginResponse,
    registrationResponse: OpaqueRegistrationResponse,
    rootEnvelope: RootEnvelope,
  },
  { additionalProperties: false },
);

export type AuthPasswordChangeStartResponse = Static<typeof AuthPasswordChangeStartResponse>;

/** What this server names accounts by, and whether it accepts new ones. */
export const AuthPolicyResponse = Type.Object(
  {
    identity: Type.Union([Type.Literal('username'), Type.Literal('email')]),
    registration: Type.Boolean(),
  },
  { additionalProperties: false },
);

export type AuthPolicyResponse = Static<typeof AuthPolicyResponse>;

export const AuthEmailCodeResponse = Type.Object(
  { sent: Type.Literal(true) },
  { additionalProperties: false },
);

export const AuthResetCodeResponse = Type.Object(
  { flowId: FlowId },
  { additionalProperties: false },
);

/** One machine a password reset will unlink; `box` marks a hosted box it will destroy. */
export const PasswordResetDevice = Type.Object(
  {
    name: DeviceName,
    platform: DevicePlatform,
    box: Type.Boolean(),
  },
  { additionalProperties: false },
);

export type PasswordResetDevice = Static<typeof PasswordResetDevice>;

/** A reset whose mailed code was accepted, and what finishing it will destroy. */
export const AuthResetVerifyResponse = Type.Object(
  {
    /** Names the proven reset; the flow the code was mailed for is spent. */
    flowId: FlowId,
    devices: Type.Array(PasswordResetDevice),
  },
  { additionalProperties: false },
);

export type AuthResetVerifyResponse = Static<typeof AuthResetVerifyResponse>;

export const AuthResetStartResponse = Type.Object(
  {
    userId: Id,
    registrationResponse: OpaqueRegistrationResponse,
    /**
     * The epoch the new root's first delegation must name. A reset replaces a
     * root, so it never names the first epoch.
     */
    rootEpoch: Type.Integer({ minimum: 2, maximum: Number.MAX_SAFE_INTEGER }),
    delegationIssuedAt: Timestamp,
    delegationExpiresAt: Timestamp,
  },
  { additionalProperties: false },
);

export type AuthResetStartResponse = Static<typeof AuthResetStartResponse>;

/** The one answer of a mutation that has nothing to report. */
export const OkResponse = Type.Object({ ok: Type.Literal(true) }, { additionalProperties: false });

/** The instant a scheduled account erasure falls due. */
export const AccountDeletionResponse = Type.Object(
  { scheduledFor: Timestamp },
  { additionalProperties: false },
);

export const AccountTelemetry = Type.Object(
  { enabled: Type.Boolean() },
  { additionalProperties: false },
);

const ClientName = Type.Union([Text(1, BROWSER_CLIENT_NAME_MAX_LENGTH), Type.Null()]);

export const BrowserSessionRecord = Type.Object(
  {
    delegationId: Id,
    issuedAt: Timestamp,
    expiresAt: Timestamp,
    revokedAt: Type.Union([Timestamp, Type.Null()]),
    current: Type.Boolean(),
    /**
     * What the server parsed this browser to be when it issued the delegation
     * (`BrowserClient`). Either name can be null: an unrecognized `User-Agent`
     * is a supported outcome, and the sessions list says so rather than
     * guessing.
     */
    client: Type.Object(
      {
        browser: ClientName,
        platform: ClientName,
        installed: Type.Boolean(),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export type BrowserSessionRecord = Static<typeof BrowserSessionRecord>;

export const BrowserSessionListResponse = Type.Object(
  {
    serverTimeMs: Timestamp,
    sessions: Type.Array(BrowserSessionRecord),
  },
  { additionalProperties: false },
);

export type BrowserSessionListResponse = Static<typeof BrowserSessionListResponse>;

export const BrowserSessionsRevokedResponse = Type.Object(
  { revoked: Type.Integer({ minimum: 0, maximum: 32 }) },
  { additionalProperties: false },
);

/** A daemon's link claim as the server holds it, with the nonce an approval must sign. */
export const DaemonLinkClaimInspectResponse = Type.Object(
  {
    linkClaimId: Id,
    daemonId: Id,
    daemonIdentityPublicKey: MlDsaPublicKey,
    /** An uncompressed P-256 point. */
    daemonIdentityP256PublicKey: Base64Url(65),
    identitySealBackend: Type.Union([Type.Literal('hardware'), Type.Literal('software')]),
    daemonIdentityKeyCommitment: Commitment,
    name: DeviceName,
    platform: DevicePlatform,
    claimCommitment: Commitment,
    serverNonce: Base64Url(32),
    serverTimeMs: Timestamp,
  },
  { additionalProperties: false },
);

export type DaemonLinkClaimInspectResponse = Static<typeof DaemonLinkClaimInspectResponse>;

export const PushVapidPublicKeyResponse = Type.Object(
  {
    /** The server's VAPID key, an uncompressed P-256 point. */
    publicKey: Base64Url(65),
  },
  { additionalProperties: false },
);

export type PushVapidPublicKeyResponse = Static<typeof PushVapidPublicKeyResponse>;

/**
 * What an account pays for: a Paddle subscription, one per account, to which
 * either plan adds machines and box room.
 */
export const PaidPlan = Type.Union([Type.Literal('pro'), Type.Literal('ultra')]);

export type PaidPlan = Static<typeof PaidPlan>;

/**
 * What the account holds now. `trial` is an account's first `TRIAL_MS`, with
 * no card; `none` is an account past its trial without a paid plan, which
 * opens no session and links no machine until it buys one.
 */
export const BillingPlan = Type.Union([Type.Literal('trial'), Type.Literal('none'), PaidPlan]);

export type BillingPlan = Static<typeof BillingPlan>;

/** How long a new account uses Merkur before it needs a plan. */
export const TRIAL_MS = 7 * 24 * 60 * 60 * 1000;

/** The account's own machines each plan links before extra ones; boxes never count. */
export const PLAN_MACHINES: Readonly<Record<BillingPlan, number>> = {
  trial: 3,
  none: 0,
  pro: 3,
  ultra: 15,
};

/**
 * Quarter pools each plan includes, the unit box room is counted and sold in:
 * Ultra includes a whole pool, and either plan buys quarters beyond it.
 */
export const PLAN_QUARTER_POOLS: Readonly<Record<BillingPlan, number>> = {
  trial: 0,
  none: 0,
  pro: 0,
  ultra: 4,
};

/**
 * Each plan's price, an extra machine's and a quarter pool's, a month with VAT
 * included: the same figure in US dollars, and in euros for a customer billed
 * in Europe (each Paddle price's EUR override). Elsewhere Paddle bills the
 * dollar price, or its own conversion of it into the local currency.
 */
export const MONTHLY_PRICE = { pro: 10, ultra: 39, machine: 2, quarter: 10 } as const;

/** Machines a plan adds beyond the ones it includes, at most. */
export const MAX_EXTRA_MACHINES = 99;

/** Quarter pools a plan adds beyond the ones it includes, at most: 99 pools. */
export const MAX_EXTRA_QUARTERS = 396;

/** How long after the first payment it can be refunded, once per account, email and card. */
export const REFUND_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

/** How long a data transfer's transitional period runs: the EU Data Act's maximum (Art. 25(2)(a)). */
export const TRANSITION_DAYS = 30;

/**
 * How long a data transfer's prepared files stay downloadable once its
 * transitional period ends: the EU Data Act's minimum (Art. 25(2)(g)).
 */
export const RETRIEVAL_DAYS = 30;

/** A Paddle subscription's status, as Paddle names it. */
export const SubscriptionStatus = Type.Union([
  Type.Literal('active'),
  Type.Literal('trialing'),
  Type.Literal('past_due'),
  Type.Literal('paused'),
  Type.Literal('canceled'),
]);

export type SubscriptionStatus = Static<typeof SubscriptionStatus>;

/**
 * Room a place on the box room waitlist waits for, in quarter pools: one, or
 * Ultra's whole pool (`PLAN_QUARTER_POOLS.ultra`, spelled as the literal it is).
 */
const WaitedQuarters = Type.Union([Type.Literal(1), Type.Literal(4)]);

export type WaitedQuarters = Static<typeof WaitedQuarters>;

/** Where a refund stands: asked for, then approved or refused by Paddle. */
export const BillingRefund = Type.Object(
  {
    status: Type.Union([
      Type.Literal('pending'),
      Type.Literal('approved'),
      Type.Literal('refused'),
    ]),
    /** What it returns, in the smallest unit of `currency`. */
    amount: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    currency: Type.String({ pattern: '^[A-Z]{3}$' }),
    /** When it was asked for, or, once Paddle has, decided. */
    at: Timestamp,
  },
  { additionalProperties: false },
);

export type BillingRefund = Static<typeof BillingRefund>;

/** The account's plan, what it uses of it, and what it may do about it. */
export const BillingResponse = Type.Object(
  {
    /** Whether this deployment sells plans at all. */
    available: Type.Boolean(),
    /** What the account holds now: a lapsed subscription is `none`, or `trial` inside it. */
    plan: BillingPlan,
    /** When the account's trial ends, or ended. */
    trialEndsAt: Timestamp,
    /** An operator account: no machine limit, no pool limit, nothing to buy. */
    unlimited: Type.Boolean(),
    /** The subscription's status, or `null` for an account that never had one. */
    status: Type.Union([SubscriptionStatus, Type.Null()]),
    /** The ISO 4217 currency the subscription is billed in, or `null` without one. */
    currency: Type.Union([Type.String({ pattern: '^[A-Z]{3}$' }), Type.Null()]),
    extraMachines: Type.Integer({ minimum: 0, maximum: MAX_EXTRA_MACHINES }),
    extraQuarters: Type.Integer({ minimum: 0, maximum: MAX_EXTRA_QUARTERS }),
    /** Pools held and used, in pools: a Mini box uses a quarter of one. */
    pools: Type.Object(
      {
        total: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]),
        used: Type.Number({ minimum: 0 }),
      },
      { additionalProperties: false },
    ),
    machines: Type.Object(
      {
        used: Type.Integer({ minimum: 0 }),
        limit: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
      },
      { additionalProperties: false },
    ),
    /** When the paid period ends: the next charge, or the end of a cancelled one. */
    periodEndsAt: Type.Union([Timestamp, Type.Null()]),
    /** When a cancellation takes effect, or `null` when none is scheduled. */
    cancelAt: Type.Union([Timestamp, Type.Null()]),
    /** The paid plan the account had last and when it ended, or `null` while it has one or never did. */
    ended: Type.Union([
      Type.Object({ plan: PaidPlan, at: Timestamp }, { additionalProperties: false }),
      Type.Null(),
    ]),
    /**
     * The refund of the first payment the account can still ask for, or
     * `null` when it cannot: until when, and the share of that payment it
     * keeps, `used`, for what the account's boxes held of the pool it bought
     * over its first period (0 for a full refund).
     */
    refund: Type.Union([
      Type.Object(
        {
          until: Timestamp,
          used: Type.Number({ minimum: 0, maximum: 1 }),
        },
        { additionalProperties: false },
      ),
      Type.Null(),
    ]),
    /**
     * The refund the account was given or asked for, or `null` without one. It
     * stays until Paddle approves it, and then while no newer plan was bought.
     */
    refunded: Type.Union([BillingRefund, Type.Null()]),
    /**
     * Quarter pools the account could add to what it holds now: the box room
     * the hosts have that no other account holds, has a checkout open for, or
     * has held for it by the waitlist. 0 while box room is sold out, and on a
     * deployment that sells nothing, except for an unlimited account.
     */
    room: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    /**
     * The room the account's address is on the waitlist for, in quarter
     * pools: 4 for Ultra's pool, 1 for a quarter pool, 0 while it waits for
     * none. `null` on a deployment that keeps no waitlist.
     */
    waitlist: Type.Union([WaitedQuarters, Type.Literal(0), Type.Null()]),
    /**
     * Until when the waitlist holds that room for the account alone, once it
     * was mailed that the room is back; null while it waits, or has no place.
     */
    heldUntil: Type.Union([Timestamp, Type.Null()]),
  },
  { additionalProperties: false },
);

export type BillingResponse = Static<typeof BillingResponse>;

/**
 * What a terminal session needs from the browser: WebGPU draws the terminal and
 * WebTransport carries it.
 */
export const SessionFeature = Type.Union([Type.Literal('webgpu'), Type.Literal('webtransport')]);

export type SessionFeature = Static<typeof SessionFeature>;

/** The features the browser lacks, as the app found them. */
const MissingSessionFeatures = Type.Array(SessionFeature, { maxItems: 2 });

/**
 * A checkout carries what the plan list told this browser about sessions
 * (`missing` empty: that it can open them), so the notice is recorded with the
 * transaction it opens.
 */
export const BillingCheckoutBody = Type.Object(
  { plan: PaidPlan, missing: MissingSessionFeatures },
  { additionalProperties: false },
);

/**
 * A notice that this browser cannot open sessions, shown on the sign-in card
 * or on a machine's connect card.
 */
export const BrowserNoticeBody = Type.Object(
  {
    place: Type.Union([Type.Literal('sign-in'), Type.Literal('connect')]),
    missing: Type.Array(SessionFeature, { minItems: 1, maxItems: 2 }),
  },
  { additionalProperties: false },
);

export type BrowserNoticeBody = Static<typeof BrowserNoticeBody>;

export const BillingPlanBody = Type.Object({ plan: PaidPlan }, { additionalProperties: false });

export const BillingPoolsBody = Type.Object(
  { extraQuarters: Type.Integer({ minimum: 0, maximum: MAX_EXTRA_QUARTERS }) },
  { additionalProperties: false },
);

export const BillingMachinesBody = Type.Object(
  { extraMachines: Type.Integer({ minimum: 0, maximum: MAX_EXTRA_MACHINES }) },
  { additionalProperties: false },
);

/** The account joins the box room waitlist for this much room. */
export const BillingWaitlistBody = Type.Object(
  { quarters: WaitedQuarters },
  { additionalProperties: false },
);

/**
 * A website visitor's address for the waitlist, and what it waits for: Ultra's
 * pool or a Mini box. Sent as a form, which carries strings alone, so the
 * request stays a CORS simple one.
 */
export const WaitlistJoinBody = Type.Object(
  { address: Text(1, 320), room: Type.Union([Type.Literal('ultra'), Type.Literal('mini')]) },
  { additionalProperties: false },
);

/** Room the waitlist is joined for by name, as the website and the app's address name it. */
export type WaitlistRoom = Static<typeof WaitlistJoinBody>['room'];

/**
 * The app's query parameter that opens Settings, Billing once signed in
 * (`/?billing`): where the waitlist's email sends a place whose room is held.
 */
export const APP_BILLING_PARAMETER = 'billing';

/** What each named room waits for, in quarter pools. */
export const WAITLIST_ROOM_QUARTERS: Readonly<Record<WaitlistRoom, WaitedQuarters>> = {
  ultra: 4,
  mini: 1,
};

/** The code mailed to a visitor's address, which puts it on the waitlist. */
export const WaitlistConfirmBody = Type.Object(
  { address: Text(1, 320), code: Type.String({ pattern: '^[0-9]{6}$' }) },
  { additionalProperties: false },
);

/** A Paddle page to open: a checkout, or the customer portal. */
export const BillingUrlResponse = Type.Object(
  { url: Type.String({ pattern: '^https://[^\\s]{1,2040}$' }) },
  { additionalProperties: false },
);

export type BillingUrlResponse = Static<typeof BillingUrlResponse>;

/** The client-side token Paddle.js on the website's checkout page initializes with. */
export const PaddleClientResponse = Type.Object(
  { clientToken: Type.String({ pattern: '^(test|live)_[A-Za-z0-9]{27}$' }) },
  { additionalProperties: false },
);

export type PaddleClientResponse = Static<typeof PaddleClientResponse>;

/**
 * Box room on sale, in quarter pools, counted up to a whole pool: 4 while
 * Ultra's pool can still be sold, fewer while only Mini boxes' room can, 0
 * while none can.
 */
const OfferedRoom = Type.Integer({ minimum: 0, maximum: PLAN_QUARTER_POOLS.ultra });

/**
 * What the visitor asking is offered: where Paddle places them, by their
 * address, and the currency its checkout bills them in there, so a price is
 * shown as they would pay it, and the box room on sale. Country and currency
 * are both null for an address Paddle cannot place.
 */
export const BillingOfferResponse = Type.Union([
  Type.Object(
    {
      country: Type.String({ pattern: '^[A-Z]{2}$' }),
      currency: Type.String({ pattern: '^[A-Z]{3}$' }),
      room: OfferedRoom,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { country: Type.Null(), currency: Type.Null(), room: OfferedRoom },
    { additionalProperties: false },
  ),
]);

export type BillingOfferResponse = Static<typeof BillingOfferResponse>;

/**
 * A box's size. A pool is one Standard; a Mini is a quarter of a pool, a Small
 * half and a Large two. The box host sells nothing else and holds the same table.
 */
export const BoxSize = Type.Union([
  Type.Literal('mini'),
  Type.Literal('small'),
  Type.Literal('standard'),
  Type.Literal('large'),
]);

export type BoxSize = Static<typeof BoxSize>;

/** Sizes from smallest to largest: a snapshot restores into its own size or a larger one. */
export const BOX_SIZE_ORDER: readonly BoxSize[] = ['mini', 'small', 'standard', 'large'];

/** Quarter pools each size takes, the unit pool capacity is counted in. */
export const BOX_SIZE_QUARTER_POOLS: Readonly<Record<BoxSize, number>> = {
  mini: 1,
  small: 2,
  standard: 4,
  large: 8,
};

/** Each size's vCPUs (half of each guaranteed, the rest when the host has room), memory and disk. */
export const BOX_SIZE_SPECS: Readonly<
  Record<BoxSize, { readonly vcpus: number; readonly memoryGiB: number; readonly diskGiB: number }>
> = {
  mini: { vcpus: 1, memoryGiB: 2, diskGiB: 15 },
  small: { vcpus: 2, memoryGiB: 4, diskGiB: 30 },
  standard: { vcpus: 4, memoryGiB: 8, diskGiB: 60 },
  large: { vcpus: 8, memoryGiB: 16, diskGiB: 120 },
};

/** A box host's id, as `box_hosts` holds it: 1-32 lowercase letters, digits and `-`. */
export const BoxHostId = Type.String({ pattern: '^[a-z0-9][a-z0-9-]{0,31}$' });

/** Most box hosts one box can be placed among, and so link requests one create carries. */
export const MAX_BOX_HOSTS = 64;

/**
 * A box host a new box may be placed on: its own ML-KEM-1024 box-link key and
 * the box-host authority's ML-DSA-87 certificate of it. The browser seals a
 * link request to the key only once the certificate verifies against the
 * authority its build pins; the server that serves the two cannot forge it.
 */
export const BoxHostLink = Type.Object(
  {
    id: BoxHostId,
    linkKey: Base64Url(1_568),
    linkKeySignature: Base64Url(4_627),
  },
  { additionalProperties: false },
);

export type BoxHostLink = Static<typeof BoxHostLink>;

export const BoxHostsResponse = Type.Object(
  { hosts: Type.Array(BoxHostLink, { maxItems: MAX_BOX_HOSTS }) },
  { additionalProperties: false },
);

export type BoxHostsResponse = Static<typeof BoxHostsResponse>;

/** The browser's link request to one host: ML-KEM-1024 to that host's certified key. */
export const BoxLinkRequestBody = Type.Object(
  { hostId: BoxHostId, ciphertext: Base64Url(1_568) },
  { additionalProperties: false },
);

export const BoxCreatedResponse = Type.Object(
  {
    // The name the box was asked for, as the box host knows it; not an encoding.
    boxId: Text(1),
    /** The host that made the box, whose link request the sealed code answers. */
    hostId: BoxHostId,
    /**
     * The code the new box's daemon emitted, sealed by the box host to the
     * browser's link request: the host's 32-byte nonce, then 1 to 256 bytes
     * and a 16-byte tag, unpadded base64url, which only that browser opens. It
     * must be approved with the account password before the box finishes
     * linking and appears as a device.
     */
    sealedLinkCode: Type.String({ pattern: '^[A-Za-z0-9_-]{66,406}$' }),
  },
  { additionalProperties: false },
);

export type BoxCreatedResponse = Static<typeof BoxCreatedResponse>;

/** Snapshots one quarter pool includes: a count and the bytes their stored streams may sum to. */
export const SNAPSHOTS_PER_QUARTER_POOL = 2;
export const SNAPSHOT_BYTES_PER_QUARTER_POOL = 5_000_000_000;

/** A snapshot id, minted by the server as the box host's instance name requires. */
export const SNAPSHOT_ID_PATTERN = '^[a-z0-9]{8,40}$';

/**
 * A snapshot's name: 1 to 48 letters, digits, spaces, `.`, `_` or `-`, not
 * starting or ending with a space. Unique per account.
 */
export const SnapshotName = Type.String({
  pattern: '^[A-Za-z0-9._-](?:[A-Za-z0-9 ._-]{0,46}[A-Za-z0-9._-])?$',
});

export const BoxSnapshot = Type.Object(
  {
    id: Type.String({ pattern: SNAPSHOT_ID_PATTERN }),
    name: SnapshotName,
    /** The size of the box it was taken from: it restores into that size or larger. */
    size: BoxSize,
    /** Its stored stream's length, measured at save and counted against the allowance. */
    bytes: Timestamp,
    /** The id of the box it was taken from: its name when it was made. */
    sourceBox: Text(1, 63),
    createdAt: Timestamp,
    /** Whether the box host has copied it off the host yet. */
    stored: Type.Boolean(),
    /** A box's disk saved for a data transfer: outside the allowance, and kept until `expiresAt`. */
    final: Type.Boolean(),
    /** When it is deleted, unless its owner's data is held; null while it is kept. */
    expiresAt: Type.Union([Timestamp, Type.Null()]),
  },
  { additionalProperties: false },
);

export type BoxSnapshot = Static<typeof BoxSnapshot>;

/** What the account may still save: `null` limits mean an operator account, unlimited. */
export const SnapshotAllowance = Type.Object(
  {
    count: Type.Union([Timestamp, Type.Null()]),
    bytes: Type.Union([Timestamp, Type.Null()]),
    usedCount: Timestamp,
    usedBytes: Timestamp,
  },
  { additionalProperties: false },
);

export type SnapshotAllowance = Static<typeof SnapshotAllowance>;

/**
 * One of the account's boxes, which a snapshot can be saved from: the device
 * it appears as, and the id its snapshots name as their source.
 */
export const SnapshotSourceBox = Type.Object(
  { deviceId: Id, boxId: Text(1, 63) },
  { additionalProperties: false },
);

export const SnapshotListResponse = Type.Object(
  {
    snapshots: Type.Array(BoxSnapshot),
    allowance: SnapshotAllowance,
    /** The account's boxes, by the device each one appears as. */
    boxes: Type.Array(SnapshotSourceBox),
  },
  { additionalProperties: false },
);

export type SnapshotListResponse = Static<typeof SnapshotListResponse>;

/** One box disk or snapshot prepared as a compressed disk image for its owner to download. */
export const DataExportItem = Type.Object(
  {
    exportId: Type.String({ pattern: '^[a-z0-9]{8,40}$' }),
    snapshotId: Type.String({ pattern: SNAPSHOT_ID_PATTERN }),
    name: SnapshotName,
    /** `retrying` is one whose last preparation failed; the server starts it again. */
    state: Type.Union([Type.Literal('preparing'), Type.Literal('retrying'), Type.Literal('ready')]),
    /** The file's length once it is ready. */
    bytes: Type.Union([Timestamp, Type.Null()]),
  },
  { additionalProperties: false },
);

export type DataExportItem = Static<typeof DataExportItem>;

/**
 * An account's transfer of its data elsewhere (the EU Data Act's switching).
 * Every date is null while no transfer is open.
 */
export const DataRequestStatus = Type.Object(
  {
    requestedAt: Type.Union([Timestamp, Type.Null()]),
    /** When the transitional period ends: its deadline, or when the owner said they had everything. */
    transitionEndsAt: Type.Union([Timestamp, Type.Null()]),
    /** Whether the owner has used their one extension. */
    transitionExtended: Type.Boolean(),
    /** Why an operator found 30 days technically infeasible, when one did. */
    infeasibleReason: Type.Union([Text(1, 2000), Type.Null()]),
    /** When the retrieval period ends; set once the transition has. */
    retrievalEndsAt: Type.Union([Timestamp, Type.Null()]),
    /** When the owner said they had everything, which ended the transition and the plan. */
    completedAt: Type.Union([Timestamp, Type.Null()]),
    items: Type.Array(DataExportItem),
  },
  { additionalProperties: false },
);

export type DataRequestStatus = Static<typeof DataRequestStatus>;

/** The owner's one extension of the transition, to a later date of their choosing. */
export const DataRequestExtendBody = Type.Object(
  { until: Timestamp },
  { additionalProperties: false },
);

export type DataRequestExtendBody = Static<typeof DataRequestExtendBody>;

/** A short-lived link that downloads one ready export, whole or by byte range. */
export const DataExportTicketResponse = Type.Object(
  { url: Text(1, 2000) },
  { additionalProperties: false },
);

export type DataExportTicketResponse = Static<typeof DataExportTicketResponse>;

/**
 * Everything the account holds besides box disks and the secret profiles its
 * browser keeps sealed, as the `account.json` of an export.
 */
export const AccountExport = Type.Object(
  {
    account: Type.Object({
      username: Text(1, 320),
      createdAt: Timestamp,
      lastSignInAt: Timestamp,
      performanceReports: Type.Boolean(),
    }),
    machines: Type.Array(
      Type.Object({
        name: Text(1, 255),
        platform: Text(0, 64),
        version: Type.Union([Text(0, 64), Type.Null()]),
        lastSeen: Type.Union([Timestamp, Type.Null()]),
        hostedBox: Type.Union([Text(1, 63), Type.Null()]),
      }),
    ),
    boxes: Type.Array(Type.Object({ id: Text(1, 63), size: Text(1, 16), createdAt: Timestamp })),
    snapshots: Type.Array(
      Type.Object({
        id: Type.String({ pattern: SNAPSHOT_ID_PATTERN }),
        name: SnapshotName,
        size: Text(0, 16),
        bytes: Timestamp,
        createdAt: Timestamp,
        final: Type.Boolean(),
      }),
    ),
    keyboardSettings: Type.Union([Text(0, 100_000), Type.Null()]),
    plan: Type.Union([
      Type.Object({
        plan: Text(1, 16),
        status: Text(1, 16),
        currency: Type.String({ pattern: '^[A-Z]{3}$' }),
        extraMachines: Type.Integer({ minimum: 0, maximum: MAX_EXTRA_MACHINES }),
        extraQuarters: Type.Integer({ minimum: 0, maximum: MAX_EXTRA_QUARTERS }),
        firstBilledAt: Type.Union([Timestamp, Type.Null()]),
        periodEndsAt: Type.Union([Timestamp, Type.Null()]),
        endedAt: Type.Union([Timestamp, Type.Null()]),
      }),
      Type.Null(),
    ]),
    secretProfiles: Type.Array(
      Type.Object({ id: Text(1, 64), createdAt: Timestamp, updatedAt: Timestamp }),
    ),
    invoices: Text(1, 200),
  },
  { additionalProperties: false },
);

export type AccountExport = Static<typeof AccountExport>;

/** A save refused because the snapshot is larger than the room the account has left. */
export const SnapshotTooLargeResponse = Type.Object(
  { error: Type.Literal('snapshot_too_large'), bytes: Timestamp, allowedBytes: Timestamp },
  { additionalProperties: false },
);

export type SnapshotTooLargeResponse = Static<typeof SnapshotTooLargeResponse>;

/** A secret profile id, minted by the browser: it is sealed into the profile's associated data. */
export const SECRET_PROFILE_ID_PATTERN = '^[0-9a-f]{32}$';
/** How many secret profiles one account keeps. */
export const MAX_SECRET_PROFILES = 50;
/**
 * The highest compare-and-set count the secrets keep: a profile's, a
 * connection's or the secrets index's version, and a box's delivery revision.
 * A resource bound. The index's version is also the epoch a delivery's
 * signature carries.
 */
export const MAX_SECRET_REVISION = 4_294_967_295;
/**
 * The most the sealed secrets index may take: an entry for every box, profile
 * and connection an account can hold and every removed box it remembers,
 * AES-GCM.
 */
export const SECRETS_INDEX_CIPHERTEXT_MAX_BYTES = 262_144;
/** The most one sealed profile may take: its name and entries, AES-GCM, with room to spare. */
export const SECRET_PROFILE_CIPHERTEXT_MAX_BYTES = 24_576;
/**
 * A delivery is the ML-KEM ciphertext (1,568 bytes), at most 16 KiB of
 * plaintext (the box's environment and its connections) and a 16-byte tag
 * (`merkur-e2e`'s `secret_delivery`).
 */
export const SECRET_DELIVERY_MIN_BYTES = 1_568 + 16;
export const SECRET_DELIVERY_MAX_BYTES = 1_568 + 16_384 + 16;

const SecretProfileId = Type.String({ pattern: SECRET_PROFILE_ID_PATTERN });
const SecretVersion = Type.Integer({ minimum: 1, maximum: MAX_SECRET_REVISION });
const SecretRevisionOrNone = Type.Integer({ minimum: 0, maximum: MAX_SECRET_REVISION });
/** A daemon's delivery challenge, 32 bytes (`merkur-e2e`'s `SECRET_DELIVERY_CHALLENGE_BYTES`). */
const SecretDeliveryChallenge = Base64Url(32);

/** Base64url whose decoded length the service checks exactly; the pattern bounds the text. */
function Base64UrlUpTo(minBytes: number, maxBytes: number) {
  return Type.String({
    pattern: `^[A-Za-z0-9_-]{${Math.ceil((minBytes * 4) / 3)},${Math.ceil((maxBytes * 4) / 3)}}$`,
  });
}

/** One secret profile as the server keeps it: ciphertext only. */
export const SecretProfileRecord = Type.Object(
  {
    id: SecretProfileId,
    version: SecretVersion,
    nonce: Base64Url(12),
    ciphertext: Base64UrlUpTo(16, SECRET_PROFILE_CIPHERTEXT_MAX_BYTES),
    updatedAt: Timestamp,
  },
  { additionalProperties: false },
);

export type SecretProfileRecord = Static<typeof SecretProfileRecord>;

/** A daemon's delivery key and its identity's two signatures over it. */
export const SecretDeliveryKey = Type.Object(
  {
    publicKey: Base64Url(1_568),
    signature: Base64Url(4_627),
    p256Signature: Base64Url(64),
  },
  { additionalProperties: false },
);

export type SecretDeliveryKey = Static<typeof SecretDeliveryKey>;

/**
 * A box a profile can be delivered to, with what the browser verifies before
 * sealing to it: the identity its user root bound, and the key that identity
 * announced. `deliveryKey` and `challenge` are null until the box's daemon has
 * announced them. Which profile a box receives is not here: it is sealed in
 * the profiles, and whether it is one of the account's boxes at all is sealed
 * in the secrets index.
 */
export const SecretBox = Type.Object(
  {
    deviceId: Id,
    name: Text(1, 64),
    identityPublicKey: MlDsaPublicKey,
    identityP256PublicKey: Base64Url(65),
    /** The root-signed daemon binding, as the daemon's link stored it (JSON). */
    daemonBinding: Text(1, 16_384),
    deliveryKey: Type.Union([SecretDeliveryKey, Type.Null()]),
    /** The challenge its daemon holds now: the next delivery is sealed under it. */
    challenge: Type.Union([SecretDeliveryChallenge, Type.Null()]),
    /** The revision of the latest delivery sealed to it; 0 for none. */
    deliveryRevision: SecretRevisionOrNone,
    /** The challenge that delivery was sealed under; null for none. */
    deliveryChallenge: Type.Union([SecretDeliveryChallenge, Type.Null()]),
    /** The revision its shells hold, as its daemon reported; 0 for none. */
    appliedRevision: SecretRevisionOrNone,
    /** Whether its daemon refused the latest delivery it was sent. */
    deliveryRefused: Type.Boolean(),
    /**
     * Whether its daemon refused a delivery the requesting browser's delegation
     * signed under the challenge it holds now: that browser does not seal it
     * again.
     */
    refusedHere: Type.Boolean(),
  },
  { additionalProperties: false },
);

export type SecretBox = Static<typeof SecretBox>;

/**
 * The account's secrets index, sealed in the browser under the account's
 * vault key: each box a browser of the account linked, with its identity's
 * commitment, and the version of every profile and connection record. A
 * browser seals a delivery only to a box on it, only from records it names,
 * and its version is the epoch every delivery carries.
 */
export const SealedSecretsIndex = Type.Object(
  {
    version: SecretVersion,
    nonce: Base64Url(12),
    ciphertext: Base64UrlUpTo(16, SECRETS_INDEX_CIPHERTEXT_MAX_BYTES),
  },
  { additionalProperties: false },
);

export type SealedSecretsIndex = Static<typeof SealedSecretsIndex>;

/** The index as the server keeps it: null until a browser of the account first writes it. */
const StoredSecretsIndex = Type.Union([SealedSecretsIndex, Type.Null()]);

/**
 * The index as a browser writes it: its sealed next version, with the
 * browser's delegation certificate (serialized) and its delegate's signature
 * over it, which the server checks against the browser that sends it. An
 * access token alone cannot replace the index every browser reads.
 */
export const SignedSecretsIndex = Type.Object(
  {
    version: SecretVersion,
    nonce: Base64Url(12),
    ciphertext: Base64UrlUpTo(16, SECRETS_INDEX_CIPHERTEXT_MAX_BYTES),
    certificate: Text(1, 16_384),
    signature: Base64Url(4_627),
  },
  { additionalProperties: false },
);

export type SignedSecretsIndex = Static<typeof SignedSecretsIndex>;

export const SecretProfileListResponse = Type.Object(
  {
    profiles: Type.Array(SecretProfileRecord),
    boxes: Type.Array(SecretBox),
    index: StoredSecretsIndex,
  },
  { additionalProperties: false },
);

export type SecretProfileListResponse = Static<typeof SecretProfileListResponse>;

/**
 * One box's environment, sealed in the browser to that box under `challenge`,
 * with what the box checks before it opens it: the sealing browser's
 * delegation certificate (serialized) and its delegate's signature over this
 * delivery. `revision` is the box's next delivery revision, the
 * compare-and-set that keeps two browsers from overwriting each other unseen.
 * `epoch` is the secrets index version the delivery was composed from, which
 * the signature covers and the daemon never lets go back.
 */
export const SecretDelivery = Type.Object(
  {
    deviceId: Id,
    revision: SecretVersion,
    challenge: SecretDeliveryChallenge,
    epoch: SecretVersion,
    sealed: Base64UrlUpTo(SECRET_DELIVERY_MIN_BYTES, SECRET_DELIVERY_MAX_BYTES),
    certificate: Text(1, 16_384),
    signature: Base64Url(4_627),
  },
  { additionalProperties: false },
);

export type SecretDelivery = Static<typeof SecretDelivery>;

const SecretDeliveries = Type.Array(SecretDelivery, { maxItems: 200 });

/** A new profile, with the secrets index's next version that names it. */
export const SecretProfileCreateBody = Type.Object(
  {
    id: SecretProfileId,
    nonce: Base64Url(12),
    ciphertext: Base64UrlUpTo(16, SECRET_PROFILE_CIPHERTEXT_MAX_BYTES),
    index: SignedSecretsIndex,
  },
  { additionalProperties: false },
);

/** One profile's next version, sealed. */
export const SecretProfileVersion = Type.Object(
  {
    id: SecretProfileId,
    version: SecretVersion,
    nonce: Base64Url(12),
    ciphertext: Base64UrlUpTo(16, SECRET_PROFILE_CIPHERTEXT_MAX_BYTES),
  },
  { additionalProperties: false },
);

/**
 * One write, all or nothing: the next version of each profile it changes (two
 * when a box moves from one to another), the secrets index's next version,
 * which every write that changes a profile or a box on it carries, and a
 * delivery for each box whose environment changes. A write of deliveries
 * alone (sealing a box that was waiting) carries no index.
 */
export const SecretProfileWriteBody = Type.Object(
  {
    profiles: Type.Array(SecretProfileVersion, { maxItems: 2 }),
    index: Type.Union([SignedSecretsIndex, Type.Null()]),
    deliveries: SecretDeliveries,
  },
  { additionalProperties: false },
);

/**
 * Deleting a profile clears it from every box that receives it, an empty
 * delivery each, and drops it from the secrets index.
 */
export const SecretProfileDeleteBody = Type.Object(
  { index: SignedSecretsIndex, deliveries: SecretDeliveries },
  { additionalProperties: false },
);

/** An AI subscription a connection signs in to. */
export const ConnectionProvider = Type.Union([Type.Literal('claude'), Type.Literal('codex')]);

export type ConnectionProvider = Static<typeof ConnectionProvider>;

/** What a connector job does: a first sign-in, or a renewal with the stored refresh token. */
export const ConnectorJobKind = Type.Union([Type.Literal('sign-in'), Type.Literal('renew')]);

export type ConnectorJobKind = Static<typeof ConnectorJobKind>;

/** A connection id, minted by the browser: it is sealed into the record's associated data. */
export const CONNECTION_ID_PATTERN = '^[0-9a-f]{32}$';
/** A connector job id, minted by the server: the box host names the job's container after it. */
export const CONNECTOR_JOB_ID_PATTERN = '^[0-9a-f]{32}$';
/** How many connections one account keeps, active or not. */
export const MAX_CONNECTIONS = 16;
/** The most one sealed connection record may take: its renewable material, AES-GCM. */
export const CONNECTION_CIPHERTEXT_MAX_BYTES = 16_384 + 16;
/** One sealed connector channel message: 1 to 16 KiB of plaintext and a 16-byte tag. */
export const CONNECTOR_MESSAGE_SEALED_MAX_BYTES = 16_384 + 16;
/** Messages one poll can return; a job sends a handful. */
export const MAX_CONNECTOR_MESSAGES = 64;
/** The longest a poll for a connector job's messages waits on the box host, in seconds. */
export const CONNECTOR_POLL_WAIT_MAX_SECONDS = 25;

const ConnectionId = Type.String({ pattern: CONNECTION_ID_PATTERN });
const ConnectorJobId = Type.String({ pattern: CONNECTOR_JOB_ID_PATTERN });
const ConnectionLabel = Text(1, 64);
const ConnectionCiphertext = Base64UrlUpTo(16, CONNECTION_CIPHERTEXT_MAX_BYTES);
const ConnectorSealed = Base64UrlUpTo(17, CONNECTOR_MESSAGE_SEALED_MAX_BYTES);

/**
 * One connection as the server keeps it: ciphertext the browser sealed under
 * the account's vault key, and the times the server may know (when to renew,
 * when it expires, and whose renewal lease is running).
 */
export const ConnectionRecord = Type.Object(
  {
    id: ConnectionId,
    provider: ConnectionProvider,
    label: ConnectionLabel,
    version: SecretVersion,
    /** Whether this is the provider's connection the account's boxes are delivered. */
    active: Type.Boolean(),
    renewAt: Timestamp,
    expiresAt: Timestamp,
    /** Until when a browser holds the renewal lease; null when none does. */
    renewingUntil: Type.Union([Timestamp, Type.Null()]),
    createdAt: Timestamp,
    nonce: Base64Url(12),
    ciphertext: ConnectionCiphertext,
  },
  { additionalProperties: false },
);

export type ConnectionRecord = Static<typeof ConnectionRecord>;

export const ConnectionsResponse = Type.Object(
  {
    /**
     * Whether the account may make connections: it holds box pools, or is an
     * operator account. One that may not still lists, and can drop, those it
     * keeps.
     */
    available: Type.Boolean(),
    connections: Type.Array(ConnectionRecord, { maxItems: MAX_CONNECTIONS }),
    /** The secrets index, which names the version of each connection a browser opens. */
    index: StoredSecretsIndex,
  },
  { additionalProperties: false },
);

export type ConnectionsResponse = Static<typeof ConnectionsResponse>;

/**
 * A new connection, which becomes its provider's active one, with the
 * deliveries that bring it to the account's boxes, written in one step.
 */
export const ConnectionCreateBody = Type.Object(
  {
    id: ConnectionId,
    provider: ConnectionProvider,
    label: ConnectionLabel,
    nonce: Base64Url(12),
    ciphertext: ConnectionCiphertext,
    renewAt: Timestamp,
    expiresAt: Timestamp,
    index: SignedSecretsIndex,
    deliveries: SecretDeliveries,
  },
  { additionalProperties: false },
);

/**
 * A connection's next version (the one it replaces plus one, as sealed into
 * the record), with the secrets index's next version and the deliveries that
 * carry it to the boxes.
 */
export const ConnectionUpdateBody = Type.Object(
  {
    version: SecretVersion,
    nonce: Base64Url(12),
    ciphertext: ConnectionCiphertext,
    renewAt: Timestamp,
    expiresAt: Timestamp,
    index: SignedSecretsIndex,
    deliveries: SecretDeliveries,
  },
  { additionalProperties: false },
);

/** Taking the renewal lease on the connection's current version. */
export const ConnectionLeaseBody = Type.Object(
  { version: SecretVersion },
  { additionalProperties: false },
);

export const ConnectionLeaseResponse = Type.Object(
  { renewingUntil: Timestamp },
  { additionalProperties: false },
);

export type ConnectionLeaseResponse = Static<typeof ConnectionLeaseResponse>;

/**
 * Deleting a connection clears it from every box that has it, a delivery
 * each, and drops it from the secrets index.
 */
export const ConnectionDeleteBody = Type.Object(
  { index: SignedSecretsIndex, deliveries: SecretDeliveries },
  { additionalProperties: false },
);

export const ConnectorJobReserveBody = Type.Object(
  { provider: ConnectionProvider, kind: ConnectorJobKind },
  { additionalProperties: false },
);

/** The job the server recorded, and the box host whose certified key the browser seals to. */
export const ConnectorJobReservedResponse = Type.Object(
  { jobId: ConnectorJobId, hostId: BoxHostId },
  { additionalProperties: false },
);

export type ConnectorJobReservedResponse = Static<typeof ConnectorJobReservedResponse>;

/** The browser's ML-KEM-1024 encapsulation to the host's certified link key. */
export const ConnectorJobStartBody = Type.Object(
  { ciphertext: Base64Url(1_568) },
  { additionalProperties: false },
);

/**
 * The box host's fresh contribution to the job's channel, sent in the clear:
 * the browser binds its channel to it before it seals or opens anything.
 */
export const ConnectorJobStartedResponse = Type.Object(
  { hostNonce: Base64Url(32) },
  { additionalProperties: false },
);

export type ConnectorJobStartedResponse = Static<typeof ConnectorJobStartedResponse>;

/** One browser-to-host message, sealed in the browser; the server relays it unread. */
export const ConnectorJobMessageBody = Type.Object(
  { sealed: ConnectorSealed },
  { additionalProperties: false },
);

/** One host-to-browser message, sealed on the box host, by its place in the job. */
export const ConnectorJobMessage = Type.Object(
  { index: Timestamp, sealed: ConnectorSealed },
  { additionalProperties: false },
);

/**
 * The host's messages after the index the browser asked from; `done` once the
 * job sent its credential or its failure and the host destroyed its container.
 */
export const ConnectorJobMessagesResponse = Type.Object(
  {
    messages: Type.Array(ConnectorJobMessage, { maxItems: MAX_CONNECTOR_MESSAGES }),
    done: Type.Boolean(),
  },
  { additionalProperties: false },
);

export type ConnectorJobMessagesResponse = Static<typeof ConnectorJobMessagesResponse>;

// The release every daemon of this server runs: a `vX.Y.Z` tag, or `dev` from source. A frozen
// cross-release contract (docs/releases.md, Convergence): its shape never changes.
export const ReleaseResponse = Type.Object(
  {
    release: Type.Union([
      Type.Literal('dev'),
      Type.String({ pattern: '^v(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)$' }),
    ]),
  },
  { additionalProperties: false },
);
