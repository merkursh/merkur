import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises';
import { brotliDecompressSync } from 'node:zlib';

import {
  checkoutContentSecurityPolicy,
  contentSecurityPolicy,
  type LoadedSite,
  loadSite,
  speculationRules,
  startSiteServer,
} from './site-server';
import {
  FIXTURE_PATHS,
  type FixtureSite,
  rawRequest,
  silentLogger,
  writeFixtureSite,
} from './test-support';

const API_ORIGIN = 'https://merkur.sh';
/** The app a `/go/app` link leads to. */
const APP_ORIGIN = 'https://app.merkur.test';
let fixture: FixtureSite;
let site: LoadedSite;
const servers: Bun.Server<undefined>[] = [];

function startSite(): number {
  const server = startSiteServer({
    site,
    hostname: '127.0.0.1',
    port: 0,
    apiOrigin: APP_ORIGIN,
    logger: silentLogger,
  });
  servers.push(server);
  if (server.port === undefined) {
    throw new Error('site server has no port');
  }
  return server.port;
}

let port: number;
const url = (target: string) => `http://127.0.0.1:${port}${target}`;

beforeAll(async () => {
  fixture = await writeFixtureSite();
  site = await loadSite(fixture.distDirectory, API_ORIGIN);
  port = startSite();
});

afterAll(async () => {
  for (const server of servers) {
    server.stop(true);
  }
  await rm(fixture.distDirectory, { recursive: true, force: true });
});

