import { describe, expect, test } from 'bun:test';
import { ConfigProvider, Effect, Redacted } from 'effect';

import {
  loadServerConfig,
  MIN_SESSION_TOKEN_TTL_MS,
  OpaqueWebBuildPin,
  ServerConfigError,
} from './server-config';

const OPAQUE_SERVER_PUBLIC_KEY = '_lV018BV4Yes2R8Lq3TmVchsl3XYbxFxC3aHCOGyy1E';

describe('server config', () => {
  test.each([
    {
      STUN_SERVERS: Array.from({ length: 9 }, (_, index) => `stun${index}.example:3478`).join(','),
    },
    { STUN_SERVERS: `${'a'.repeat(55)}.example:3478,other.example:3478` },
    { BOX_HOST_STUN_OBSERVERS: 'stun.test:3478,stun.test:3479' },
  ])('STUN configuration fits control wire: %j', async (entries) => {
    await expect(loadConfig(entries)).rejects.toBeInstanceOf(ServerConfigError);
  });
  test('STUN configuration fits control wire at both accepted bounds', async () => {
    const servers = Array.from({ length: 8 }, (_, index) => `stun${index}.example:3478`);
    expect((await loadConfig({ STUN_SERVERS: servers.join(',') })).stunServers).toEqual(servers);
    const longest = `${'a'.repeat(51)}.example:3478`;
    expect(longest.length).toBe(64);
    expect(
      (await loadConfig({ STUN_SERVERS: `${longest},other.example:3478` })).stunServers,
    ).toEqual([longest, 'other.example:3478']);
    expect(
      (await loadConfig({ BOX_HOST_STUN_OBSERVERS: 'stun.test:3478' })).boxHostStunObservers,
    ).toEqual(['stun.test:3478']);
  });
  test('validates Redis and database endpoints without revealing credentials', async () => {
    for (const url of [
      'https://redis.test',
      'redis://redis.test:0',
      'redis://redis.test:99999',
      'redis://redis.test/not-a-db',
      'redis://redis.test?secret=hidden',
    ]) {
      await expect(loadConfig({ REDIS_URL: url })).rejects.toThrow('REDIS_URL');
    }
    expect(
      Redacted.value(
        (await loadConfig({ REDIS_URL: 'rediss://user:password@redis.test:6380/2' })).redisUrl,
      ),
    ).toBe('rediss://user:password@redis.test:6380/2');
    for (const url of [
      'file:',
      'ftp://db.test',
      'https://user:password@db.test', // trufflehog:ignore dummy .test credentials
    ]) {
      await expect(loadConfig({ DB_URL: url })).rejects.toThrow('DB_URL');
    }
    for (const url of [':memory:', 'file:./data/test.db', 'libsql://db.test', 'https://db.test']) {
      expect((await loadConfig({ DB_URL: url })).dbUrl).toBe(url);
    }
  });

  test('the website is absent or a validated origin', async () => {
    expect((await loadConfig({})).website).toBeUndefined();
    expect((await loadConfig({ SITE_ORIGIN: 'https://merkur.test' })).website).toEqual({
      origin: 'https://merkur.test',
    });
    for (const origin of [
      'ftp://example.com',
      'https://user@example.com',
      'https://example.com/',
      'https://example.com/api',
      'https://example.com?query=1',
    ]) {
      await expect(loadConfig({ SITE_ORIGIN: origin })).rejects.toThrow('SITE_ORIGIN');
    }
  });

  test('Rybbit is configured as a group of four, with a site number and a 32-byte user key', async () => {
    const rybbit = {
      RYBBIT_HOST: 'http://127.0.0.1:3001',
      RYBBIT_SITE_ID: '1',
      RYBBIT_API_KEY: 'rb_org_test_key',
      RYBBIT_USER_KEY: Buffer.alloc(32, 9).toString('base64url'),
    };
    expect((await loadConfig({})).rybbit).toBeUndefined();
    const configured = (await loadConfig(rybbit)).rybbit;
    expect(configured?.host).toBe('http://127.0.0.1:3001');
    expect(configured?.siteId).toBe('1');
    expect(configured === undefined ? null : Redacted.value(configured.apiKey)).toBe(
      'rb_org_test_key',
    );
    expect(configured === undefined ? null : [...Redacted.value(configured.userKey)]).toEqual(
      new Array(32).fill(9),
    );
    for (const name of Object.keys(rybbit)) {
      await expect(loadConfig({ ...rybbit, [name]: undefined })).rejects.toThrow(name);
    }
    for (const [name, value] of [
      ['RYBBIT_HOST', 'http://127.0.0.1:3001/'],
      ['RYBBIT_SITE_ID', 'a9f880332b69'],
      ['RYBBIT_SITE_ID', '01'],
      ['RYBBIT_USER_KEY', Buffer.alloc(16, 9).toString('base64url')],
      ['RYBBIT_USER_KEY', `${Buffer.alloc(32, 9).toString('base64url')}=`],
    ] as const) {
      await expect(loadConfig({ ...rybbit, [name]: value })).rejects.toThrow(name);
    }
  });

  test('box hosting is disabled or keyed by 64 canonical random bytes', async () => {
    const disabled = await loadConfig({});
    expect(disabled.boxHostTokenKey).toBeUndefined();
    expect(disabled.boxHostTimeoutMs).toBe(120_000);
    const key = Buffer.alloc(64, 7).toString('base64url');
    for (const fields of [
      { BOX_HOST_TOKEN_KEY: Buffer.alloc(32, 7).toString('base64url') },
      { BOX_HOST_TOKEN_KEY: `${key}=` },
      { BOX_HOST_TOKEN_KEY: 'not a key' },
      { BOX_HOST_TIMEOUT_MS: '-1' },
      { BOX_HOST_TIMEOUT_MS: '0' },
      { BOX_HOST_TIMEOUT_MS: '2147483648' },
    ]) {
      await expect(loadConfig(fields)).rejects.toThrow('BOX_HOST');
    }
    const config = await loadConfig({ BOX_HOST_TOKEN_KEY: key, BOX_HOST_TIMEOUT_MS: '9000' });
    expect(config.boxHostTokenKey).toEqual(new Uint8Array(64).fill(7));
    expect(config.boxHostTimeoutMs).toBe(9000);
  });

  test('billing is a whole Paddle group in one environment, or off', async () => {
    expect((await loadConfig({})).billing).toBeUndefined();
    const sandbox = {
      SITE_ORIGIN: 'https://merkur.test',
      // Built from parts: no literal in the tree has the shape of a real key.
      PADDLE_API_KEY: ['pdl', 'sdbx', 'apikey', 'test', 'only'].join('_'),
      PADDLE_WEBHOOK_SECRET: ['pdl', 'ntfset', 'test', 'only', 'secret'].join('_'),
      PADDLE_CLIENT_TOKEN: `test_${'a'.repeat(27)}`,
      PADDLE_PRICE_PRO: `pri_${'1'.repeat(26)}`,
      PADDLE_PRICE_ULTRA: `pri_${'2'.repeat(26)}`,
      PADDLE_PRICE_MACHINE: `pri_${'3'.repeat(26)}`,
      PADDLE_PRICE_QUARTER: `pri_${'4'.repeat(26)}`,
    };
    const billing = (await loadConfig(sandbox)).billing;
    expect(billing?.environment).toBe('sandbox');
    expect(billing?.apiOrigin).toBe('https://sandbox-api.paddle.com');
    expect(billing?.checkoutUrl).toBe('https://merkur.test/pay');
    expect(billing?.prices).toEqual({
      pro: sandbox.PADDLE_PRICE_PRO,
      ultra: sandbox.PADDLE_PRICE_ULTRA,
      machine: sandbox.PADDLE_PRICE_MACHINE,
      quarter: sandbox.PADDLE_PRICE_QUARTER,
    });
    const live = await loadConfig({
      ...sandbox,
      PADDLE_API_KEY: sandbox.PADDLE_API_KEY.replace('sdbx', 'live'),
      PADDLE_CLIENT_TOKEN: `live_${'a'.repeat(27)}`,
    });
    expect(live.billing?.apiOrigin).toBe('https://api.paddle.com');
    for (const [field, change] of [
      ['PADDLE_WEBHOOK_SECRET', { PADDLE_WEBHOOK_SECRET: undefined }],
      ['PADDLE_API_KEY', { PADDLE_API_KEY: 'sk_test_not_paddle' }],
      ['PADDLE_CLIENT_TOKEN', { PADDLE_CLIENT_TOKEN: `live_${'a'.repeat(27)}` }],
      ['PADDLE_CLIENT_TOKEN', { PADDLE_CLIENT_TOKEN: 'test_short' }],
      ['PADDLE_PRICE_PRO', { PADDLE_PRICE_PRO: 'price_pro' }],
      ['PADDLE_PRICE_MACHINE', { PADDLE_PRICE_MACHINE: sandbox.PADDLE_PRICE_PRO }],
      ['PADDLE_PRICE_QUARTER', { PADDLE_PRICE_QUARTER: sandbox.PADDLE_PRICE_MACHINE }],
      ['SITE_ORIGIN', { SITE_ORIGIN: undefined }],
    ] as const) {
      await expect(loadConfig({ ...sandbox, ...change })).rejects.toThrow(field);
    }
  });

  test('a web-push contact is absent, a mailto: address, or an HTTPS URL', async () => {
    expect((await loadConfig({})).webPushContact).toBeUndefined();
    for (const contact of ['mailto:admin@merkur.test', 'https://merkur.test/contact']) {
      expect((await loadConfig({ WEB_PUSH_CONTACT: contact })).webPushContact).toBe(contact);
    }
    for (const contact of ['http://admin.test', 'mailto:invalid', 'https://user@merkur.test'])
      await expect(loadConfig({ WEB_PUSH_CONTACT: contact })).rejects.toThrow('WEB_PUSH_CONTACT');
  });

  test('rejects invalid STUN ports and malformed IPv6 authorities', async () => {
    for (const endpoint of [
      'stun.test:0',
      'stun.test:99999',
      'stun.test:03478',
      '[invalid]:3478',
      'stun.test',
    ]) {
      await expect(loadConfig({ STUN_SERVERS: `${endpoint},other.test:3479` })).rejects.toThrow(
        'STUN_SERVERS',
      );
    }
    expect((await loadConfig({ STUN_SERVERS: '[::1]:3478,stun.test:80' })).stunServers).toEqual([
      '[::1]:3478',
      'stun.test:80',
    ]);
  });

  test('an injected artifact pin cannot be replaced by a valid runtime pin', async () => {
    const provider = ConfigProvider.fromUnknown(requiredEntries());
    const artifactPin = Buffer.alloc(32, 5).toString('base64url');
    const config = await Effect.runPromise(
      loadServerConfig.pipe(
        Effect.provide(ConfigProvider.layer(provider)),
        Effect.provideService(OpaqueWebBuildPin, artifactPin),
      ),
    );
    expect(config.opaqueServerPublicKey).toBe(artifactPin);
  });
  test('requires REDIS_URL', async () => {
    const provider = ConfigProvider.fromUnknown(withoutRequiredEntry('REDIS_URL'));

    await expect(
      Effect.runPromise(Effect.provide(loadServerConfig, ConfigProvider.layer(provider))),
    ).rejects.toThrow();
  });

  test('loads config with required fields', async () => {
    const config = await loadConfig({});

    expect(config.host).toBe('0.0.0.0');
    expect(config.port).toBe(3000);
  });

  test('leaves telemetry unset when no Axiom variables are supplied', async () => {
    const config = await loadConfig({});

    expect(config.telemetry).toBeUndefined();
  });

  test('loads the Axiom telemetry group with a default endpoint and environment', async () => {
    const config = await loadConfig({
      AXIOM_TOKEN: 'xaat-token',
      AXIOM_DATASET: 'merkur',
      AXIOM_METRICS_DATASET: 'merkur-metrics',
      AXIOM_PERF_DATASET: 'merkur-perf',
    });

    expect(config.telemetry).toEqual({
      axiomToken: Redacted.make('xaat-token'),
      axiomDataset: 'merkur',
      axiomMetricsDataset: 'merkur-metrics',
      axiomPerfDataset: 'merkur-perf',
      axiomEndpoint: 'https://api.axiom.co',
      environment: 'development',
    });
  });

  test('rejects a partially configured telemetry group', async () => {
    const complete = {
      AXIOM_TOKEN: 'xaat-token',
      AXIOM_DATASET: 'merkur',
      AXIOM_METRICS_DATASET: 'merkur-metrics',
      AXIOM_PERF_DATASET: 'merkur-perf',
    };
    for (const omitted of Object.keys(complete)) {
      const partial = { ...complete };
      delete partial[omitted as keyof typeof complete];
      await expect(loadConfig(partial)).rejects.toThrow();
    }
  });

  test('rejects a non-origin Axiom endpoint and strips a trailing slash', async () => {
    const group = {
      AXIOM_TOKEN: 'xaat-token',
      AXIOM_DATASET: 'merkur',
      AXIOM_METRICS_DATASET: 'merkur-metrics',
      AXIOM_PERF_DATASET: 'merkur-perf',
    };

    await expect(loadConfig({ ...group, AXIOM_ENDPOINT: 'api.axiom.co' })).rejects.toThrow();
    await expect(
      loadConfig({ ...group, AXIOM_ENDPOINT: 'https://api.axiom.co/?a=1' }),
    ).rejects.toThrow();

    const config = await loadConfig({ ...group, AXIOM_ENDPOINT: 'https://api.eu.axiom.co/' });
    expect(config.telemetry?.axiomEndpoint).toBe('https://api.eu.axiom.co');
  });

  test('requires a canonical 64-byte EDGE_ATTACH_TICKET_KEY', async () => {
    await expect(
      Effect.runPromise(
        Effect.provide(
          loadServerConfig,
          ConfigProvider.layer(
            ConfigProvider.fromUnknown(withoutRequiredEntry('EDGE_ATTACH_TICKET_KEY')),
          ),
        ),
      ),
    ).rejects.toThrow();
    for (const invalid of [
      Buffer.alloc(32, 1).toString('base64url'),
      `${Buffer.alloc(64, 1).toString('base64url')}=`,
      'not-base64!',
    ]) {
      await expect(loadConfig({ EDGE_ATTACH_TICKET_KEY: invalid })).rejects.toThrow();
    }
    const config = await loadConfig({});
    expect(config.edgeAttachTicketKey).toEqual(new Uint8Array(64).fill(0x78));
  });

  test('requires EDGE_REGISTRATION_KEYS_JSON', async () => {
    const provider = ConfigProvider.fromUnknown(
      withoutRequiredEntry('EDGE_REGISTRATION_KEYS_JSON'),
    );

    await expect(
      Effect.runPromise(Effect.provide(loadServerConfig, ConfigProvider.layer(provider))),
    ).rejects.toThrow();
  });

  test('requires an explicit strong token HMAC secret and registration policy', async () => {
    for (const missing of ['TOKEN_HMAC_SECRET', 'AUTH_ALLOW_REGISTRATION']) {
      const provider = ConfigProvider.fromUnknown(withoutRequiredEntry(missing));
      await expect(
        Effect.runPromise(Effect.provide(loadServerConfig, ConfigProvider.layer(provider))),
      ).rejects.toThrow();
    }
    const validSecret = Buffer.alloc(64, 0xaa).toString('base64url');
    expect(
      Redacted.value((await loadConfig({ TOKEN_HMAC_SECRET: validSecret })).tokenHmacSecret),
    ).toBe(validSecret);
    for (const tokenHmacSecret of [
      'short',
      'change-me-before-production',
      Buffer.alloc(32).toString('base64url'),
      `${validSecret}=`,
      ` ${validSecret}`,
    ]) {
      await expect(loadConfig({ TOKEN_HMAC_SECRET: tokenHmacSecret })).rejects.toThrow();
    }
  });

  test('requires an explicit account identity', async () => {
    const provider = ConfigProvider.fromUnknown(withoutRequiredEntry('AUTH_IDENTITY'));
    await expect(
      Effect.runPromise(Effect.provide(loadServerConfig, ConfigProvider.layer(provider))),
    ).rejects.toThrow();
    await expect(loadConfig({ AUTH_IDENTITY: 'phone' })).rejects.toThrow();

    const config = await loadConfig({});
    expect(config.authIdentity).toBe('username');
    expect(config.emailDelivery).toBeUndefined();
  });

  test('email identity requires Resend delivery and defaults its endpoint', async () => {
    const email = { AUTH_IDENTITY: 'email' };
    await expect(loadConfig(email)).rejects.toThrow();
    await expect(loadConfig({ ...email, RESEND_API_KEY: 're_test' })).rejects.toThrow();
    await expect(
      loadConfig({ ...email, EMAIL_FROM: 'Merkur <signin@merkur.test>' }),
    ).rejects.toThrow();
    await expect(
      loadConfig({
        ...email,
        RESEND_API_KEY: 're_test',
        EMAIL_FROM: 'Merkur <signin@merkur.test>',
        RESEND_API_URL: 'not a url',
      }),
    ).rejects.toThrow();

    const config = await loadConfig({
      ...email,
      RESEND_API_KEY: 're_test',
      EMAIL_FROM: 'Merkur <signin@merkur.test>',
    });
    expect(config.authIdentity).toBe('email');
    expect(config.emailDelivery).toEqual({
      resendApiKey: Redacted.make('re_test'),
      from: 'Merkur <signin@merkur.test>',
      resendApiUrl: 'https://api.resend.com',
    });
    const stubbed = await loadConfig({
      ...email,
      RESEND_API_KEY: 're_test',
      EMAIL_FROM: 'Merkur <signin@merkur.test>',
      RESEND_API_URL: 'http://127.0.0.1:4010/',
    });
    expect(stubbed.emailDelivery?.resendApiUrl).toBe('http://127.0.0.1:4010');
  });

  test('username identity refuses every mail variable', async () => {
    for (const [name, value] of [
      ['RESEND_API_KEY', 're_test'],
      ['EMAIL_FROM', 'Merkur <signin@merkur.test>'],
      ['RESEND_API_URL', 'https://api.resend.com'],
    ] as const) {
      await expect(loadConfig({ [name]: value })).rejects.toThrow();
    }
  });

  test('requires the keyd socket and a canonical OPAQUE browser pin', async () => {
    for (const name of ['KEYD_SOCKET', 'VITE_MERKUR_OPAQUE_SERVER_PUBLIC_KEY']) {
      const provider = ConfigProvider.fromUnknown(withoutRequiredEntry(name));
      await expect(
        Effect.runPromise(Effect.provide(loadServerConfig, ConfigProvider.layer(provider))),
      ).rejects.toThrow();
    }
    const config = await loadConfig({});
    expect(config.opaqueServerPublicKey).toBe(OPAQUE_SERVER_PUBLIC_KEY);
    expect(config.keydSocket).toBe('/run/merkur-keyd/keyd.sock');
    for (const pin of ['not-a-public-key', `${OPAQUE_SERVER_PUBLIC_KEY}=`, 'AAAA']) {
      await expect(loadConfig({ VITE_MERKUR_OPAQUE_SERVER_PUBLIC_KEY: pin })).rejects.toThrow(
        'VITE_MERKUR_OPAQUE_SERVER_PUBLIC_KEY',
      );
    }
  });

  test('validates port, canonical public origin, and bounded session token TTL', async () => {
    for (const port of ['0', '65536', '-1']) {
      await expect(loadConfig({ PORT: port })).rejects.toThrow();
    }
    for (const publicOrigin of [
      'ftp://example.com',
      'https://user@example.com',
      'https://example.com/',
      'https://example.com/path',
      'https://example.com?query=1',
    ]) {
      await expect(loadConfig({ PUBLIC_ORIGIN: publicOrigin })).rejects.toThrow();
    }
    for (const ttl of ['0', '-1', String(MIN_SESSION_TOKEN_TTL_MS - 1), '300001']) {
      await expect(loadConfig({ SESSION_TOKEN_TTL_MS: ttl })).rejects.toThrow();
    }
    expect(
      (await loadConfig({ SESSION_TOKEN_TTL_MS: String(MIN_SESSION_TOKEN_TTL_MS) }))
        .sessionTokenTtlMs,
    ).toBe(MIN_SESSION_TOKEN_TTL_MS);
  });

  test('requires an exact canonical 64-byte access-token HMAC key', async () => {
    const key = Buffer.alloc(64, 0x55).toString('base64url');
    expect((await loadConfig({ ACCESS_TOKEN_HMAC_KEY: key })).accessTokenHmacKey).toEqual(
      new Uint8Array(Buffer.alloc(64, 0x55)),
    );
    for (const invalid of ['', `${key}=`, key.slice(1), '~'.repeat(86)]) {
      await expect(loadConfig({ ACCESS_TOKEN_HMAC_KEY: invalid })).rejects.toThrow();
    }
  });

  test('requires one distinct canonical 64-byte registration key per edge id', async () => {
    const first = Buffer.alloc(64, 0x11).toString('base64url');
    const second = Buffer.alloc(64, 0x22).toString('base64url');
    const config = await loadConfig({
      EDGE_REGISTRATION_KEYS_JSON: JSON.stringify({ 'fra-1': first, 'iad-1': second }),
    });
    expect(config.edgeRegistrationKeys.get('fra-1')).toEqual(
      new Uint8Array(Buffer.alloc(64, 0x11)),
    );
    expect(config.edgeRegistrationKeys.get('iad-1')).toEqual(
      new Uint8Array(Buffer.alloc(64, 0x22)),
    );

    for (const invalid of [
      '{}',
      JSON.stringify({ '-bad': first }),
      JSON.stringify({ 'iad-1': first.slice(1) }),
      JSON.stringify({ 'fra-1': first, 'iad-1': first }),
      JSON.stringify({ 'iad-1': second, 'fra-1': first }),
      `{ "fra-1":"${first}" }`,
    ]) {
      await expect(loadConfig({ EDGE_REGISTRATION_KEYS_JSON: invalid })).rejects.toThrow();
    }
  });

  test('requires an explicit bounded trusted proxy hop count', async () => {
    // No default: guessing here either hands out a spoofable rate-limit key or
    // buckets every client together.
    await expect(
      Effect.runPromise(
        Effect.provide(
          loadServerConfig,
          ConfigProvider.layer(
            ConfigProvider.fromUnknown(withoutRequiredEntry('TRUSTED_PROXY_HOPS')),
          ),
        ),
      ),
    ).rejects.toThrow();

    for (const hops of ['-1', '9', '1.5']) {
      await expect(loadConfig({ TRUSTED_PROXY_HOPS: hops })).rejects.toThrow();
    }

    for (const hops of ['0', '1', '8']) {
      const config = await loadConfig({ TRUSTED_PROXY_HOPS: hops });
      expect(config.trustedProxyHops).toBe(Number.parseInt(hops, 10));
    }
  });

  test('box-host STUN observers default to none and must name STUN_SERVERS entries', async () => {
    expect((await loadConfig({})).boxHostStunObservers).toEqual([]);
    const config = await loadConfig({ BOX_HOST_STUN_OBSERVERS: ' stun.test:3479 ' });
    expect(config.boxHostStunObservers).toEqual(['stun.test:3479']);
    // An entry that is not in STUN_SERVERS would exclude nothing.
    for (const invalid of ['other.test:3479', 'stun.test:3479,stun.test:3479']) {
      await expect(loadConfig({ BOX_HOST_STUN_OBSERVERS: invalid })).rejects.toThrow();
    }
  });
});

