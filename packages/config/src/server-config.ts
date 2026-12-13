import { SESSION_AUTHORIZATION_MAX_LIFETIME_MS } from '@merkur/auth';
import { MAX_STUN_SERVER_CHARS, MAX_STUN_SERVERS } from '@merkur/daemon-control-protocol';
import { Context, Data, Effect, Layer, type LogLevel, Option, Redacted } from 'effect';

import { serverEnvironment } from './server-environment';

const TOKEN_HMAC_SECRET_BYTES = 64;
const TOKEN_HMAC_SECRET_PATTERN = /^[A-Za-z0-9_-]{85}[AQgw]$/;
const EDGE_REGISTRATION_KEY_BYTES = 64;
const EDGE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MAX_SESSION_TOKEN_TTL_MS = SESSION_AUTHORIZATION_MAX_LIFETIME_MS;
export const MIN_SESSION_TOKEN_TTL_MS = 2_000;
const MAX_TRUSTED_PROXY_HOPS = 8;
const DEFAULT_RESEND_API_URL = 'https://api.resend.com';
const AUTH_IDENTITIES = ['username', 'email'] as const;

/**
 * Trace sampling threshold. Spans declared below this level are never sampled,
 * and an unsampled span forces its descendants unsampled too.
 *
 * `Info` is the default because the two highest-volume spans in the server —
 * `redis.operation`, which wraps every Redis command, and the health-route
 * spans, which fire on every platform poll — are declared at `Debug`. Raising
 * the threshold to `Debug` turns them on without a code change, which is what
 * makes them reachable during an incident rather than only after a deploy.
 */

/**
 * Tail sampling. A trace is kept when it contains a failure, when its root is at least this
 * slow, or when it reached a daemon; otherwise it is kept with probability
 * `TRACE_SAMPLE_RATIO`.
 *
 * The ratio defaults to 1 — keep everything — so enabling tail sampling is a deliberate act
 * rather than a silent reduction in what the backend receives. Turn it down when volume
 * warrants; the always-keep rules mean the interesting traces survive whatever it is set to.
 */
const TRACE_LEVELS: readonly LogLevel.LogLevel[] = [
  'All',
  'Fatal',
  'Error',
  'Warn',
  'Info',
  'Debug',
  'Trace',
  'None',
];

/**
 * OTLP export to Axiom. Present only when the whole group is configured; see
 * {@link ServerConfig.telemetry}.
 */
export interface TelemetryConfig {
  /** Axiom API token, sent as `Authorization: Bearer`. */
  readonly axiomToken: Redacted.Redacted<string>;
  /** Dataset receiving traces and logs (`X-Axiom-Dataset`). */
  readonly axiomDataset: string;
  /**
   * Dataset receiving metrics (`X-Axiom-Metrics-Dataset`). Separate from the
   * traces/logs dataset because Axiom's metrics intake uses a different header
   * and accepts only protobuf.
   */
  readonly axiomMetricsDataset: string;
  /**
   * Dataset receiving browser profiling rows (`/v1/ingest/{dataset}`).
   *
   * Deliberately not an OTLP signal. Profiling rows are wide, high-volume and
   * high-cardinality; wrapping each in a span envelope would multiply the bytes
   * and put per-render cardinality into a store that has no eviction path.
   * Axiom's native ingest takes them as plain NDJSON rows instead.
   *
   * Note the free tier allows exactly three datasets. With traces/logs and
   * metrics already taken, this is the third and last.
   */
  readonly axiomPerfDataset: string;
  /** OTLP base URL; `/v1/traces`, `/v1/logs` and `/v1/metrics` are appended. */
  readonly axiomEndpoint: string;
  /** Value of the `deployment.environment.name` resource attribute. */
  readonly environment: string;
}

/**
 * What an account is named by. `username` is any 3-254 character name and
 * sends no mail; `email` accepts only an address, and an account exists only
 * after a code mailed to it came back.
 */
export type AuthIdentity = (typeof AUTH_IDENTITIES)[number];

/** Resend delivery for sign-up codes. Present exactly when identity is `email`. */
export interface EmailDeliveryConfig {
  /** Resend API key, sent as `Authorization: Bearer`. */
  readonly resendApiKey: Redacted.Redacted<string>;
  /** The `from` header, e.g. `Merkur <signin@merkur.sh>`. */
  readonly from: string;
  /** Resend API base URL; `/emails` is appended. */
  readonly resendApiUrl: string;
}

/** The public website, whose `/pay` page opens Paddle's checkout. */
export interface WebsiteConfig {
  /** The website's origin: where checkouts open, and the one origin its CORS answer names. */
  readonly origin: string;
}

/**
 * Rybbit, the website's analytics, for what only the server sees: the product
 * funnel (sign-up, checkout, purchase, first machine, first box) and each
 * account's plan. Every account reaches Rybbit as `userKey`'s HMAC of its id.
 */
export interface RybbitConfig {
  /** Rybbit origin; `/api/track`, `/api/identify` and `/api/sites/…` are appended. */
  readonly host: string;
  /** The website's site, so the funnel continues its page views. */
  readonly siteId: string;
  /** Rybbit API key, sent as `Authorization: Bearer`. */
  readonly apiKey: Redacted.Redacted<string>;
  /** 32-byte HMAC-SHA-256 key for the Rybbit user id. */
  readonly userKey: Redacted.Redacted<Uint8Array>;
}

/** Immutable artifact pin, supplied only at the server composition boundary. */
export const OpaqueWebBuildPin = Context.Reference<string | undefined>('OpaqueWebBuildPin', {
  defaultValue: () => undefined,
});