function expectSecurityHeaders(response: { headers: { get(name: string): string | null } }): void {
  expect(response.headers.get('content-security-policy')).toBe(
    contentSecurityPolicy(API_ORIGIN, fixture.styleHashes),
  );
  expect(response.headers.get('strict-transport-security')).toBe(
    'max-age=63072000; includeSubDomains',
  );
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  expect(response.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
  expect(response.headers.get('cross-origin-opener-policy')).toBe('same-origin');
  expect(response.headers.get('cross-origin-resource-policy')).toBe('same-origin');
  expect(response.headers.get('permissions-policy')).toBe(
    'accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=()',
  );
  expect(response.headers.get('vary')).toBe('Accept-Encoding');
  expect(response.headers.get('set-cookie')).toBeNull();
}

describe('the addresses the server answers without a file', () => {
  test('/install is not the site’s: the installer is only the app’s, which a release signs', async () => {
    const response = await fetch(url('/install'), { redirect: 'manual' });
    expect(response.status).toBe(404);
    expect(response.headers.get('location')).toBeNull();
  });

  test('the www alias answers with the same address on the bare host', async () => {
    const response = await rawRequest(
      port,
      'GET /security?from=mail HTTP/1.1\r\nHost: www.merkur.sh\r\nConnection: close\r\n\r\n',
    );
    expect(response.status).toBe(308);
    expect(response.headers.get('location')).toBe('https://merkur.sh/security?from=mail');
  });
});

describe('content security policy', () => {
  test('names the manifest style hashes, the API origin, and nothing broader', () => {
    const [homeHash, securityHash] = fixture.styleHashes;
    expect(contentSecurityPolicy(API_ORIGIN, fixture.styleHashes)).toBe(
      "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; " +
        "connect-src 'self' https://merkur.sh; img-src 'self'; font-src 'self'; " +
        `style-src '${homeHash}' '${securityHash}'; form-action 'none'; ` +
        "base-uri 'none'; frame-ancestors 'none'; upgrade-insecure-requests",
    );
  });

  test('admits no inline style when the build inlined none', () => {
    expect(contentSecurityPolicy(API_ORIGIN, [])).toContain("style-src 'none';");
  });
});

describe('documents and files', () => {
  test('serves each route with the document cache policy and security headers', async () => {
    for (const [target, file] of [
      ['/', 'index.html'],
      ['/security', 'security.html'],
      ['/?utm_source=launch', 'index.html'],
    ] as const) {
      const response = await fetch(url(target), { headers: { 'accept-encoding': 'identity' } });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
      expect(response.headers.get('cache-control')).toBe('public, max-age=0, s-maxage=31536000');
      expect(response.headers.get('cache-tag')).toBe('merkur-site-build');
      expect(response.headers.get('content-encoding')).toBeNull();
      expectSecurityHeaders(response);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(fixture.fileBytes(file));
    }
  });

  test('the checkout page alone admits Paddle: its script, styles, checkout frame and payment', async () => {
    const response = await fetch(url('/pay?_ptxn=txn_01abc'));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-security-policy')).toBe(
      checkoutContentSecurityPolicy(API_ORIGIN),
    );
    const policy = checkoutContentSecurityPolicy(API_ORIGIN);
    expect(policy).toContain(
      "script-src 'self' https://cdn.paddle.com https://sandbox-cdn.paddle.com;",
    );
    expect(policy).toContain('frame-src https://buy.paddle.com https://sandbox-buy.paddle.com;');
    expect(policy).toContain("frame-ancestors 'none'");
    expect(response.headers.get('cross-origin-opener-policy')).toBe('same-origin-allow-popups');
    expect(response.headers.get('permissions-policy')).toContain(
      'payment=("https://buy.paddle.com" "https://sandbox-buy.paddle.com")',
    );
    await response.arrayBuffer();
    // Every other page keeps the policy that admits no third party.
    for (const target of ['/', '/security', '/no-such-page']) {
      const other = await fetch(url(target));
      expect(other.headers.get('content-security-policy')).toBe(
        contentSecurityPolicy(API_ORIGIN, fixture.styleHashes),
      );
      expect(other.headers.get('permissions-policy')).toContain('payment=()');
      await other.arrayBuffer();
    }
  });

  test('caches hashed assets, fonts and recordings for a year and mutable files like documents', async () => {
    const expected = {
      [FIXTURE_PATHS.script]: [
        'public, max-age=31536000, immutable',
        'text/javascript; charset=utf-8',
      ],
      [FIXTURE_PATHS.font]: ['public, max-age=31536000, immutable', 'font/woff2'],
      [FIXTURE_PATHS.recording]: [
        'public, max-age=31536000, immutable',
        'application/octet-stream',
      ],
      [FIXTURE_PATHS.robots]: ['public, max-age=0, s-maxage=31536000', 'text/plain; charset=utf-8'],
    };
    for (const [target, [cacheControl, contentType]] of Object.entries(expected)) {
      const response = await fetch(url(target), { headers: { 'accept-encoding': 'identity' } });
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe(cacheControl ?? '');
      expect(response.headers.get('content-type')).toBe(contentType ?? '');
      // A deploy purges what a build can change by this tag; a hashed asset has none.
      expect(response.headers.get('cache-tag')).toBe(
        cacheControl?.includes('immutable') === true ? null : 'merkur-site-build',
      );
      expectSecurityHeaders(response);
      await response.arrayBuffer();
    }
  });

  test('serves the 404 document with status 404 and a one-minute CDN lifetime', async () => {
    const response = await fetch(url('/pricing'), { headers: { 'accept-encoding': 'identity' } });
    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('public, max-age=0, s-maxage=60');
    expect(response.headers.get('cache-tag')).toBe('merkur-site-build');
    expectSecurityHeaders(response);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(fixture.fileBytes('404.html'));
  });

  test('answers HEAD with the GET headers and no body', async () => {
    const get = await fetch(url(FIXTURE_PATHS.script), {
      headers: { 'accept-encoding': 'identity' },
    });
    const getBody = await get.arrayBuffer();
    const head = await fetch(url(FIXTURE_PATHS.script), {
      method: 'HEAD',
      headers: { 'accept-encoding': 'identity' },
    });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-length')).toBe(String(getBody.byteLength));
    expect(head.headers.get('etag')).toBe(get.headers.get('etag'));
    expect(head.headers.get('cache-control')).toBe(get.headers.get('cache-control'));
    expectSecurityHeaders(head);
    expect((await head.arrayBuffer()).byteLength).toBe(0);

    const missing = await fetch(url('/nowhere'), { method: 'HEAD' });
    expect(missing.status).toBe(404);
    expect((await missing.arrayBuffer()).byteLength).toBe(0);
  });
});