function loadConfig(entries: Record<string, string | undefined>) {
  const provider = ConfigProvider.fromUnknown({
    ...requiredEntries(),
    ...entries,
  });

  return Effect.runPromise(Effect.provide(loadServerConfig, ConfigProvider.layer(provider)));
}

function requiredEntries(): Record<string, string> {
  return {
    ACCESS_TOKEN_HMAC_KEY: Buffer.alloc(64, 0x55).toString('base64url'),
    REDIS_URL: 'redis://127.0.0.1:6379',
    KEYD_SOCKET: '/run/merkur-keyd/keyd.sock',
    EDGE_REGISTRATION_KEYS_JSON: JSON.stringify({
      'local-dev-1': Buffer.alloc(64, 0x33).toString('base64url'),
    }),
    STUN_TICKET_KEY: Buffer.alloc(64, 0x77).toString('base64url'),
    EDGE_ATTACH_TICKET_KEY: Buffer.alloc(64, 0x78).toString('base64url'),
    STUN_SERVERS: 'stun.test:3478,stun.test:3479',
    TOKEN_HMAC_SECRET: Buffer.alloc(64, 0xaa).toString('base64url'),
    AUTH_ALLOW_REGISTRATION: 'true',
    AUTH_IDENTITY: 'username',
    VITE_MERKUR_OPAQUE_SERVER_PUBLIC_KEY: OPAQUE_SERVER_PUBLIC_KEY,
    TRUSTED_PROXY_HOPS: '1',
  };
}

function withoutRequiredEntry(name: string): Record<string, string> {
  return Object.fromEntries(Object.entries(requiredEntries()).filter(([key]) => key !== name));
}