export interface ServerConfig {
  readonly host: string;
  readonly port: number;
  /**
   * Where the database is, and by scheme how it is reached: `http(s)://` or
   * `libsql://` for the libSQL server production shares between processes,
   * `file:` or `:memory:` for a local one in tests and development.
   */
  readonly dbUrl: string;
  /** Bearer credential for a remote database; unset for a local one. */
  readonly dbAuthToken: Redacted.Redacted<string> | undefined;
  readonly redisUrl: Redacted.Redacted<string>;
  readonly publicOrigin: string;
  /**
   * The public website, or `undefined` for a deployment without one, which
   * then sells nothing: checkouts open on the website's `/pay`.
   */
  readonly website: WebsiteConfig | undefined;
  /** Where the product funnel is reported, or `undefined` to report nothing. */
  readonly rybbit: RybbitConfig | undefined;
  /** Fixed 64-byte HMAC-SHA-512 access-token authority. */
  readonly accessTokenHmacKey: Uint8Array;
  readonly jwtIssuer: string;
  readonly jwtAudience: string;
  readonly tokenHmacSecret: Redacted.Redacted<string>;
  readonly authAllowRegistration: boolean;
  readonly authIdentity: AuthIdentity;
  /**
   * Mail delivery, configured as a group. Required when `authIdentity` is
   * `email` and refused when it is `username`: a username server holding a
   * mail key it never uses is a half-configured deployment, not a spare.
   */
  readonly emailDelivery: EmailDeliveryConfig | undefined;
  /** `merkur-keyd`'s socket: every operation on the server's keys goes through it. */
  readonly keydSocket: string;
  /** The OPAQUE public key pinned into the web build; keyd's key must equal it. */
  readonly opaqueServerPublicKey: string;
  /**
   * Number of reverse proxies that append to `X-Forwarded-For` in front of this
   * server. `0` means the server is reached directly and the header is ignored
   * entirely. Every IP-keyed rate limit is only as trustworthy as this value, so
   * there is deliberately no default: an unset variable fails startup rather
   * than silently choosing between a spoofable limiter and a shared bucket.
   */
  readonly trustedProxyHops: number;
  readonly sessionTokenTtlMs: number;
  /** The VAPID `sub` claim; set exactly when keyd holds a VAPID key. */
  readonly webPushContact: string | undefined;
  /** Distinct fixed HMAC-SHA-512 request-authentication key for every edge id. */
  readonly edgeRegistrationKeys: ReadonlyMap<string, Uint8Array>;
  /**
   * Shared secret the STUN responders verify tickets with. Sized and encoded
   * like an edge registration key so both are generated and rotated the same
   * way, and redacted for the same reason.
   */
  readonly stunTicketKey: Uint8Array;
  /**
   * Shared secret every edge verifies attach tickets with. Without a ticket the
   * edge closes a peer before it reaches the splice registry, so this key is
   * what keeps the relay from being open to anyone who knows its address.
   */
  readonly edgeAttachTicketKey: Uint8Array;
  /** `host:port` vantage points advertised to daemons. */
  readonly stunServers: readonly string[];
  /**
   * The subset of `stunServers` that runs on the box host itself. A box on that
   * host reaches them without crossing its NAT, so they are left out of a box
   * daemon's list: an observer inside the daemon's NAT realm sees its private
   * address and proves nothing about the mapping or the firewall.
   */
  readonly boxHostStunObservers: readonly string[];
  /**
   * Axiom OTLP export, or `undefined` to export nothing. Telemetry is all or
   * nothing: a partially configured group fails startup rather than silently
   * exporting a subset, matching how `TRUSTED_PROXY_HOPS` refuses to guess.
   */
  readonly telemetry: TelemetryConfig | undefined;
  /**
   * Minimum span level that is sampled. Applies whether spans are exported over
   * OTLP or printed to stdout, so the two surfaces never disagree about which
   * spans exist.
   */
  readonly traceLevel: LogLevel.LogLevel;
  /** Share of unremarkable traces kept by tail sampling, 0 to 1. */
  readonly traceSampleRatio: number;
  /** Root-span duration at or above which a trace is always kept. */
  readonly traceSlowThresholdMs: number;
  /**
   * The key every box host's bearer token is derived from (the hosts
   * themselves are rows in `box_hosts`). `undefined` disables box creation
   * entirely, so a deployment without one simply has no `+` rather than a
   * broken one.
   */
  readonly boxHostTokenKey: Uint8Array | undefined;
  /** How long one box host request may take. */
  readonly boxHostTimeoutMs: number;
  /** Paddle Billing, or `undefined` for a deployment that sells nothing. */
  readonly billing: PaddleConfig | undefined;
}

export interface PaddleConfig {
  /** Which Paddle account the key belongs to, read from the key itself. */
  readonly environment: 'sandbox' | 'production';
  readonly apiOrigin: string;
  readonly apiKey: Redacted.Redacted<string>;
  readonly webhookSecret: Redacted.Redacted<string>;
  /** Public: Paddle.js on the website's checkout page initializes with it. */
  readonly clientToken: string;
  readonly prices: {
    readonly pro: string;
    readonly ultra: string;
    readonly machine: string;
    readonly quarter: string;
  };
  /**
   * The page Paddle sends a checkout to: the website's `/pay`, which loads
   * Paddle.js. Never the app's origin, which holds account keys a third-party
   * script must not share a page with.
   */
  readonly checkoutUrl: string;
}

export class ServerConfigError extends Data.TaggedError('ServerConfigError')<{
  readonly field: string;
  readonly message: string;
}> {}

export class ServerConfigService extends Context.Service<ServerConfigService, ServerConfig>()(
  'ServerConfig',
) {}