describe('brotli negotiation', () => {
  test('sends the brotli sibling only to a client that accepts br', async () => {
    const identityBytes = fixture.fileBytes('assets/main-Ab12Cd34.js');
    const compressed = await fetch(url(FIXTURE_PATHS.script), {
      headers: { 'accept-encoding': 'gzip, deflate, br' },
      decompress: false,
    });
    expect(compressed.headers.get('content-encoding')).toBe('br');
    const brotliBytes = new Uint8Array(await compressed.arrayBuffer());
    expect(brotliBytes.byteLength).toBeLessThan(identityBytes.byteLength);
    expect(new Uint8Array(brotliDecompressSync(brotliBytes))).toEqual(identityBytes);

    for (const acceptEncoding of ['gzip, deflate', 'br;q=0, gzip', 'identity']) {
      const identity = await fetch(url(FIXTURE_PATHS.script), {
        headers: { 'accept-encoding': acceptEncoding },
        decompress: false,
      });
      expect(identity.headers.get('content-encoding')).toBeNull();
      expect(identity.headers.get('etag')).not.toBe(compressed.headers.get('etag'));
      expect(new Uint8Array(await identity.arrayBuffer())).toEqual(identityBytes);
    }
  });

  test('compresses documents and the 404 page, never an already-compressed font', async () => {
    for (const target of ['/', '/security', '/missing', FIXTURE_PATHS.recording]) {
      const response = await fetch(url(target), {
        headers: { 'accept-encoding': 'br' },
        decompress: false,
      });
      expect(response.headers.get('content-encoding')).toBe('br');
      await response.arrayBuffer();
    }
    const font = await fetch(url(FIXTURE_PATHS.font), {
      headers: { 'accept-encoding': 'br' },
      decompress: false,
    });
    expect(font.headers.get('content-encoding')).toBeNull();
    expect(new Uint8Array(await font.arrayBuffer())).toEqual(
      fixture.fileBytes('fonts/Inter-Var.woff2'),
    );
  });

  test('a client without Accept-Encoding gets identity bytes', async () => {
    const response = await rawRequest(
      port,
      `GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('content-encoding')).toBeUndefined();
    expect(response.body).toBe(new TextDecoder().decode(fixture.fileBytes('index.html')));
  });
});

describe('conditional requests', () => {
  test('revalidates a representation by its entity tag', async () => {
    const first = await fetch(url('/'), {
      headers: { 'accept-encoding': 'br' },
      decompress: false,
    });
    await first.arrayBuffer();
    const etag = first.headers.get('etag') ?? '';
    expect(etag).toMatch(/^"[A-Za-z0-9_-]{22}"$/);

    for (const ifNoneMatch of [etag, `W/${etag}`, `"other", ${etag}`, '*']) {
      const revalidated = await fetch(url('/'), {
        headers: { 'accept-encoding': 'br', 'if-none-match': ifNoneMatch },
        decompress: false,
      });
      expect(revalidated.status).toBe(304);
      expect(revalidated.headers.get('etag')).toBe(etag);
      expect(revalidated.headers.get('content-type')).toBeNull();
      expect(revalidated.headers.get('cache-control')).toBe(first.headers.get('cache-control'));
      expectSecurityHeaders(revalidated);
    }

    const changed = await fetch(url('/'), {
      headers: { 'accept-encoding': 'identity', 'if-none-match': etag },
    });
    expect(changed.status).toBe(200);
    await changed.arrayBuffer();
  });

  test('never answers a missing path with 304', async () => {
    const response = await fetch(url('/missing'), { headers: { 'if-none-match': '*' } });
    expect(response.status).toBe(404);
    await response.arrayBuffer();
  });
});

describe('speculation rules', () => {
  test('every document names the rules, and nothing else does', async () => {
    for (const target of ['/', '/security', '/pricing']) {
      const response = await fetch(url(target));
      expect(response.headers.get('speculation-rules')).toBe('"/speculation-rules.json"');
      await response.arrayBuffer();
    }
    for (const target of [FIXTURE_PATHS.script, FIXTURE_PATHS.robots, '/speculation-rules.json']) {
      const response = await fetch(url(target));
      expect(response.headers.get('speculation-rules')).toBeNull();
      await response.arrayBuffer();
    }
  });

  test('the rules render the manifest’s routes ahead, and only those', async () => {
    const response = await fetch(url('/speculation-rules.json'));
    expect(response.status).toBe(200);
    // A browser refuses a rule set served as anything else.
    expect(response.headers.get('content-type')).toBe('application/speculationrules+json');
    expect(response.headers.get('cache-control')).toBe('public, max-age=0, s-maxage=31536000');
    expect(response.headers.get('cache-tag')).toBe('merkur-site-build');
    expectSecurityHeaders(response);
    expect(await response.json()).toEqual({
      // The checkout page is a route, and never rendered ahead.
      prerender: [{ where: { href_matches: ['/', '/security'] }, eagerness: 'conservative' }],
    });
  });

  test('a route is matched as itself, never as pattern syntax', () => {
    expect(JSON.parse(speculationRules(['/blog/what:now', '/a*b', '/(x)', '/{y}+']))).toEqual({
      prerender: [
        {
          where: { href_matches: ['/blog/what\\:now', '/a\\*b', '/\\(x\\)', '/\\{y\\}\\+'] },
          eagerness: 'conservative',
        },
      ],
    });
  });

  test('revalidates by entity tag like any other file', async () => {
    const first = await fetch(url('/speculation-rules.json'));
    const etag = first.headers.get('etag') ?? '';
    await first.arrayBuffer();
    const second = await fetch(url('/speculation-rules.json'), {
      headers: { 'if-none-match': etag },
    });
    expect(second.status).toBe(304);
  });
});

describe('paths that name no manifest entry', () => {
  test('dot segments, encoded dots, build files and near misses all get the 404 document', async () => {
    const notFoundBody = new TextDecoder().decode(fixture.fileBytes('404.html'));
    for (const target of [
      '/assets/../index.html',
      '/%2e%2e/%2e%2e/etc/passwd',
      '/assets/%2E%2E/site-manifest.json',
      '/assets/..%2f..%2fsite-manifest.json',
      '/assets/..%5c..%5cindex.html',
      '/site-manifest.json',
      '/index.html',
      '/index.html.br',
      '/assets/main-Ab12Cd34.js.br',
      '/assets/main-Ab12Cd34.js/',
      '//assets/main-Ab12Cd34.js',
      '/security/',
      '/SECURITY',
      '/analytics/script.js',
      '/analytics/site/tracking-config/abc123',
      '/go/',
      '/go/elsewhere',
      '/go/app/',
      '/go/%61pp',
      '/GO/app',
    ]) {
      const response = await rawRequest(
        port,
        `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`,
      );
      expect({ target, status: response.status }).toEqual({ target, status: 404 });
      expect(response.body).toBe(notFoundBody);
    }
  });
});

describe('methods', () => {
  test('refuses every method but GET and HEAD', async () => {
    for (const [method, target, allow] of [
      ['POST', '/', 'GET, HEAD'],
      ['POST', '/nowhere', 'GET, HEAD'],
      ['PUT', FIXTURE_PATHS.script, 'GET, HEAD'],
      ['DELETE', '/security', 'GET, HEAD'],
      ['OPTIONS', '/', 'GET, HEAD'],
      ['POST', '/healthz', 'GET, HEAD'],
      ['POST', '/analytics/track', 'GET, HEAD'],
      ['POST', '/go/app', 'GET, HEAD'],
    ] as const) {
      const response = await fetch(url(target), { method, body: 'x' });
      expect({ method, target, status: response.status }).toEqual({ method, target, status: 405 });
      expect(response.headers.get('allow')).toBe(allow);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expectSecurityHeaders(response);
      expect((await response.arrayBuffer()).byteLength).toBe(0);
    }
  });

  test('reports health with an empty 204', async () => {
    for (const method of ['GET', 'HEAD']) {
      const response = await fetch(url('/healthz'), { method });
      expect(response.status).toBe(204);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expectSecurityHeaders(response);
    }
  });
});

describe('links out', () => {
  test('each target leads where it names, never cached, whatever the link says of itself', async () => {
    for (const [target, location] of [
      ['/go/app?from=hero', `${APP_ORIGIN}/`],
      ['/go/app', `${APP_ORIGIN}/`],
      ['/go/waitlist-ultra?from=plan-ultra', `${APP_ORIGIN}/?waitlist=ultra`],
      ['/go/waitlist-mini?from=addon-mini&waitlist=ultra', `${APP_ORIGIN}/?waitlist=mini`],
      ['/go/github?from=footer', 'https://github.com/merkursh/merkur'],
      ['/go/issues?from=contact&utm_source=x', 'https://github.com/merkursh/merkur/issues'],
    ] as const) {
      for (const method of ['GET', 'HEAD']) {
        const response = await fetch(url(target), { method, redirect: 'manual' });
        expect({ target, method, status: response.status }).toEqual({
          target,
          method,
          status: 302,
        });
        expect(response.headers.get('location')).toBe(location);
        // Every press reaches the edge that counts it.
        expect(response.headers.get('cache-control')).toBe('no-store');
        expectSecurityHeaders(response);
        expect((await response.arrayBuffer()).byteLength).toBe(0);
      }
    }
  });
});
