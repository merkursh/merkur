import { Config } from 'effect';

const DEFAULT_DB_URL = 'file:./data/merkur.db';

const DEFAULT_HOST = '0.0.0.0';

const DEFAULT_PORT = 3000;

const DEFAULT_PUBLIC_ORIGIN = 'https://localhost:3000';

const DEFAULT_JWT_ISSUER = 'merkur';

const DEFAULT_JWT_AUDIENCE = 'merkur-clients';

const DEFAULT_AXIOM_ENDPOINT = 'https://api.axiom.co';

const DEFAULT_TELEMETRY_ENVIRONMENT = 'development';

const DEFAULT_TRACE_LEVEL = 'Info';

const DEFAULT_TRACE_SAMPLE_RATIO = 1;

const DEFAULT_TRACE_SLOW_THRESHOLD_MS = 1_000;

/** Server settings, parsing, ownership, and operator documentation. */
export const serverEnvironment = {
  HOST: {
    config: Config.NonEmptyString('HOST').pipe(Config.withDefault(DEFAULT_HOST)),
    required: false,
    secret: false,
    requirement: 'No',
    notes: 'HTTP server bind address.',
    example: '0.0.0.0',
  },
  PORT: {
    config: Config.Int('PORT').pipe(Config.withDefault(DEFAULT_PORT)),
    required: false,
    secret: false,
    requirement: 'No',
    notes: 'HTTP server listen port.',
    example: '3000',
  },
  PUBLIC_ORIGIN: {
    config: Config.NonEmptyString('PUBLIC_ORIGIN').pipe(Config.withDefault(DEFAULT_PUBLIC_ORIGIN)),
    required: false,
    secret: false,
    requirement: 'No',
    notes:
      'Canonical origin browsers reach Merkur at. Set explicitly for deployments. Local setup uses http://127.0.0.1:3000. It is checked against signed browser delegations and used as the daemon linking target.',
    example: 'https://example.com',
  },
  DB_URL: {
    config: Config.NonEmptyString('DB_URL').pipe(Config.withDefault(DEFAULT_DB_URL)),
    required: false,
    secret: false,
    requirement: 'No',
    notes:
      'Defaults to `file:./data/merkur.db`. `file:` opens a local database in-process; `http(s)://` or `libsql://` reach a libSQL server, which is what production runs so more than one process can share one database. The compiled server carries only the network client, so a `file:` URL is refused there.',
    example: 'file:./data/merkur.db',
  },
  DB_AUTH_TOKEN: {
    config: Config.option(Config.Redacted('DB_AUTH_TOKEN')),
    required: false,
    secret: true,
    requirement: 'No',
    notes: 'Bearer credential for a remote database; unset for a local one.',
    example: '',
  },
  REDIS_URL: {
    config: Config.Redacted('REDIS_URL'),
    required: true,
    secret: true,
    requirement: 'Yes',
    notes: 'Redis or Dragonfly URL.',
    example: 'redis://127.0.0.1:6379',
  },
  ACCESS_TOKEN_HMAC_KEY: {
    config: Config.Redacted('ACCESS_TOKEN_HMAC_KEY'),
    required: true,
    secret: true,
    requirement: 'Yes',
    notes:
      'Canonical unpadded base64url for exactly 64 random bytes. It authenticates the single fixed access-token format; there is no key id or algorithm negotiation.',
    example: '',
  },
  JWT_ISSUER: {
    config: Config.NonEmptyString('JWT_ISSUER').pipe(Config.withDefault(DEFAULT_JWT_ISSUER)),
    required: false,
    secret: false,
    requirement: 'No',
    notes: 'Access-token issuer.',
    example: '',
  },
  JWT_AUDIENCE: {
    config: Config.NonEmptyString('JWT_AUDIENCE').pipe(Config.withDefault(DEFAULT_JWT_AUDIENCE)),
    required: false,
    secret: false,
    requirement: 'No',
    notes: 'Access-token audience.',
    example: '',
  },
  TOKEN_HMAC_SECRET: {
    config: Config.Redacted('TOKEN_HMAC_SECRET'),
    required: true,
    secret: true,
    requirement: 'Yes',
    notes:
      'Canonical unpadded base64url for exactly 64 random bytes; domain-separated HMAC-SHA-512 hashes refresh and link tokens, and derives deterministic synthetic absent-account auth-start material. Rotation changes future provisional values; already-created Redis auth flows retain their recorded material until consumed or expired.',
    example: '',
  },
  AUTH_ALLOW_REGISTRATION: {
    config: Config.Boolean('AUTH_ALLOW_REGISTRATION'),
    required: true,
    secret: false,
    requirement: 'Yes',
    notes:
      'Explicit account-creation policy. The combined OPAQUE start remains available in either state. When `false`, every registration finish answers `403 registration_closed`, whether the username is new or belongs to an account whose password was mistyped, so the refusal does not enumerate usernames; existing-account login is unchanged. When `true`, account creation is limited to five per source address per hour.',
    example: 'false',
  },
  AUTH_IDENTITY: {
    config: Config.String('AUTH_IDENTITY'),
    required: true,
    secret: false,
    requirement: 'Yes',
    notes:
      'What accounts are named by: `username` or `email`. Username mode accepts any 3-254 character name and sends no mail; use it for self-hosting. Email mode accepts only an address and creates an account only after a six-digit code mailed to it is entered; an address that already has an account is mailed a notice instead of a code, so sign-up still does not enumerate accounts.',
    example: 'username',
  },
  RESEND_API_KEY: {
    config: Config.option(Config.Redacted('RESEND_API_KEY')),
    required: false,
    secret: true,
    requirement: 'With `AUTH_IDENTITY=email`',
    notes: 'Resend API key that sends sign-up and password-reset codes. Refused in username mode.',
    example: '',
  },
  EMAIL_FROM: {
    config: Config.option(Config.NonEmptyString('EMAIL_FROM')),
    required: false,
    secret: false,
    requirement: 'With `AUTH_IDENTITY=email`',
    notes:
      'Sender header, e.g. `Merkur <signin@merkur.sh>`; its domain must be verified in Resend. Refused in username mode.',
    example: '',
  },
  RESEND_API_URL: {
    config: Config.option(Config.NonEmptyString('RESEND_API_URL')),
    required: false,
    secret: false,
    requirement: 'No',
    notes: 'Resend API base URL; defaults to `https://api.resend.com`. Only valid in email mode.',
    example: '',
  },
  SITE_ORIGIN: {
    config: Config.option(Config.NonEmptyString('SITE_ORIGIN')),
    required: false,
    secret: false,
    requirement: 'With billing',
    notes:
      "Origin of the public website, whose `/pay` page opens Paddle's checkout. Paddle checkouts are sent there, and it is the one origin named in `Access-Control-Allow-Origin` for the checkout page's token read.",
    example: '',
  },
  RYBBIT_HOST: {
    config: Config.option(Config.NonEmptyString('RYBBIT_HOST')),
    required: false,
    secret: false,
    requirement: 'With `RYBBIT_SITE_ID`, `RYBBIT_API_KEY` and `RYBBIT_USER_KEY`',
    notes:
      "Rybbit origin the server reports the product funnel and each account's plan to; `/api/track`, `/api/identify` and `/api/sites/…` are appended. The four Rybbit variables are set together or not at all; absent, nothing is reported.",
    example: '',
  },
  RYBBIT_SITE_ID: {
    config: Config.option(Config.NonEmptyString('RYBBIT_SITE_ID')),
    required: false,
    secret: false,
    requirement: 'With the other `RYBBIT_*`',
    notes:
      "The number of the website's Rybbit site, whose page views the site's Cloudflare Worker reports, so a visit, a sign-up and a purchase are one funnel. The number, not the site's hex id: Rybbit's user API takes only the number.",
    example: '',
  },
  RYBBIT_API_KEY: {
    config: Config.option(Config.Redacted('RYBBIT_API_KEY')),
    required: false,
    secret: true,
    requirement: 'With the other `RYBBIT_*`',
    notes:
      "Rybbit API key with `ingest:write`, `users:write` and `users:delete` on the site, sent as `Authorization: Bearer`. It lets an event carry the visitor's address and user agent.",
    example: '',
  },
  RYBBIT_USER_KEY: {
    config: Config.option(Config.Redacted('RYBBIT_USER_KEY')),
    required: false,
    secret: true,
    requirement: 'With the other `RYBBIT_*`',
    notes:
      'HMAC-SHA-256 key, 32 bytes as unpadded base64url, that turns an account id into the user id Rybbit sees, so Rybbit never holds an account id. A new key starts every account over as a new Rybbit user.',
    example: '',
  },
  KEYD_SOCKET: {
    config: Config.NonEmptyString('KEYD_SOCKET'),
    required: true,
    secret: false,
    requirement: 'Yes',
    notes:
      'Unix socket of `merkur-keyd`, which holds the OPAQUE server setup, the ML-DSA-87 session-capability key and the web-push VAPID key and performs every operation that needs them. The server holds none of them; startup fails when keyd is unreachable.',
    example: '/run/merkur-keyd/keyd.sock',
  },
  VITE_MERKUR_OPAQUE_SERVER_PUBLIC_KEY: {
    config: Config.NonEmptyString('VITE_MERKUR_OPAQUE_SERVER_PUBLIC_KEY'),
    required: true,
    secret: false,
    requirement: 'Build + standalone startup',
    notes:
      'The OPAQUE server public key the browser pins. The deployment build compiles it into the server, and startup fails unless it equals the key `merkur-keyd` holds.',
    example: '',
  },
  TRUSTED_PROXY_HOPS: {
    config: Config.Int('TRUSTED_PROXY_HOPS'),
    required: true,
    secret: false,
    requirement: 'Yes',
    notes:
      'Number of reverse proxies in front of the server that append to `X-Forwarded-For`. `0` ignores the header and keys rate limits on the socket address; production is `1`, behind Caddy. Wrong values either let a client forge its own rate-limit key or collapse every client into one bucket, so there is no default.',
    example: '0',
  },
  SESSION_TOKEN_TTL_MS: {
    config: Config.Int('SESSION_TOKEN_TTL_MS').pipe(Config.withDefault(60_000)),
    required: false,
    secret: false,
    requirement: 'No',
    notes:
      'Session-capability lifetime from 2000 through 300000 milliseconds. Reconnects request fresh capabilities. Server and daemon clocks must be synchronized.',
    example: '',
  },
  BOX_HOST_TOKEN_KEY: {
    config: Config.option(Config.Redacted('BOX_HOST_TOKEN_KEY')),
    required: false,
    secret: true,
    requirement: 'No',
    notes:
      "Canonical unpadded base64url for exactly 64 random bytes. Each box host's bearer token is derived from it over the host's id, origin and TLS certificate (`bun run --cwd apps/server box-host-token <id> <origin> <certificate.pem>`, given this key on standard input, prints it for that host's `BOXD_API_TOKEN`); the hosts themselves are rows in the `box_hosts` table, so adding one needs no change here. Absent disables hosted-box provisioning.",
    example: '',
  },
  BOX_HOST_TIMEOUT_MS: {
    config: Config.Int('BOX_HOST_TIMEOUT_MS').pipe(Config.withDefault(120_000)),
    required: false,
    secret: false,
    requirement: 'No',
    notes: 'Positive integer request timeout in milliseconds, no greater than 2147483647.',
    example: '',
  },
  PADDLE_API_KEY: {
    config: Config.option(Config.Redacted('PADDLE_API_KEY')),
    required: false,
    secret: true,
    requirement: 'No',
    notes:
      'Paddle Billing API key. Its prefix picks the environment: `pdl_sdbx_apikey_` is the sandbox, `pdl_live_apikey_` the live account. Billing is configured as a group: this, `PADDLE_WEBHOOK_SECRET`, `PADDLE_CLIENT_TOKEN` and the four `PADDLE_PRICE_*` together, with `SITE_ORIGIN`, or none of them. Absent, the server sells no plans: every account keeps the three trial machines and its sessions without an end, and only privileged accounts create boxes.',
    example: '',
  },
  PADDLE_WEBHOOK_SECRET: {
    config: Config.option(Config.Redacted('PADDLE_WEBHOOK_SECRET')),
    required: false,
    secret: true,
    requirement: 'With billing',
    notes:
      'The secret key of the Paddle notification destination that posts to `/api/paddle/webhook`; every notification is checked against it.',
    example: '',
  },
  PADDLE_CLIENT_TOKEN: {
    config: Config.option(Config.NonEmptyString('PADDLE_CLIENT_TOKEN')),
    required: false,
    secret: false,
    requirement: 'With billing',
    notes:
      "Paddle client-side token for Paddle.js on the website's `/pay` page: `test_` for the sandbox, `live_` for the live account, matching `PADDLE_API_KEY`. Public by design.",
    example: '',
  },
  PADDLE_PRICE_PRO: {
    config: Config.option(Config.NonEmptyString('PADDLE_PRICE_PRO')),
    required: false,
    secret: false,
    requirement: 'With billing',
    notes: 'Paddle price id (`pri_…`) of Pro, $10 a month with three machines.',
    example: '',
  },
  PADDLE_PRICE_ULTRA: {
    config: Config.option(Config.NonEmptyString('PADDLE_PRICE_ULTRA')),
    required: false,
    secret: false,
    requirement: 'With billing',
    notes: 'Paddle price id (`pri_…`) of Ultra, $39 a month with 15 machines and one box pool.',
    example: '',
  },
  PADDLE_PRICE_MACHINE: {
    config: Config.option(Config.NonEmptyString('PADDLE_PRICE_MACHINE')),
    required: false,
    secret: false,
    requirement: 'With billing',
    notes:
      "Paddle price id (`pri_…`) of an extra machine, $2 a month each on Pro and Ultra, billed by quantity. Raise the price's maximum quantity in Paddle to at least 99.",
    example: '',
  },
  PADDLE_PRICE_QUARTER: {
    config: Config.option(Config.NonEmptyString('PADDLE_PRICE_QUARTER')),
    required: false,
    secret: false,
    requirement: 'With billing',
    notes:
      "Paddle price id (`pri_…`) of a quarter box pool, room for a Mini box, $10 a month each on Pro and Ultra, billed by quantity. Raise the price's maximum quantity in Paddle to at least 396.",
    example: '',
  },
  EDGE_REGISTRATION_KEYS_JSON: {
    config: Config.Redacted('EDGE_REGISTRATION_KEYS_JSON'),
    required: true,
    secret: true,
    requirement: 'Yes',
    notes:
      'Canonical minified JSON mapping each edge id to its distinct canonical base64url 64-byte HMAC-SHA-512 key. The server refuses to boot on an empty, reused, malformed, or noncanonical map.',
    example: '',
  },
  EDGE_ATTACH_TICKET_KEY: {
    config: Config.Redacted('EDGE_ATTACH_TICKET_KEY'),
    required: true,
    secret: true,
    requirement: 'Yes',
    notes:
      'Canonical unpadded base64url for exactly 64 random bytes. The deployment secret every edge verifies attach tickets with: the server mints one per daemon on each control lease and one per browser session, and an edge closes any peer without a valid ticket. Set the same value as `MERKUR_EDGE_ATTACH_TICKET_KEY` on every edge.',
    example: '',
  },
  STUN_TICKET_KEY: {
    config: Config.Redacted('STUN_TICKET_KEY'),
    required: true,
    secret: true,
    requirement: 'Yes',
    notes:
      'Canonical unpadded base64url for exactly 64 random bytes. The deployment secret every `merkur-stun` responder derives per-ticket MESSAGE-INTEGRITY-SHA256 keys from; the server mints short-lived tickets over the daemon control connection and the daemon never sees this value. Set the same value as `MERKUR_STUN_TICKET_KEY` on the responder.',
    example: '',
  },
  STUN_SERVERS: {
    config: Config.String('STUN_SERVERS'),
    required: true,
    secret: false,
    requirement: 'Yes',
    notes:
      'At least two distinct comma-separated `host:port` vantage points, with ports from 1 through 65535. Use independent addresses in production; two ports of one address establish only port dependence. Local development uses blackholed TEST-NET-1 addresses.',
    example: '192.0.2.1:3478,192.0.2.1:3479',
  },
  BOX_HOST_STUN_OBSERVERS: {
    config: Config.String('BOX_HOST_STUN_OBSERVERS').pipe(Config.withDefault('')),
    required: false,
    secret: false,
    requirement: 'No',
    notes:
      "The `STUN_SERVERS` entries that run on a box host, spelled exactly as there. Left out of every box daemon's list, because a box reaches its own host without crossing its NAT and would classify it from a private address. Empty by default.",
    example: '',
  },
  WEB_PUSH_CONTACT: {
    config: Config.option(Config.NonEmptyString('WEB_PUSH_CONTACT')),
    required: false,
    secret: false,
    requirement: 'With a keyd VAPID key',
    notes:
      'Web-push contact: a `mailto:` address or an HTTPS URL. Set exactly when `merkur-keyd` holds a VAPID key; startup fails on either without the other.',
    example: '',
  },
  AXIOM_TOKEN: {
    config: Config.option(Config.Redacted('AXIOM_TOKEN')),
    required: false,
    secret: true,
    requirement: 'Optional group',
    notes:
      'Axiom API token with ingest rights on the three datasets and nothing else; production uses `merkur-server-ingest` from `infra/`. Supplying it enables OTLP export of traces, Effect-native logs, and metrics; supply all four Axiom variables or none. Unset, spans are printed to stdout as a tree instead of exported.',
    example: '',
  },
  AXIOM_DATASET: {
    config: Config.option(Config.NonEmptyString('AXIOM_DATASET')),
    required: false,
    secret: false,
    requirement: 'Optional group',
    notes: 'Dataset receiving traces and logs (`x-axiom-dataset`).',
    example: '',
  },
  AXIOM_METRICS_DATASET: {
    config: Config.option(Config.NonEmptyString('AXIOM_METRICS_DATASET')),
    required: false,
    secret: false,
    requirement: 'Optional group',
    notes:
      "Dataset receiving metrics (`x-axiom-metrics-dataset`). Separate from traces and logs because Axiom's metrics intake uses a different header and accepts only protobuf.",
    example: '',
  },
  AXIOM_PERF_DATASET: {
    config: Config.option(Config.NonEmptyString('AXIOM_PERF_DATASET')),
    required: false,
    secret: false,
    requirement: 'Optional group',
    notes:
      "Dataset receiving browser profiling rows, written through Axiom's native `/v1/ingest/{dataset}` API rather than OTLP. Without it, profiling batches are accepted and discarded as unconfigured. On the free tier this is the third and last dataset allowed.",
    example: '',
  },
  AXIOM_ENDPOINT: {
    config: Config.NonEmptyString('AXIOM_ENDPOINT').pipe(
      Config.withDefault(DEFAULT_AXIOM_ENDPOINT),
    ),
    required: false,
    secret: false,
    requirement: 'No',
    notes:
      'Axiom intake base URL without credentials, query, or fragment. Datasets outside the default region require their own edge deployment URL, which is not api.<region>.axiom.co; read edgeDeploymentUrl from the dataset API.',
    example: '',
  },
  TELEMETRY_ENVIRONMENT: {
    config: Config.NonEmptyString('TELEMETRY_ENVIRONMENT').pipe(
      Config.withDefault(DEFAULT_TELEMETRY_ENVIRONMENT),
    ),
    required: false,
    secret: false,
    requirement: 'No',
    notes:
      'Value of the deployment.environment.name resource attribute. Set to production on the deployed server.',
    example: '',
  },
  TRACE_LEVEL: {
    config: Config.NonEmptyString('TRACE_LEVEL').pipe(Config.withDefault(DEFAULT_TRACE_LEVEL)),
    required: false,
    secret: false,
    requirement: 'No',
    notes:
      'Minimum sampled span level: All, Fatal, Error, Warn, Info, Debug, Trace, or None. Applies equally to stdout and OTLP export; Debug enables Redis operation and health-poll spans.',
    example: '',
  },
  TRACE_SAMPLE_RATIO: {
    config: Config.Number('TRACE_SAMPLE_RATIO').pipe(
      Config.withDefault(DEFAULT_TRACE_SAMPLE_RATIO),
    ),
    required: false,
    secret: false,
    requirement: 'No',
    notes:
      'Share of unremarkable traces retained, from 0 to 1. Failures, slow traces, and traces reaching a daemon are always retained.',
    example: '',
  },
  TRACE_SLOW_THRESHOLD_MS: {
    config: Config.Number('TRACE_SLOW_THRESHOLD_MS').pipe(
      Config.withDefault(DEFAULT_TRACE_SLOW_THRESHOLD_MS),
    ),
    required: false,
    secret: false,
    requirement: 'No',
    notes: 'Root-span duration in milliseconds at or above which a trace is always retained.',
    example: '',
  },
  LOG_LEVEL: {
    config: Config.option(Config.NonEmptyString('LOG_LEVEL')),
    required: false,
    secret: false,
    requirement: 'No',
    notes:
      'Shared JSON-log threshold: info, warn, error, or silent. Unset or unrecognized values emit all supported levels.',
    example: 'info',
  },
} as const;

export type ServerEnvironmentKey = keyof typeof serverEnvironment;