export const ServerConfigLive = Layer.effect(
  ServerConfigService,
  Effect.gen(function* () {
    const host = yield* serverEnvironment.HOST.config;
    const configuredPort = yield* serverEnvironment.PORT.config;
    const port = yield* validatePort(configuredPort);
    const dbUrl = yield* validateDatabaseUrl(yield* serverEnvironment.DB_URL.config);
    const dbAuthToken = yield* revealOptionalSecret(
      yield* serverEnvironment.DB_AUTH_TOKEN.config,
      'DB_AUTH_TOKEN',
    );
    const redisUrl = yield* validateRedisUrl(
      yield* revealRequiredSecret(yield* serverEnvironment.REDIS_URL.config, 'REDIS_URL'),
    );
    const publicOriginRaw = yield* serverEnvironment.PUBLIC_ORIGIN.config;
    const publicOrigin = yield* parsePublicOrigin(publicOriginRaw);
    const website = yield* buildWebsiteConfig(
      Option.getOrUndefined(yield* serverEnvironment.SITE_ORIGIN.config),
    );
    const rybbit = yield* buildRybbitConfig({
      host: Option.getOrUndefined(yield* serverEnvironment.RYBBIT_HOST.config),
      siteId: Option.getOrUndefined(yield* serverEnvironment.RYBBIT_SITE_ID.config),
      apiKey: yield* revealOptionalSecret(
        yield* serverEnvironment.RYBBIT_API_KEY.config,
        'RYBBIT_API_KEY',
      ),
      userKey: yield* revealOptionalSecret(
        yield* serverEnvironment.RYBBIT_USER_KEY.config,
        'RYBBIT_USER_KEY',
      ),
    });
    const accessTokenHmacKeyRaw = yield* revealRequiredSecret(
      yield* serverEnvironment.ACCESS_TOKEN_HMAC_KEY.config,
      'ACCESS_TOKEN_HMAC_KEY',
    );
    const accessTokenHmacKey = yield* parseAccessTokenHmacKey(accessTokenHmacKeyRaw);
    const jwtIssuer = yield* serverEnvironment.JWT_ISSUER.config;
    const jwtAudience = yield* serverEnvironment.JWT_AUDIENCE.config;
    const tokenHmacSecretRaw = yield* revealRequiredSecret(
      yield* serverEnvironment.TOKEN_HMAC_SECRET.config,
      'TOKEN_HMAC_SECRET',
    );
    const tokenHmacSecret = yield* validateTokenHmacSecret(tokenHmacSecretRaw);
    const authAllowRegistration = yield* serverEnvironment.AUTH_ALLOW_REGISTRATION.config;
    const authIdentity = yield* parseAuthIdentity(yield* serverEnvironment.AUTH_IDENTITY.config);
    const emailDelivery = yield* buildEmailDeliveryConfig(authIdentity, {
      resendApiKey: yield* revealOptionalSecret(
        yield* serverEnvironment.RESEND_API_KEY.config,
        'RESEND_API_KEY',
      ),
      from: Option.getOrUndefined(yield* serverEnvironment.EMAIL_FROM.config),
      resendApiUrl: Option.getOrUndefined(yield* serverEnvironment.RESEND_API_URL.config),
    });
    const keydSocket = yield* serverEnvironment.KEYD_SOCKET.config;
    // The composition boundary provides Docker's immutable artifact pin.
    // Source and standalone builds read the VITE value through Effect Config.
    const opaqueServerPublicKey = yield* parseOpaquePublicKeyPin(
      (yield* OpaqueWebBuildPin) ??
        (yield* serverEnvironment.VITE_MERKUR_OPAQUE_SERVER_PUBLIC_KEY.config),
    );
    const trustedProxyHops = yield* validateTrustedProxyHops(
      yield* serverEnvironment.TRUSTED_PROXY_HOPS.config,
    );
    // Validity window for the ML-DSA-87 session authorization a browser carries to a
    // daemon. Every reconnect requests a fresh token, so this stays short.
    const sessionTokenTtlMsRaw = yield* serverEnvironment.SESSION_TOKEN_TTL_MS.config;
    const sessionTokenTtlMs = yield* validateSessionTokenTtl(sessionTokenTtlMsRaw);
    // Creating a box clones an image, boots it, and waits for its daemon to
    // emit a link code, so the ceiling is much higher than a normal API call.
    const boxHostTimeoutMs = yield* validateBoxHostTimeout(
      yield* serverEnvironment.BOX_HOST_TIMEOUT_MS.config,
    );
    const boxHostTokenKeyRaw = yield* revealOptionalSecret(
      yield* serverEnvironment.BOX_HOST_TOKEN_KEY.config,
      'BOX_HOST_TOKEN_KEY',
    );
    const boxHostTokenKey =
      boxHostTokenKeyRaw === undefined
        ? undefined
        : yield* parseDeploymentKey(boxHostTokenKeyRaw, 'BOX_HOST_TOKEN_KEY');
    const billing = yield* buildPaddleConfig(
      {
        apiKey: yield* revealOptionalSecret(
          yield* serverEnvironment.PADDLE_API_KEY.config,
          'PADDLE_API_KEY',
        ),
        webhookSecret: yield* revealOptionalSecret(
          yield* serverEnvironment.PADDLE_WEBHOOK_SECRET.config,
          'PADDLE_WEBHOOK_SECRET',
        ),
        clientToken: Option.getOrUndefined(yield* serverEnvironment.PADDLE_CLIENT_TOKEN.config),
        pro: Option.getOrUndefined(yield* serverEnvironment.PADDLE_PRICE_PRO.config),
        ultra: Option.getOrUndefined(yield* serverEnvironment.PADDLE_PRICE_ULTRA.config),
        machine: Option.getOrUndefined(yield* serverEnvironment.PADDLE_PRICE_MACHINE.config),
        quarter: Option.getOrUndefined(yield* serverEnvironment.PADDLE_PRICE_QUARTER.config),
      },
      website,
    );
    const webPushContact = yield* validateWebPushContact(
      Option.getOrUndefined(yield* serverEnvironment.WEB_PUSH_CONTACT.config),
    );

    const edgeRegistrationKeysRaw = yield* revealRequiredSecret(
      yield* serverEnvironment.EDGE_REGISTRATION_KEYS_JSON.config,
      'EDGE_REGISTRATION_KEYS_JSON',
    );
    const edgeRegistrationKeys = yield* parseEdgeRegistrationKeys(edgeRegistrationKeysRaw);

    const stunTicketKeyRaw = yield* revealRequiredSecret(
      yield* serverEnvironment.STUN_TICKET_KEY.config,
      'STUN_TICKET_KEY',
    );
    const stunTicketKey = yield* parseDeploymentKey(stunTicketKeyRaw, 'STUN_TICKET_KEY');
    const edgeAttachTicketKeyRaw = yield* revealRequiredSecret(
      yield* serverEnvironment.EDGE_ATTACH_TICKET_KEY.config,
      'EDGE_ATTACH_TICKET_KEY',
    );
    const edgeAttachTicketKey = yield* parseDeploymentKey(
      edgeAttachTicketKeyRaw,
      'EDGE_ATTACH_TICKET_KEY',
    );
    const stunServers = yield* parseStunServers(yield* serverEnvironment.STUN_SERVERS.config);
    const boxHostStunObservers = yield* parseBoxHostStunObservers(
      yield* serverEnvironment.BOX_HOST_STUN_OBSERVERS.config,
      stunServers,
    );

    const axiomToken = yield* revealOptionalSecret(
      yield* serverEnvironment.AXIOM_TOKEN.config,
      'AXIOM_TOKEN',
    );
    const axiomDataset = Option.getOrUndefined(yield* serverEnvironment.AXIOM_DATASET.config);
    const axiomMetricsDataset = Option.getOrUndefined(
      yield* serverEnvironment.AXIOM_METRICS_DATASET.config,
    );
    const axiomPerfDataset = Option.getOrUndefined(
      yield* serverEnvironment.AXIOM_PERF_DATASET.config,
    );
    const axiomEndpoint = yield* serverEnvironment.AXIOM_ENDPOINT.config;
    const telemetryEnvironment = yield* serverEnvironment.TELEMETRY_ENVIRONMENT.config;
    const traceLevel = yield* parseTraceLevel(yield* serverEnvironment.TRACE_LEVEL.config);
    const traceSampleRatio = yield* parseTraceSampleRatio(
      yield* serverEnvironment.TRACE_SAMPLE_RATIO.config,
    );
    const traceSlowThresholdMs = yield* parseTraceSlowThreshold(
      yield* serverEnvironment.TRACE_SLOW_THRESHOLD_MS.config,
    );
    const telemetry = yield* buildTelemetryConfig({
      axiomToken,
      axiomDataset,
      axiomMetricsDataset,
      axiomPerfDataset,
      axiomEndpoint,
      environment: telemetryEnvironment,
    });

    return {
      host,
      port,
      dbUrl,
      dbAuthToken: dbAuthToken === undefined ? undefined : Redacted.make(dbAuthToken),
      redisUrl,
      publicOrigin,
      website,
      rybbit,
      accessTokenHmacKey,
      jwtIssuer,
      jwtAudience,
      tokenHmacSecret: Redacted.make(tokenHmacSecret),
      authAllowRegistration,
      authIdentity,
      emailDelivery,
      keydSocket,
      opaqueServerPublicKey,
      trustedProxyHops,
      stunTicketKey,
      edgeAttachTicketKey,
      stunServers,
      boxHostStunObservers,
      boxHostTokenKey,
      boxHostTimeoutMs,
      billing,
      sessionTokenTtlMs,
      webPushContact,
      edgeRegistrationKeys,
      telemetry,
      traceLevel,
      traceSampleRatio,
      traceSlowThresholdMs,
    } satisfies ServerConfig;
  }),
);

export const loadServerConfig = Effect.gen(function* () {
  return yield* ServerConfigService;
}).pipe(Effect.provide(ServerConfigLive));

/**
 * Telemetry is configured as a group or not at all. Exporting traces while
 * silently dropping metrics — because only one dataset was supplied — is the
 * kind of half-configured state that is discovered weeks later, so a partial
 * group is a startup failure.
 */
function buildTelemetryConfig(fields: {
  readonly axiomToken: string | undefined;
  readonly axiomDataset: string | undefined;
  readonly axiomMetricsDataset: string | undefined;
  readonly axiomPerfDataset: string | undefined;
  readonly axiomEndpoint: string;
  readonly environment: string;
}): Effect.Effect<TelemetryConfig | undefined, ServerConfigError> {
  const group = [
    ['AXIOM_TOKEN', fields.axiomToken],
    ['AXIOM_DATASET', fields.axiomDataset],
    ['AXIOM_METRICS_DATASET', fields.axiomMetricsDataset],
    ['AXIOM_PERF_DATASET', fields.axiomPerfDataset],
  ] as const;

  const missing = group.filter(([, value]) => value === undefined);
  if (missing.length === group.length) {
    return Effect.succeed(undefined);
  }
  const firstMissing = missing[0];
  if (firstMissing !== undefined) {
    return Effect.fail(
      new ServerConfigError({
        field: firstMissing[0],
        message:
          'Axiom telemetry requires AXIOM_TOKEN, AXIOM_DATASET, AXIOM_METRICS_DATASET and AXIOM_PERF_DATASET together',
      }),
    );
  }

  const endpoint = normalizeHttpEndpoint(fields.axiomEndpoint);
  if (endpoint === null) {
    return Effect.fail(
      new ServerConfigError({
        field: 'AXIOM_ENDPOINT',
        message: 'AXIOM_ENDPOINT must be an absolute http(s) origin',
      }),
    );
  }

  const [, token] = group[0];
  const [, dataset] = group[1];
  const [, metricsDataset] = group[2];
  const [, perfDataset] = group[3];
  if (
    token === undefined ||
    dataset === undefined ||
    metricsDataset === undefined ||
    perfDataset === undefined
  ) {
    return Effect.fail(
      new ServerConfigError({
        field: 'AXIOM_TOKEN',
        message: 'Axiom telemetry configuration is incomplete',
      }),
    );
  }

  return Effect.succeed({
    axiomToken: Redacted.make(token),
    axiomDataset: dataset,
    axiomMetricsDataset: metricsDataset,
    axiomPerfDataset: perfDataset,
    axiomEndpoint: endpoint,
    environment: fields.environment,
  });
}

const PADDLE_API_KEY = /^pdl_(sdbx|live)_apikey_[A-Za-z0-9_]+$/;
const PADDLE_CLIENT_TOKEN = /^(test|live)_[A-Za-z0-9]{27}$/;
const PADDLE_PRICE_ID = /^pri_[a-z0-9]{26}$/;
const PADDLE_API_ORIGIN = {
  sandbox: 'https://sandbox-api.paddle.com',
  production: 'https://api.paddle.com',
} as const;

/** The Paddle environment an API key names, or undefined for one that is not a Paddle API key. */
function paddleKeyEnvironment(apiKey: string): PaddleConfig['environment'] | undefined {
  const kind = PADDLE_API_KEY.exec(apiKey)?.[1];
  return kind === undefined ? undefined : kind === 'sdbx' ? 'sandbox' : 'production';
}

/** The API a Paddle API key belongs to, for an operator's script that has only the key. */
export function paddleApiOrigin(apiKey: string): string | undefined {
  const environment = paddleKeyEnvironment(apiKey);
  return environment === undefined ? undefined : PADDLE_API_ORIGIN[environment];
}

/**
 * Paddle Billing, configured as a group or not at all, like telemetry. The
 * environment is the one the API key names, and the client token must name
 * the same one: a sandbox key with a live token would open checkouts the
 * server can never see paid.
 */
function buildPaddleConfig(
  fields: {
    readonly apiKey: string | undefined;
    readonly webhookSecret: string | undefined;
    readonly clientToken: string | undefined;
    readonly pro: string | undefined;
    readonly ultra: string | undefined;
    readonly machine: string | undefined;
    readonly quarter: string | undefined;
  },
  website: WebsiteConfig | undefined,
): Effect.Effect<PaddleConfig | undefined, ServerConfigError> {
  const group = [
    ['PADDLE_API_KEY', fields.apiKey],
    ['PADDLE_WEBHOOK_SECRET', fields.webhookSecret],
    ['PADDLE_CLIENT_TOKEN', fields.clientToken],
    ['PADDLE_PRICE_PRO', fields.pro],
    ['PADDLE_PRICE_ULTRA', fields.ultra],
    ['PADDLE_PRICE_MACHINE', fields.machine],
    ['PADDLE_PRICE_QUARTER', fields.quarter],
  ] as const;
  const missing = group.filter(([, value]) => value === undefined);
  if (missing.length === group.length) return Effect.succeed(undefined);
  const fail = (field: string, message: string) =>
    Effect.fail(new ServerConfigError({ field, message }));
  const { apiKey, webhookSecret, clientToken, pro, ultra, machine, quarter } = fields;
  if (
    apiKey === undefined ||
    webhookSecret === undefined ||
    clientToken === undefined ||
    pro === undefined ||
    ultra === undefined ||
    machine === undefined ||
    quarter === undefined
  ) {
    return fail(
      missing[0]?.[0] ?? 'PADDLE_API_KEY',
      'Billing requires PADDLE_API_KEY, PADDLE_WEBHOOK_SECRET, PADDLE_CLIENT_TOKEN, PADDLE_PRICE_PRO, PADDLE_PRICE_ULTRA, PADDLE_PRICE_MACHINE and PADDLE_PRICE_QUARTER together',
    );
  }
  const environment = paddleKeyEnvironment(apiKey);
  if (environment === undefined) {
    return fail(
      'PADDLE_API_KEY',
      'PADDLE_API_KEY must be a pdl_sdbx_apikey_ or pdl_live_apikey_ key',
    );
  }
  const tokenKind = PADDLE_CLIENT_TOKEN.exec(clientToken)?.[1];
  if (tokenKind === undefined) {
    return fail('PADDLE_CLIENT_TOKEN', 'PADDLE_CLIENT_TOKEN must be a test_ or live_ client token');
  }
  if ((tokenKind === 'test') !== (environment === 'sandbox')) {
    return fail(
      'PADDLE_CLIENT_TOKEN',
      'PADDLE_CLIENT_TOKEN and PADDLE_API_KEY must belong to the same Paddle environment',
    );
  }
  if (webhookSecret.trim() !== webhookSecret || webhookSecret.length < 16) {
    return fail(
      'PADDLE_WEBHOOK_SECRET',
      'PADDLE_WEBHOOK_SECRET must be the destination secret key',
    );
  }
  for (const [field, price] of [
    ['PADDLE_PRICE_PRO', pro],
    ['PADDLE_PRICE_ULTRA', ultra],
    ['PADDLE_PRICE_MACHINE', machine],
    ['PADDLE_PRICE_QUARTER', quarter],
  ] as const) {
    if (!PADDLE_PRICE_ID.test(price)) return fail(field, `${field} must be a Paddle price id`);
  }
  if (new Set([pro, ultra, machine, quarter]).size !== 4) {
    return fail(
      'PADDLE_PRICE_QUARTER',
      'PADDLE_PRICE_PRO, PADDLE_PRICE_ULTRA, PADDLE_PRICE_MACHINE and PADDLE_PRICE_QUARTER must differ',
    );
  }
  if (website === undefined) {
    return fail(
      'SITE_ORIGIN',
      "Billing requires SITE_ORIGIN: checkout opens on the website's /pay",
    );
  }
  return Effect.succeed({
    environment,
    apiOrigin: PADDLE_API_ORIGIN[environment],
    apiKey: Redacted.make(apiKey),
    webhookSecret: Redacted.make(webhookSecret),
    clientToken,
    prices: { pro, ultra, machine, quarter },
    checkoutUrl: `${website.origin}/pay`,
  });
}

function parseAuthIdentity(value: string): Effect.Effect<AuthIdentity, ServerConfigError> {
  const identity = AUTH_IDENTITIES.find((candidate) => candidate === value);
  if (identity !== undefined) return Effect.succeed(identity);
  return Effect.fail(
    new ServerConfigError({
      field: 'AUTH_IDENTITY',
      message: `AUTH_IDENTITY must be one of ${AUTH_IDENTITIES.join(', ')}`,
    }),
  );
}

/**
 * Email identity cannot run without delivery, and username identity must not
 * carry it: either mismatch fails startup rather than surfacing when the first
 * sign-up waits for a code that never comes.
 */
function buildEmailDeliveryConfig(
  identity: AuthIdentity,
  fields: {
    readonly resendApiKey: string | undefined;
    readonly from: string | undefined;
    readonly resendApiUrl: string | undefined;
  },
): Effect.Effect<EmailDeliveryConfig | undefined, ServerConfigError> {
  if (identity === 'username') {
    const present = (
      [
        ['RESEND_API_KEY', fields.resendApiKey],
        ['EMAIL_FROM', fields.from],
        ['RESEND_API_URL', fields.resendApiUrl],
      ] as const
    ).find(([, value]) => value !== undefined);
    if (present === undefined) return Effect.succeed(undefined);
    return Effect.fail(
      new ServerConfigError({
        field: present[0],
        message: `${present[0]} is only valid with AUTH_IDENTITY=email`,
      }),
    );
  }
  const { resendApiKey, from } = fields;
  if (resendApiKey === undefined || from === undefined) {
    return Effect.fail(
      new ServerConfigError({
        field: resendApiKey === undefined ? 'RESEND_API_KEY' : 'EMAIL_FROM',
        message: 'AUTH_IDENTITY=email requires RESEND_API_KEY and EMAIL_FROM',
      }),
    );
  }
  const resendApiUrl = normalizeHttpEndpoint(fields.resendApiUrl ?? DEFAULT_RESEND_API_URL);
  if (resendApiUrl === null) {
    return Effect.fail(
      new ServerConfigError({
        field: 'RESEND_API_URL',
        message: 'RESEND_API_URL must be an absolute http(s) URL',
      }),
    );
  }
  return Effect.succeed({ resendApiKey: Redacted.make(resendApiKey), from, resendApiUrl });
}

/** Trailing slashes are stripped so request paths concatenate cleanly. */
function normalizeHttpEndpoint(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '')
      return null;
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

function revealRequiredSecret(
  secret: Redacted.Redacted<string>,
  field: string,
): Effect.Effect<string, ServerConfigError> {
  const value = Redacted.value(secret);
  return value.length > 0
    ? Effect.succeed(value)
    : Effect.fail(
        new ServerConfigError({
          field,
          message: `${field} must not be empty`,
        }),
      );
}

function revealOptionalSecret(
  secret: Option.Option<Redacted.Redacted<string>>,
  field: string,
): Effect.Effect<string | undefined, ServerConfigError> {
  if (Option.isNone(secret)) {
    return Effect.succeed(undefined);
  }
  return revealRequiredSecret(secret.value, field).pipe(Effect.map((value) => value));
}

function validatePort(value: number): Effect.Effect<number, ServerConfigError> {
  if (Number.isSafeInteger(value) && value >= 1 && value <= 65_535) {
    return Effect.succeed(value);
  }
  return Effect.fail(
    new ServerConfigError({
      field: 'PORT',
      message: 'PORT must be an integer from 1 to 65535',
    }),
  );
}

function validateDatabaseUrl(value: string): Effect.Effect<string, ServerConfigError> {
  return Effect.try({
    try: () => {
      if (value === ':memory:' || (value.startsWith('file:') && value.length > 5)) return value;
      const url = new URL(value);
      if (
        !['http:', 'https:', 'libsql:'].includes(url.protocol) ||
        !url.hostname ||
        url.username ||
        url.password ||
        url.hash
      )
        throw new Error('invalid database URL');
      return value;
    },
    catch: () =>
      new ServerConfigError({
        field: 'DB_URL',
        message:
          'DB_URL must be a local file: URL, :memory:, or an HTTP(S)/libsql URL without credentials or fragments',
      }),
  });
}

function validateRedisUrl(
  value: string,
): Effect.Effect<Redacted.Redacted<string>, ServerConfigError> {
  return Effect.try({
    try: () => {
      const url = new URL(value);
      if (
        !['redis:', 'rediss:'].includes(url.protocol) ||
        !url.hostname ||
        url.search ||
        url.hash ||
        (url.port !== '' &&
          (!Number.isInteger(Number(url.port)) ||
            Number(url.port) < 1 ||
            Number(url.port) > 65_535)) ||
        (url.pathname !== '' && url.pathname !== '/' && !/^\/[0-9]+$/.test(url.pathname))
      )
        throw new Error('invalid Redis URL');
      return Redacted.make(value);
    },
    catch: () =>
      new ServerConfigError({
        field: 'REDIS_URL',
        message:
          'REDIS_URL must be a redis:// or rediss:// URL with a valid port and optional database number',
      }),
  });
}

function validateBoxHostTimeout(timeoutMs: number): Effect.Effect<number, ServerConfigError> {
  return Number.isSafeInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= 2_147_483_647
    ? Effect.succeed(timeoutMs)
    : Effect.fail(
        new ServerConfigError({
          field: 'BOX_HOST_TIMEOUT_MS',
          message: 'BOX_HOST_TIMEOUT_MS must be a positive integer no greater than 2147483647',
        }),
      );
}

/** The website is configured or it is not; when it is, its origin is canonical. */
function buildWebsiteConfig(
  siteOrigin: string | undefined,
): Effect.Effect<WebsiteConfig | undefined, ServerConfigError> {
  if (siteOrigin === undefined) return Effect.succeed(undefined);
  return parsePublicOrigin(siteOrigin).pipe(
    Effect.map((origin) => ({ origin })),
    Effect.mapError(
      () =>
        new ServerConfigError({
          field: 'SITE_ORIGIN',
          message:
            'SITE_ORIGIN must be a canonical HTTP(S) origin without credentials, path, query, fragment, or trailing slash',
        }),
    ),
  );
}

const RYBBIT_USER_KEY_BYTES = 32;
const RYBBIT_SITE_NUMBER = /^[1-9][0-9]{0,9}$/;

/**
 * Rybbit is configured as a group of four or not at all: a funnel that counts
 * sign-ups but cannot name the account, or names it without a key, is refused.
 */
function buildRybbitConfig(fields: {
  readonly host: string | undefined;
  readonly siteId: string | undefined;
  readonly apiKey: string | undefined;
  readonly userKey: string | undefined;
}): Effect.Effect<RybbitConfig | undefined, ServerConfigError> {
  const { host, siteId, apiKey, userKey } = fields;
  if (host !== undefined && siteId !== undefined && apiKey !== undefined && userKey !== undefined) {
    return Effect.gen(function* () {
      const origin = yield* parsePublicOrigin(host).pipe(
        Effect.mapError(
          () =>
            new ServerConfigError({
              field: 'RYBBIT_HOST',
              message:
                'RYBBIT_HOST must be a canonical HTTP(S) origin without credentials, path, query, fragment, or trailing slash',
            }),
        ),
      );
      if (!RYBBIT_SITE_NUMBER.test(siteId)) {
        return yield* new ServerConfigError({
          field: 'RYBBIT_SITE_ID',
          message: "RYBBIT_SITE_ID must be the site's number, which Rybbit's user API takes",
        });
      }
      const key = Buffer.from(userKey, 'base64url');
      if (key.byteLength !== RYBBIT_USER_KEY_BYTES || key.toString('base64url') !== userKey) {
        return yield* new ServerConfigError({
          field: 'RYBBIT_USER_KEY',
          message: 'RYBBIT_USER_KEY must be canonical base64url for exactly 32 random bytes',
        });
      }
      return {
        host: origin,
        siteId,
        apiKey: Redacted.make(apiKey),
        userKey: Redacted.make(new Uint8Array(key)),
      };
    });
  }
  const group = [
    ['RYBBIT_HOST', host],
    ['RYBBIT_SITE_ID', siteId],
    ['RYBBIT_API_KEY', apiKey],
    ['RYBBIT_USER_KEY', userKey],
  ] as const;
  const missing = group.find(([, value]) => value === undefined);
  if (missing === undefined || group.every(([, value]) => value === undefined)) {
    return Effect.succeed(undefined);
  }
  return Effect.fail(
    new ServerConfigError({
      field: missing[0],
      message:
        'RYBBIT_HOST, RYBBIT_SITE_ID, RYBBIT_API_KEY and RYBBIT_USER_KEY must be configured together',
    }),
  );
}

/** A `mailto:` address or an HTTPS URL; whether keyd holds the key it goes with is checked at startup. */
function validateWebPushContact(
  contact: string | undefined,
): Effect.Effect<string | undefined, ServerConfigError> {
  if (contact === undefined) return Effect.succeed(undefined);
  return Effect.try({
    try: () => {
      const url = new URL(contact);
      if (url.protocol === 'mailto:') {
        if (!url.pathname.includes('@') || url.search || url.hash)
          throw new Error('invalid contact');
      } else if (
        url.protocol !== 'https:' ||
        !url.hostname ||
        url.username ||
        url.password ||
        url.hash
      )
        throw new Error('invalid contact');
      return contact;
    },
    catch: () =>
      new ServerConfigError({
        field: 'WEB_PUSH_CONTACT',
        message: 'WEB_PUSH_CONTACT must be a mailto: address or an HTTPS URL',
      }),
  });
}

function validStunEndpoint(value: string): boolean {
  try {
    const url = new URL(`http://${value}`);
    return (
      url.hostname !== '' &&
      !url.username &&
      !url.password &&
      url.pathname === '/' &&
      !url.search &&
      !url.hash &&
      `${url.hostname}:${url.port || 80}` === value &&
      Number(url.port || 80) >= 1 &&
      Number(url.port || 80) <= 65_535
    );
  } catch {
    return false;
  }
}

function validateTrustedProxyHops(value: number): Effect.Effect<number, ServerConfigError> {
  if (Number.isSafeInteger(value) && value >= 0 && value <= MAX_TRUSTED_PROXY_HOPS) {
    return Effect.succeed(value);
  }
  return Effect.fail(
    new ServerConfigError({
      field: 'TRUSTED_PROXY_HOPS',
      message: `TRUSTED_PROXY_HOPS must be an integer from 0 to ${MAX_TRUSTED_PROXY_HOPS}`,
    }),
  );
}

function parsePublicOrigin(value: string): Effect.Effect<string, ServerConfigError> {
  return Effect.try({
    try: () => {
      const url = new URL(value);
      if (
        (url.protocol !== 'http:' && url.protocol !== 'https:') ||
        url.username.length > 0 ||
        url.password.length > 0 ||
        url.pathname !== '/' ||
        url.search.length > 0 ||
        url.hash.length > 0 ||
        url.origin !== value
      ) {
        throw new Error('not a canonical HTTP(S) origin');
      }
      return url.origin;
    },
    catch: () =>
      new ServerConfigError({
        field: 'PUBLIC_ORIGIN',
        message:
          'PUBLIC_ORIGIN must be a canonical HTTP(S) origin without credentials, path, query, fragment, or trailing slash',
      }),
  });
}

function validateTokenHmacSecret(value: string): Effect.Effect<string, ServerConfigError> {
  const decoded = Buffer.from(value, 'base64url');
  try {
    if (
      TOKEN_HMAC_SECRET_PATTERN.test(value) &&
      decoded.byteLength === TOKEN_HMAC_SECRET_BYTES &&
      decoded.toString('base64url') === value
    ) {
      return Effect.succeed(value);
    }
    return Effect.fail(
      new ServerConfigError({
        field: 'TOKEN_HMAC_SECRET',
        message: 'TOKEN_HMAC_SECRET must be canonical base64url for exactly 64 random bytes',
      }),
    );
  } finally {
    decoded.fill(0);
  }
}

/** The web build's OPAQUE pin: canonical base64url of the 32-byte Ristretto255 key. */
function parseOpaquePublicKeyPin(value: string): Effect.Effect<string, ServerConfigError> {
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.byteLength === 32 && bytes.toString('base64url') === value) {
    return Effect.succeed(value);
  }
  return Effect.fail(
    new ServerConfigError({
      field: 'VITE_MERKUR_OPAQUE_SERVER_PUBLIC_KEY',
      message: 'VITE_MERKUR_OPAQUE_SERVER_PUBLIC_KEY must be canonical base64url for 32 bytes',
    }),
  );
}

function parseAccessTokenHmacKey(value: string): Effect.Effect<Uint8Array, ServerConfigError> {
  const decoded = Buffer.from(value, 'base64url');
  try {
    if (
      TOKEN_HMAC_SECRET_PATTERN.test(value) &&
      decoded.byteLength === TOKEN_HMAC_SECRET_BYTES &&
      decoded.toString('base64url') === value
    ) {
      return Effect.succeed(new Uint8Array(decoded));
    }
    return Effect.fail(
      new ServerConfigError({
        field: 'ACCESS_TOKEN_HMAC_KEY',
        message: 'ACCESS_TOKEN_HMAC_KEY must be canonical base64url for exactly 64 random bytes',
      }),
    );
  } finally {
    decoded.fill(0);
  }
}

/**
 * A deployment secret shared with a stateless verifier (the STUN responders,
 * the edges): exactly 64 random bytes, canonical base64url.
 *
 * Same shape as an edge registration key. Refusing anything shorter matters
 * because each key is the only thing standing between its verifier and being
 * open to anyone: an open reflector, an open relay.
 */
function parseDeploymentKey(
  value: string,
  field: 'STUN_TICKET_KEY' | 'EDGE_ATTACH_TICKET_KEY' | 'BOX_HOST_TOKEN_KEY',
): Effect.Effect<Uint8Array, ServerConfigError> {
  return Effect.try({
    try: () => {
      const encoded = value.trim();
      const decoded = Buffer.from(encoded, 'base64url');
      // Canonical, not merely decodable: `Buffer` accepts several encodings of
      // the same bytes, and accepting them would mean the same secret has more
      // than one spelling across the deployments that must agree on it.
      if (
        !TOKEN_HMAC_SECRET_PATTERN.test(encoded) ||
        decoded.byteLength !== EDGE_REGISTRATION_KEY_BYTES ||
        decoded.toString('base64url') !== encoded
      ) {
        decoded.fill(0);
        throw new Error('length');
      }
      return new Uint8Array(decoded);
    },
    catch: () =>
      new ServerConfigError({
        field,
        message: `${field} must be a canonical base64url encoding of exactly ${EDGE_REGISTRATION_KEY_BYTES} random bytes`,
      }),
  });
}

/**
 * Comma-separated `host:port` vantage points.
 *
 * At least two, because the daemon's NAT inference produces `Unknown` from a
 * single observation and `Unknown` is what makes the reprobe drop its
 * reflexive candidate. Configuring one would look like it worked and quietly
 * disable direct-path discovery, so it is refused outright.
 */
function parseStunServers(value: string): Effect.Effect<readonly string[], ServerConfigError> {
  return Effect.try({
    try: () => {
      const servers = value
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);
      if (servers.length < 2 || servers.length > MAX_STUN_SERVERS) {
        throw new Error('too few');
      }
      if (new Set(servers).size !== servers.length) {
        throw new Error('duplicate');
      }
      for (const server of servers) {
        // `host:port`, where host may be a bracketed IPv6 literal.
        if (server.length > MAX_STUN_SERVER_CHARS || !validStunEndpoint(server)) {
          throw new Error('shape');
        }
      }
      return servers;
    },
    catch: () =>
      new ServerConfigError({
        field: 'STUN_SERVERS',
        message: `STUN_SERVERS must contain 2-${MAX_STUN_SERVERS} distinct host:port vantage points, each at most ${MAX_STUN_SERVER_CHARS} characters; a single one leaves NAT behaviour unknowable`,
      }),
  });
}

/**
 * Comma-separated entries of `STUN_SERVERS` that run on the box host, or empty.
 *
 * Each must be spelled exactly as in `STUN_SERVERS`, because the exclusion is a
 * set difference on those strings. An entry that is not there would exclude
 * nothing and leave a box classifying its NAT against its own host.
 */
function parseBoxHostStunObservers(
  value: string,
  stunServers: readonly string[],
): Effect.Effect<readonly string[], ServerConfigError> {
  const observers = value
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const known = new Set(stunServers);
  if (
    new Set(observers).size !== observers.length ||
    observers.some((entry) => !known.has(entry)) ||
    observers.length === stunServers.length
  ) {
    return Effect.fail(
      new ServerConfigError({
        field: 'BOX_HOST_STUN_OBSERVERS',
        message:
          'BOX_HOST_STUN_OBSERVERS must list distinct entries of STUN_SERVERS, spelled exactly as there, and leave at least one observer for boxes',
      }),
    );
  }
  return Effect.succeed(observers);
}

function parseEdgeRegistrationKeys(
  value: string,
): Effect.Effect<ReadonlyMap<string, Uint8Array>, ServerConfigError> {
  return Effect.try({
    try: () => {
      const decodedKeys: Uint8Array[] = [];
      try {
        const parsed: unknown = JSON.parse(value);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          throw new Error('must be a JSON object');
        }
        const entries = Object.entries(parsed as Record<string, unknown>).sort(([left], [right]) =>
          left < right ? -1 : left > right ? 1 : 0,
        );
        if (entries.length === 0) throw new Error('must contain at least one edge id');

        const canonicalEntries: Array<readonly [string, string]> = [];
        const uniqueKeys = new Set<string>();
        const result = new Map<string, Uint8Array>();
        for (const [edgeId, encodedKey] of entries) {
          if (!EDGE_ID_PATTERN.test(edgeId) || typeof encodedKey !== 'string') {
            throw new Error('edge ids or key values are malformed');
          }
          const decoded = Buffer.from(encodedKey, 'base64url');
          if (
            !TOKEN_HMAC_SECRET_PATTERN.test(encodedKey) ||
            decoded.byteLength !== EDGE_REGISTRATION_KEY_BYTES ||
            decoded.toString('base64url') !== encodedKey ||
            uniqueKeys.has(encodedKey)
          ) {
            decoded.fill(0);
            throw new Error('every edge id must have a distinct canonical 64-byte key');
          }
          const key = new Uint8Array(decoded);
          decoded.fill(0);
          decodedKeys.push(key);
          uniqueKeys.add(encodedKey);
          canonicalEntries.push([edgeId, encodedKey]);
          result.set(edgeId, key);
        }
        if (JSON.stringify(Object.fromEntries(canonicalEntries)) !== value) {
          throw new Error('JSON must be minified with edge ids in lexical order');
        }
        return result;
      } catch (error) {
        for (const key of decodedKeys) key.fill(0);
        throw error;
      }
    },
    catch: () =>
      new ServerConfigError({
        field: 'EDGE_REGISTRATION_KEYS_JSON',
        message:
          'EDGE_REGISTRATION_KEYS_JSON must be a canonical JSON object mapping each edge id to a distinct canonical base64url encoding of exactly 64 random bytes',
      }),
  });
}

function parseTraceLevel(value: string): Effect.Effect<LogLevel.LogLevel, ServerConfigError> {
  const level = TRACE_LEVELS.find((candidate) => candidate === value);
  if (level !== undefined) {
    return Effect.succeed(level);
  }
  return Effect.fail(
    new ServerConfigError({
      field: 'TRACE_LEVEL',
      message: `TRACE_LEVEL must be one of ${TRACE_LEVELS.join(', ')}`,
    }),
  );
}

function parseTraceSampleRatio(value: number): Effect.Effect<number, ServerConfigError> {
  if (Number.isFinite(value) && value >= 0 && value <= 1) {
    return Effect.succeed(value);
  }
  return Effect.fail(
    new ServerConfigError({
      field: 'TRACE_SAMPLE_RATIO',
      message: 'TRACE_SAMPLE_RATIO must be a number from 0 to 1',
    }),
  );
}

function parseTraceSlowThreshold(value: number): Effect.Effect<number, ServerConfigError> {
  if (Number.isSafeInteger(value) && value > 0) {
    return Effect.succeed(value);
  }
  return Effect.fail(
    new ServerConfigError({
      field: 'TRACE_SLOW_THRESHOLD_MS',
      message: 'TRACE_SLOW_THRESHOLD_MS must be a positive integer number of milliseconds',
    }),
  );
}

function validateSessionTokenTtl(value: number): Effect.Effect<number, ServerConfigError> {
  if (
    Number.isSafeInteger(value) &&
    value >= MIN_SESSION_TOKEN_TTL_MS &&
    value <= MAX_SESSION_TOKEN_TTL_MS
  ) {
    return Effect.succeed(value);
  }
  return Effect.fail(
    new ServerConfigError({
      field: 'SESSION_TOKEN_TTL_MS',
      message: `SESSION_TOKEN_TTL_MS must be an integer from ${MIN_SESSION_TOKEN_TTL_MS} to ${MAX_SESSION_TOKEN_TTL_MS}`,
    }),
  );
}
