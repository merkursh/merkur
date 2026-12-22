import { readFileSync } from 'node:fs';
import path from 'node:path';
import { MONTHLY_PRICE } from '@merkur/shared/api-schema';
import { type APIResponse, type BrowserContext, expect, type Page, test } from '@playwright/test';

import {
  CHECKOUT_ROUTE,
  parseSiteManifest,
  type SiteManifest,
} from '../../apps/site/server/manifest';

/**
 * merkur.sh as production serves it: the built pages and assets from the
 * compiled static server (`tests/e2e/start-site.ts`). `bun run test:e2e:site`
 * builds both first, against the production origins. The edge that counts
 * visits in production (`apps/site/edge`) is not in front of it: its counting
 * is unit-tested there.
 *
 * The app's origin is production's, `https://app.merkur.sh`, and nothing here
 * reaches it: the one test that follows a Start-a-trial link lands on a page
 * `page.route` answers, and the pricing section's question of what the
 * visitor is offered (`GET /api/billing/offer`) is answered by `answerOffer`.
 */

// Playwright runs from the repository root.
const ROOT = process.cwd();
const SITE_ORIGIN = 'https://merkur.sh';
const APP_ORIGIN = 'https://app.merkur.sh';
const NO_SUCH_PAGE = '/no-such-page';
const DESK = { width: 1440, height: 900 } as const;
const PHONE = { width: 390, height: 844 } as const;
const PHONE_DEVICE = { deviceScaleFactor: 2, isMobile: true, hasTouch: true } as const;

/**
 * What a first paint waits on, in bytes on the wire: the document with its
 * inlined stylesheet, and the one script it names. The shaders, their masks
 * and everything that moves are asked for after `load` and are not part of it.
 */
const FIRST_PAINT_BUDGET = 40_000;
/** What only the pictures and the motion fetch; none of it may be asked for before `load`. */
const AFTER_LOAD_RESOURCE =
  /\/assets\/(?:(?:motion|client|worker)-[^/]+\.js|(?:icon|word)-[^/]+\.webp)$/;

const REVALIDATED = 'public, max-age=0, s-maxage=31536000';
const IMMUTABLE = 'public, max-age=31536000, immutable';

const OFFER_URL = `${APP_ORIGIN}/api/billing/offer`;
/** A visitor Paddle cannot place, with Ultra's whole pool on sale. */
const UNPLACED = { country: null, currency: null, room: 4 } as const;

/** Answers the pricing section's offer read in `context` as the app server would. */
async function answerOffer(
  context: BrowserContext,
  answer: {
    readonly country: string | null;
    readonly currency: string | null;
    readonly room: number;
  },
): Promise<void> {
  await context.route(OFFER_URL, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      // The server allows the website's origin; here the website is served from the harness's.
      headers: { 'access-control-allow-origin': route.request().headers().origin ?? SITE_ORIGIN },
      body: JSON.stringify(answer),
    }),
  );
}

// A page reads as built unless a test places the visitor.
test.beforeEach(async ({ context }) => answerOffer(context, UNPLACED));

function readManifest(): SiteManifest {
  return parseSiteManifest(
    JSON.parse(readFileSync(path.join(ROOT, 'apps/site/dist/site-manifest.json'), 'utf8')),
  );
}

function manifestPath(manifest: SiteManifest, pattern: RegExp): string {
  const entry = manifest.files.find((file) => pattern.test(file.path));
  if (entry === undefined) throw new Error(`the manifest lists no ${pattern}`);
  return entry.path;
}

/** The pages a reader or a crawler is pointed at: all but the checkout page. */
function listedPages(manifest: SiteManifest): string[] {
  return Object.keys(manifest.routes).filter((route) => route !== CHECKOUT_ROUTE);
}

/** The fields every response of the site carries, whatever it is. */
function securityHeaders(manifest: SiteManifest): Record<string, string> {
  const styles = manifest.styleHashes.map((hash) => `'${hash}'`).join(' ');
  return {
    'content-security-policy': [
      "default-src 'none'",
      "script-src 'self' 'wasm-unsafe-eval'",
      "worker-src 'self'",
      `connect-src 'self' ${APP_ORIGIN}`,
      "img-src 'self'",
      "font-src 'self'",
      `style-src ${styles}`,
      "form-action 'none'",
      "base-uri 'none'",
      "frame-ancestors 'none'",
      'upgrade-insecure-requests',
    ].join('; '),
    'strict-transport-security': 'max-age=63072000; includeSubDomains',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'strict-origin-when-cross-origin',
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-resource-policy': 'same-origin',
    'permissions-policy':
      'accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=()',
    vary: 'Accept-Encoding',
  };
}

function expectHeaders(response: APIResponse, expected: Record<string, string | undefined>): void {
  const headers = response.headers();
  for (const [name, value] of Object.entries(expected)) {
    expect(headers[name], `${response.url()} ${name}`).toBe(value);
  }
  expect(headers['set-cookie'], `${response.url()} set-cookie`).toBeUndefined();
}

/** The header every page carries: its links to the page's sections and the blog, and the way in. */
/** Console errors, uncaught exceptions and CSP violations, from the first byte. */
async function watchFaults(page: Page): Promise<() => Promise<string[]>> {
  const faults: string[] = [];
  page.on('console', (message) => {
    // The browser logs a 404 for the document itself; that answer is the page under test.
    if (message.type() === 'error' && message.location().url !== page.url()) {
      faults.push(`console: ${message.text()}`);
    }
  });
  page.on('pageerror', (error) => faults.push(`pageerror: ${error.message}`));
  await page.addInitScript(() => {
    const seen: string[] = [];
    Object.defineProperty(window, '__cspViolations', { value: seen });
    document.addEventListener('securitypolicyviolation', (event) => {
      seen.push(`${event.effectiveDirective} ${event.blockedURI}`);
    });
  });
  return async () => {
    const violations = await page.evaluate(
      () => (window as unknown as { __cspViolations: string[] }).__cspViolations,
    );
    return [...faults, ...violations.map((violation) => `csp: ${violation}`)];
  };
}

/**
 * Counts the animation frames the page itself asks for, from the first byte, so
 * a loop started at any point is seen. The render worker's frames are its own.
 */
async function countFrames(page: Page): Promise<() => Promise<number>> {
  await page.addInitScript(() => {
    const state = { frames: 0 };
    Object.defineProperty(window, '__frames', { value: state });
    const request = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (callback) =>
      request((time) => {
        state.frames += 1;
        callback(time);
      });
  });
  return () =>
    page.evaluate(() => (window as unknown as { __frames: { frames: number } }).__frames.frames);
}

/** Settles once the page has loaded, painted, and started everything that moves. */
async function motionStarted(page: Page): Promise<void> {
  await expect(page.locator('html')).toHaveAttribute('data-faces', 'all');
}

test.describe('headers', () => {
  test('every page, a hashed script, a font, a picture, the 404 page and the health check', async ({
    request,
  }) => {
    const manifest = readManifest();
    const security = securityHeaders(manifest);
    const br = { 'accept-encoding': 'br' };

    for (const page of listedPages(manifest)) {
      const response = await request.get(page, { headers: br });
      expect(response.status(), page).toBe(200);
      expectHeaders(response, {
        ...security,
        'content-type': 'text/html; charset=utf-8',
        'cache-control': REVALIDATED,
        'content-encoding': 'br',
      });
      expect(response.headers().etag).toMatch(/^"[A-Za-z0-9_-]{22}"$/);
    }

    // The checkout page has its own policy: Paddle's frame, and still no form.
    const checkout = await request.get(CHECKOUT_ROUTE, { headers: br });
    expect(checkout.status(), CHECKOUT_ROUTE).toBe(200);
    const checkoutPolicy = checkout.headers()['content-security-policy'] ?? '';
    expect(checkoutPolicy).toContain(
      'frame-src https://buy.paddle.com https://sandbox-buy.paddle.com',
    );
    expect(checkoutPolicy).toContain("form-action 'none'");

    const identity = await request.get('/', { headers: { 'accept-encoding': 'identity' } });
    expectHeaders(identity, { 'content-encoding': undefined, 'cache-control': REVALIDATED });

    const script = await request.get(manifestPath(manifest, /^\/assets\/main-[^/]+\.js$/), {
      headers: br,
    });
    expect(script.status()).toBe(200);
    expectHeaders(script, {
      ...security,
      'content-type': 'text/javascript; charset=utf-8',
      'cache-control': IMMUTABLE,
      'content-encoding': 'br',
    });

    // A dedicated worker takes its policy from its own script's response.
    const worker = await request.get(manifestPath(manifest, /^\/assets\/worker-[^/]+\.js$/), {
      headers: br,
    });
    expect(worker.status()).toBe(200);
    expectHeaders(worker, { ...security, 'cache-control': IMMUTABLE, 'content-encoding': 'br' });

    for (const [pattern, contentType] of [
      [/^\/assets\/Geist-latin-[^/]+\.woff2$/, 'font/woff2'],
      [/^\/assets\/boxes-wide-[^/]+\.webp$/, 'image/webp'],
    ] as const) {
      const response = await request.get(manifestPath(manifest, pattern), { headers: br });
      expect(response.status()).toBe(200);
      // Already compressed; the build never gives either a brotli sibling.
      expectHeaders(response, {
        ...security,
        'content-type': contentType,
        'cache-control': IMMUTABLE,
        'content-encoding': undefined,
      });
    }

    const missing = await request.get(NO_SUCH_PAGE, { headers: br });
    expect(missing.status()).toBe(404);
    expectHeaders(missing, {
      ...security,
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'public, max-age=0, s-maxage=60',
      'content-encoding': 'br',
    });

    const health = await request.get('/healthz');
    expect(health.status()).toBe(204);
    expectHeaders(health, { ...security, 'cache-control': 'no-store' });
  });

  test('the site serves no installer: the page prints the app’s, which a release signs', async ({
    request,
  }) => {
    const response = await request.get('/install', { maxRedirects: 0 });

    expect(response.status()).toBe(404);
    expect(response.headers().location).toBeUndefined();
  });
});

test.describe('what a crawler reads', () => {
  test('robots names the sitemap, and the sitemap lists every page and nothing else', async ({
    request,
  }) => {
    const manifest = readManifest();

    const robots = await request.get('/robots.txt');
    expect(robots.status()).toBe(200);
    expect(await robots.text()).toContain(`Sitemap: ${SITE_ORIGIN}/sitemap.xml`);

    const sitemap = await request.get('/sitemap.xml');
    expect(sitemap.status()).toBe(200);
    const listed = [...(await sitemap.text()).matchAll(/<loc>([^<]+)<\/loc>/g)].map(
      (match) => match[1],
    );
    expect(listed.sort()).toEqual(
      listedPages(manifest)
        .map((route) => `${SITE_ORIGIN}${route}`)
        .sort(),
    );
  });

  test('llms.txt is the home page’s summary and questions, and links every other page', async ({
    request,
  }) => {
    const manifest = readManifest();

    const response = await request.get('/llms.txt', { headers: { 'accept-encoding': 'br' } });
    expect(response.status()).toBe(200);
    expectHeaders(response, {
      ...securityHeaders(manifest),
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': REVALIDATED,
      'content-encoding': 'br',
    });
    const text = await response.text();
    expect(text.startsWith('# Merkur\n\n> A terminal for your Mac and Linux machines')).toBe(true);
    expect(text).toContain('- **What do I install?** A small daemon');
    expect(text).toContain(`- App: ${APP_ORIGIN}/`);
    // Nothing a page leaves for the build to fill reaches the file unfilled.
    expect(text).not.toContain('[[');
    // The repository is linked too; only the site's own addresses are compared.
    const linked = [...text.matchAll(/\]\(([^)]+)\)/g)].flatMap((match) =>
      match[1]?.startsWith(`${SITE_ORIGIN}/`) ? [match[1]] : [],
    );
    expect(linked.sort()).toEqual(
      listedPages(manifest)
        .filter((route) => route !== '/')
        .map((route) => `${SITE_ORIGIN}${route}`)
        .sort(),
    );
  });

  test.describe('in the markup alone', () => {
    test.use({ javaScriptEnabled: false });

    for (const route of ['/', '/security', '/privacy', '/terms', '/contact']) {
      test(`${route} has one heading, its own address and a description`, async ({ page }) => {
        await page.goto(route);

        await expect(page.locator('h1')).toHaveCount(1);
        await expect(page.locator('h1')).toBeVisible();
        await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
          'href',
          `${SITE_ORIGIN}${route}`,
        );
        expect((await page.title()).length).toBeGreaterThan(10);
        const description = await page.locator('meta[name="description"]').getAttribute('content');
        expect(description?.length ?? 0).toBeGreaterThan(50);
        await expect(page.locator('meta[property="og:url"]')).toHaveAttribute(
          'content',
          `${SITE_ORIGIN}${route}`,
        );
        await expect(page.locator('meta[name="robots"][content*="noindex"]')).toHaveCount(0);
      });
    }

    test('the page nobody asked for is kept out of the index', async ({ page }) => {
      await page.goto(NO_SUCH_PAGE);

      await expect(page.locator('h1')).toHaveCount(1);
      await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', /noindex/);
      await expect(page.locator('link[rel="canonical"]')).toHaveCount(0);
      // What the worker draws is in the markup: the number, the line and the orb held on it.
      await expect(page.locator('[data-liquid="lost"]')).toHaveText('404');
      const sky = page.locator('[data-retrograde]');
      await expect(sky.locator('[data-retrograde-line] path')).toHaveAttribute('d', /^M0 1H/);
      await expect
        .poll(() => sky.locator('img').evaluate((image: HTMLImageElement) => image.naturalWidth))
        .toBeGreaterThan(0);
      await expect(sky.locator('[data-retrograde-word]')).toBeVisible();
    });

    test('the home page says everything without script: copy, pictures and every answer', async ({
      page,
    }) => {
      await page.setViewportSize(DESK);
      await page.goto('/');

      await expect(page.locator('h1')).toContainText('Your terminal');
      // Every section a visitor can scroll to has its heading in the markup.
      expect(await page.locator('h2').count()).toBeGreaterThanOrEqual(6);
      // The figures a shader draws over are words in the page.
      await expect(page.locator('[data-liquid="one"]')).toHaveText('1');
      await expect(page.locator('[data-liquid="agpl"]')).toHaveText('AGPL-3.0');
      // The pictures a worker draws are stills until it does.
      for (const still of await page.locator('picture.still img').all()) {
        await still.scrollIntoViewIfNeeded();
        await expect
          .poll(() => still.evaluate((image: HTMLImageElement) => image.naturalWidth))
          .toBeGreaterThan(0);
      }
      const questions = page.locator('details[data-question]');
      expect(await questions.count()).toBeGreaterThanOrEqual(6);
      for (const question of await questions.all()) {
        expect((await question.textContent())?.trim().length ?? 0).toBeGreaterThan(80);
      }
    });

    test('the structured data names the product and repeats the page’s own questions', async ({
      page,
    }) => {
      await page.goto('/');

      const blocks = await page.locator('script[type="application/ld+json"]').allTextContents();
      expect(blocks.length).toBeGreaterThan(0);
      const nodes = blocks.flatMap((block) => {
        const parsed = JSON.parse(block) as Record<string, unknown>;
        const graph = parsed['@graph'];
        return Array.isArray(graph) ? (graph as Record<string, unknown>[]) : [parsed];
      });
      const types = nodes.map((node) => node['@type']);
      for (const type of ['Organization', 'WebSite', 'SoftwareApplication', 'FAQPage']) {
        expect(types).toContain(type);
      }
      const faq = nodes.find((node) => node['@type'] === 'FAQPage');
      const entities = (faq?.mainEntity ?? []) as { name: string }[];
      const asked = entities.map((entity) => entity.name);
      expect(asked.length).toBeGreaterThan(0);
      // The question's own words; the mark beside them is not part of it.
      const shown = await page.locator('details[data-question] summary > span').allTextContents();
      expect(asked).toEqual(shown.map((text) => text.trim()));
    });
  });
});

test.describe('what a visit leaves', () => {
  test('a page keeps nothing in the browser, asks another origin only where Paddle bills it, and leaves through /go', async ({
    browser,
    baseURL,
  }) => {
    const context = await browser.newContext({ baseURL, viewport: DESK });
    await answerOffer(context, { country: 'DE', currency: 'EUR', room: 4 });
    const page = await context.newPage();
    const elsewhere: string[] = [];
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (url.origin !== baseURL && url.protocol !== 'data:' && url.protocol !== 'blob:') {
        elsewhere.push(request.url());
      }
    });
    await page.route(`${APP_ORIGIN}/`, (route) =>
      route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>app' }),
    );
    await page.goto('/?utm_source=e2e');
    await motionStarted(page);

    // Nothing that only moves is asked for before the window's load event.
    const timing = await page.evaluate(() => {
      const navigation = performance.getEntriesByType('navigation')[0] as
        | PerformanceNavigationTiming
        | undefined;
      if (navigation === undefined) throw new Error('no navigation entry');
      return {
        loadStart: navigation.loadEventStart,
        resources: (performance.getEntriesByType('resource') as PerformanceResourceTiming[]).map(
          (entry) => ({ path: new URL(entry.name).pathname, start: entry.startTime }),
        ),
      };
    });
    const late = timing.resources.filter((entry) => AFTER_LOAD_RESOURCE.test(entry.path));
    expect(late.length).toBeGreaterThan(0);
    for (const entry of late) {
      expect(entry.start, entry.path).toBeGreaterThanOrEqual(timing.loadStart);
    }

    // What the privacy policy says the browser keeps: nothing, not even a visitor id.
    const storage = await page.evaluate(async () => ({
      local: Object.keys(localStorage).sort(),
      session: Object.keys(sessionStorage),
      cookie: document.cookie,
      databases: (await indexedDB.databases()).map((database) => database.name),
    }));
    expect(storage).toEqual({ local: [], session: [], cookie: '', databases: [] });
    expect(await context.cookies()).toEqual([]);
    // Fonts, pictures and scripts all come from the site's own origin; the one
    // request elsewhere is the pricing section's, to the app server.
    await expect(page.locator(':root[data-billed="eur"]')).toHaveCount(1);
    expect(elsewhere).toEqual([OFFER_URL]);

    // A call to action leaves through the site's own link out, which leads to the app.
    const leaving = page.waitForResponse((response) =>
      new URL(response.url()).pathname.startsWith('/go/'),
    );
    await page.locator('a[href="/go/app?from=hero"]').click();
    const out = await leaving;
    expect(out.status()).toBe(302);
    expect(out.headers()['cache-control']).toBe('no-store');
    await page.waitForURL(`${APP_ORIGIN}/`);
    await context.close();
  });

  test('the browser reads the rules a document names, and renders ahead the page a link is pressed on', async ({
    browser,
    baseURL,
  }) => {
    const context = await browser.newContext({ baseURL, viewport: DESK });
    await answerOffer(context, UNPLACED);
    const page = await context.newPage();
    const preload = await context.newCDPSession(page);
    const ruleSets: {
      readonly url?: string;
      readonly errorType?: string;
      readonly sourceText: string;
    }[] = [];
    preload.on('Preload.ruleSetUpdated', (update) => ruleSets.push(update.ruleSet));
    const attempted = new Promise<string>((resolve) => {
      preload.on('Preload.prerenderStatusUpdated', (update) =>
        resolve(new URL(update.key.url).pathname),
      );
    });
    await preload.send('Preload.enable');
    await page.goto('/');

    await expect.poll(() => ruleSets.length).toBe(1);
    const [ruleSet] = ruleSets;
    expect(new URL(ruleSet?.url ?? '').pathname).toBe('/speculation-rules.json');
    // Absent when the browser took every rule as written.
    expect(ruleSet?.errorType).toBeUndefined();
    // Every page the site has, in the manifest's order, and no address that is not one.
    expect(JSON.parse(ruleSet?.sourceText ?? '')).toEqual({
      prerender: [
        { where: { href_matches: listedPages(readManifest()) }, eagerness: 'conservative' },
      ],
    });

    // Pressing a link to a route is what asks for it; resting on it is not. A browser
    // under automation refuses to render ahead, so the attempt is the evidence, not its
    // outcome.
    const link = page.locator('a.sec-more');
    await link.scrollIntoViewIfNeeded();
    await link.hover();
    const box = await link.boundingBox();
    if (box === null) throw new Error('the security model link has no box');
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    expect(await attempted).toBe('/security');
    await context.close();
  });
});

test.describe('pricing', () => {
  test.use({ viewport: DESK });

  test("states the server's plans, each leaving for the app through its own link", async ({
    page,
  }) => {
    await page.goto('/#pricing');
    const plans = page.locator('#pricing .plan');
    await expect(plans).toHaveCount(3);
    await expect(plans.locator('.plan-name')).toHaveText(['Trial', 'Pro', 'Ultra']);
    // A visitor Paddle cannot place reads both currencies.
    await expect(plans.locator('.plan-n')).toHaveText(
      ['$0', `$${MONTHLY_PRICE.pro}`, `$${MONTHLY_PRICE.ultra}`],
      { useInnerText: true },
    );
    await expect(plans.locator('.plan-eur')).toHaveText(
      [`€${MONTHLY_PRICE.pro} in Europe`, `€${MONTHLY_PRICE.ultra} in Europe`],
      { useInnerText: true },
    );
    expect(
      await plans
        .locator('.plan-cta')
        .evaluateAll((links) => links.map((link) => link.getAttribute('href'))),
    ).toEqual(['/go/app?from=plan-trial', '/go/app?from=plan-pro', '/go/app?from=plan-ultra']);
    await expect(page.locator('header nav.top-links a[href="/#pricing"]')).toHaveText('Pricing');
  });

  for (const { country, currency, symbol } of [
    { country: 'DE', currency: 'EUR', symbol: '€' },
    { country: 'US', currency: 'USD', symbol: '$' },
    { country: 'JP', currency: 'JPY', symbol: '$' },
  ] as const) {
    test(`reads in ${symbol} alone for a visitor Paddle bills in ${currency}`, async ({
      context,
      page,
    }) => {
      await context.unrouteAll();
      await answerOffer(context, { country, currency, room: 4 });
      await page.goto('/#pricing');
      const plans = page.locator('#pricing .plan');
      await expect(plans.locator('.plan-n')).toHaveText(
        [`${symbol}0`, `${symbol}${MONTHLY_PRICE.pro}`, `${symbol}${MONTHLY_PRICE.ultra}`],
        { useInnerText: true },
      );
      await expect(plans.locator('.plan-eur')).toHaveText(
        ['Your local price', 'Your local price'],
        { useInnerText: true },
      );
      await expect(page.locator('#pricing')).not.toContainText(symbol === '€' ? '$' : '€', {
        useInnerText: true,
      });
    });
  }

  test('offers Ultra and Mini boxes while a whole pool is on sale, as built', async ({ page }) => {
    await page.goto('/#pricing');
    const ultra = page.locator('#pricing .plan-ultra');
    await expect(ultra.locator('.plan-cta')).toBeVisible();
    await expect(page.locator('#pricing .sold-out')).toHaveCount(2);
    for (const note of await page.locator('#pricing .sold-out').all())
      await expect(note).toBeHidden();
  });

  test('says Ultra is sold out in place of its link while less than its pool is on sale', async ({
    context,
    page,
  }) => {
    await context.unrouteAll();
    await answerOffer(context, { ...UNPLACED, room: 3 });
    await page.goto('/#pricing');
    const ultra = page.locator('#pricing .plan-ultra');
    await expect(ultra.locator('.sold-out-ultra')).toBeVisible();
    await expect(ultra.locator('.plan-cta')).toBeHidden();
    // A Mini box's room is still on sale, as the add-on.
    await expect(page.locator('#pricing .sold-out-mini')).toBeHidden();
    await expect(page.locator('#pricing .addon-cta')).toBeVisible();
    await expect(page.locator('#pricing .plan-cta')).toHaveCount(3);
    // Ultra's dialog starts on the email; the trial is its other way in.
    await ultra.getByRole('button', { name: 'Tell me when Ultra is back' }).click();
    const dialog = page.getByRole('dialog', { name: 'Tell me when Ultra is back' });
    await expect(dialog.getByLabel('Your email address')).toBeFocused();
    await expect(dialog.getByRole('link', { name: 'Start a free trial' })).toHaveAttribute(
      'href',
      '/go/waitlist-ultra?from=plan-ultra',
    );
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  });

  test('offers the Mini box add-on as sold out too once no room is left', async ({
    context,
    page,
  }) => {
    await context.unrouteAll();
    await answerOffer(context, { ...UNPLACED, room: 0 });
    await page.goto('/#pricing');
    await expect(page.locator('#pricing .sold-out-ultra')).toBeVisible();
    await expect(page.locator('#pricing .sold-out-mini')).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Tell me when Mini boxes are back' }),
    ).toBeVisible();
    await expect(page.locator('#pricing .plan-ultra .plan-cta')).toBeHidden();
    await expect(page.locator('#pricing .addon-cta')).toBeHidden();
    // Pro itself, its machines, is still on sale.
    await expect(page.locator('#pricing a[href="/go/app?from=plan-pro"]')).toBeVisible();
  });

  test('puts a confirmed address on the waitlist for sold-out room', async ({ context, page }) => {
    await context.unrouteAll();
    await answerOffer(context, { ...UNPLACED, room: 0 });
    const posted: { readonly path: string; readonly body: string }[] = [];
    await context.route(`${APP_ORIGIN}/api/waitlist**`, (route) => {
      const request = route.request();
      posted.push({ path: new URL(request.url()).pathname, body: request.postData() ?? '' });
      const wrong = request.postData()?.includes('code=000000') === true;
      return route.fulfill({
        status: wrong ? 409 : 204,
        headers: { 'access-control-allow-origin': request.headers().origin ?? SITE_ORIGIN },
        body: wrong ? JSON.stringify({ error: 'code_invalid' }) : '',
      });
    });
    await page.goto('/#pricing');
    const opener = page.getByRole('button', { name: 'Tell me when Mini boxes are back' });
    await opener.click();
    const dialog = page.getByRole('dialog', { name: 'Tell me when Mini boxes are back' });
    // A Mini box is bought from an account, so the dialog starts on it: it leads
    // to the app with the room named.
    const account = dialog.getByRole('link', { name: 'Sign in to join' });
    await expect(account).toBeFocused();
    await expect(account).toHaveAttribute('href', '/go/waitlist-mini?from=addon-mini');
    const form = dialog.locator('form');
    const address = form.getByLabel('Your email address');
    await address.fill('visitor@example.com');
    await form.getByRole('button', { name: 'Join the waitlist' }).click();
    const code = form.getByLabel('The six-digit code we emailed you');
    await expect(code).toBeFocused();
    await code.fill('000000');
    await form.getByRole('button', { name: 'Confirm' }).click();
    await expect(form.getByText('That code is wrong or has expired.')).toBeVisible();
    await expect(code).toHaveAttribute('aria-invalid', 'true');
    await code.fill('123 456');
    await form.getByRole('button', { name: 'Confirm' }).click();
    await expect(form.locator('.wl-done')).toBeFocused();
    await expect(form.getByText('That code is wrong or has expired.')).toBeHidden();
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(dialog).toBeHidden();
    await expect(opener).toBeFocused();
    expect(posted).toEqual([
      { path: '/api/waitlist', body: 'address=visitor%40example.com&room=mini' },
      { path: '/api/waitlist/confirm', body: 'address=visitor%40example.com&code=000000' },
      { path: '/api/waitlist/confirm', body: 'address=visitor%40example.com&code=123456' },
    ]);
  });
});

for (const { name, viewport, device } of [
  { name: '1440', viewport: DESK, device: {} },
  { name: '390', viewport: PHONE, device: PHONE_DEVICE },
] as const) {
  test.describe(`at ${name}`, () => {
    test.use({ viewport, ...device });

    for (const at of ['/', '/security', '/privacy', '/terms', '/contact', NO_SUCH_PAGE]) {
      test(`${at} has no fault and no sideways scroll, top to bottom`, async ({ page }) => {
        const faults = await watchFaults(page);
        await page.goto(at);
        await motionStarted(page);
        // Bring every section on screen once, so each picture and scene starts.
        const height = await page.evaluate(() => document.documentElement.scrollHeight);
        for (let y = 0; y < height; y += viewport.height) {
          await page.evaluate((top) => window.scrollTo(0, top), y);
          await page.waitForTimeout(120);
        }
        const widths = await page.evaluate(() => ({
          scroll: document.documentElement.scrollWidth,
          client: document.documentElement.clientWidth,
        }));
        // The page keeps a scrollbar's room, which a hidden scrollbar leaves out of what scrolls.
        expect(widths.scroll).toBeLessThanOrEqual(widths.client);
        expect(await faults()).toEqual([]);
      });
    }

    test('the first paint is within its budget, and nothing that moves is in it', async ({
      page,
    }) => {
      await page.goto('/');
      await page.waitForLoadState('load');
      const before = await page.evaluate(() => {
        const navigation = performance.getEntriesByType(
          'navigation',
        )[0] as PerformanceNavigationTiming;
        return {
          document: navigation.transferSize,
          resources: (performance.getEntriesByType('resource') as PerformanceResourceTiming[])
            .filter((entry) => entry.startTime < navigation.loadEventStart)
            .map((entry) => ({
              path: new URL(entry.name).pathname,
              kind: entry.initiatorType,
              bytes: entry.transferSize,
            })),
        };
      });
      expect(before.resources.filter((entry) => AFTER_LOAD_RESOURCE.test(entry.path))).toEqual([]);
      const scripts = before.resources.filter((entry) => entry.path.endsWith('.js'));
      const firstPaint = before.document + scripts.reduce((sum, entry) => sum + entry.bytes, 0);
      expect(firstPaint).toBeGreaterThan(0);
      expect(firstPaint).toBeLessThanOrEqual(FIRST_PAINT_BUDGET);
    });

    test('the headline is the largest paint, and the first frame has it', async ({ page }) => {
      await page.goto('/');
      // A headline that rises from nothing is reported when its animation ends,
      // so the paints are read once it has, and a frame has followed.
      const paints = await page.evaluate(async () => {
        const headline = document.querySelector('h1');
        if (headline === null) throw new Error('no headline');
        await Promise.all(headline.getAnimations().map((animation) => animation.finished));
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const largest = await new Promise<PerformanceEntry | undefined>((resolve) => {
          new PerformanceObserver((list, observer) => {
            observer.disconnect();
            resolve(list.getEntries().at(-1));
          }).observe({ type: 'largest-contentful-paint', buffered: true });
        });
        return {
          first: performance.getEntriesByName('first-contentful-paint')[0]?.startTime,
          largest: largest?.startTime,
          element:
            largest !== undefined && 'element' in largest && largest.element instanceof Element
              ? largest.element.tagName
              : undefined,
        };
      });
      expect(paints.element).toBe('H1');
      expect(paints.first).toBeGreaterThan(0);
      expect(paints.largest).toBe(paints.first);
    });
  });
}

test.describe('what moves', () => {
  test.use({ viewport: DESK });

  test('one worker draws every picture, and the page itself asks for no frames at rest', async ({
    page,
  }) => {
    const frames = await countFrames(page);
    await page.goto('/');
    await motionStarted(page);

    // The orb's still gives way to the worker's canvas once it has drawn.
    await expect(page.locator('header canvas').first()).toBeVisible();
    await expect.poll(() => page.workers().length).toBe(1);

    await page.locator('#boxes').scrollIntoViewIfNeeded();
    await expect(page.locator('#boxes [data-drawn]')).toHaveCount(1);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(600);

    // At rest at the top of the page: the hero plays on timers and the
    // compositor, the worker owns the only frame loop.
    const before = await frames();
    await page.waitForTimeout(1_000);
    expect((await frames()) - before).toBe(0);
    expect(page.workers()).toHaveLength(1);
  });

  test('on the page nobody asked for the worker takes the orb along its line, and the page asks for no frames', async ({
    page,
  }) => {
    const frames = await countFrames(page);
    const faults = await watchFaults(page);
    await page.goto(NO_SUCH_PAGE);
    await motionStarted(page);

    // The canvas takes the place of the orb the still holds at the top of the loop.
    const sky = page.locator('[data-retrograde]');
    await expect(sky).toHaveAttribute('data-drawn', '');
    await expect(sky.locator('img')).toBeHidden();
    await expect(page.locator('[data-liquid="lost"] canvas')).toBeVisible();
    await expect.poll(() => page.workers().length).toBe(1);

    // The word goes when the orb sets out from the edge again, and is back once it turns.
    const word = sky.locator('[data-retrograde-word]');
    await expect(word).toHaveCSS('opacity', '0');
    await expect(word).toHaveCSS('opacity', '1');

    const before = await frames();
    await page.waitForTimeout(1_000);
    expect((await frames()) - before).toBe(0);
    expect(await faults()).toEqual([]);
  });

  test('a reader who asked for reduced motion finds the orb held at the top of its loop', async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(NO_SUCH_PAGE);
    await motionStarted(page);
    await page.waitForTimeout(600);

    expect(page.workers()).toEqual([]);
    const sky = page.locator('[data-retrograde]');
    await expect(sky).not.toHaveAttribute('data-drawn', /.*/);
    await expect(sky.locator('img')).toBeVisible();
    await expect(sky.locator('[data-retrograde-word]')).toHaveCSS('opacity', '1');
  });

  test('the pictures follow the layout when the window takes a new width', async ({ page }) => {
    const faults = await watchFaults(page);
    await page.goto('/');
    await motionStarted(page);
    const figure = page.locator('[data-liquid="one"]');
    await figure.scrollIntoViewIfNeeded();
    const word = figure.locator('canvas');
    await expect(word).toBeVisible();
    const width = () => word.evaluate((canvas) => canvas.getBoundingClientRect().width);
    const wide = await width();

    await page.setViewportSize(PHONE);
    // The figure is set smaller on a phone, and the canvas over it takes that size.
    await expect.poll(width).toBeLessThan(wide);
    await expect(figure).toHaveAttribute('data-drawn', '');
    await page.locator('#boxes').scrollIntoViewIfNeeded();
    await expect(page.locator('#boxes [data-drawn]')).toHaveCount(1);
    const fills = await page.locator('#boxes canvas').evaluate((canvas) => {
      const box = canvas.getBoundingClientRect();
      const parent = canvas.parentElement?.getBoundingClientRect();
      return parent !== undefined && Math.abs(box.width - parent.width) < 1;
    });
    expect(fills).toBe(true);
    expect(page.workers()).toHaveLength(1);
    expect(await faults()).toEqual([]);
  });

  test('a reader who asked for reduced motion gets the page at rest, with its stills', async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const faults = await watchFaults(page);
    await page.goto('/');
    await motionStarted(page);

    await expect(page.locator('[data-term]').first()).toHaveAttribute('data-s', '5');
    expect(page.workers()).toEqual([]);
    await expect(page.locator('img[data-orb]').first()).toBeVisible();
    await expect(page.locator('[data-drawn]')).toHaveCount(0);
    // The controls still work: a second security pane opens when asked.
    await page.locator('#boxes').scrollIntoViewIfNeeded();
    const tabs = page.locator('[data-sec] [role="tab"]');
    await tabs.nth(1).click();
    await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
    expect(await faults()).toEqual([]);
  });

  test('a question opens on a click and closes on the next, and settles as a plain details', async ({
    page,
  }) => {
    const faults = await watchFaults(page);
    await page.goto('/');
    await motionStarted(page);
    const question = page.locator('#what-do-i-install');
    await question.scrollIntoViewIfNeeded();
    const summary = question.locator('summary');
    const isOpen = () => question.evaluate((details: HTMLDetailsElement) => details.open);
    const settled = () =>
      question.evaluate(
        (details: HTMLDetailsElement) =>
          details.style.height === '' && details.style.overflow === '',
      );

    await summary.click();
    await expect.poll(isOpen).toBe(true);
    await expect(question.locator('p')).toBeVisible();
    await expect.poll(settled).toBe(true);

    // Shut only once the close has played, and nothing of the spring is left on it.
    await summary.click();
    await expect.poll(isOpen).toBe(false);
    await expect.poll(settled).toBe(true);
    await expect(question).not.toHaveAttribute('data-closing', /.*/);

    // Clicks faster than the spring end where the last one pointed.
    for (let click = 0; click < 5; click += 1) await summary.click();
    await expect.poll(isOpen).toBe(true);
    await expect.poll(settled).toBe(true);
    expect(await faults()).toEqual([]);
  });

  test('copying the install command says so and moves nothing beside it', async ({
    page,
    context,
  }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.goto('/');
    await motionStarted(page);
    const row = page.locator('.closing-actions');
    await row.scrollIntoViewIfNeeded();
    const copy = row.locator('[data-copy]');
    const places = () =>
      row.evaluate((element) =>
        [...element.querySelectorAll('.btn-site, .cmd, [data-copy]')].map((part) => {
          const box = part.getBoundingClientRect();
          return [Math.round(box.left), Math.round(box.width)];
        }),
      );
    const before = await places();

    await copy.click();
    await expect(copy).toHaveText('Copied');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      'curl -fsSL https://app.merkur.sh/install | sh',
    );
    // Its press has sprung back before the row is measured again.
    await expect
      .poll(() => copy.evaluate((button) => getComputedStyle(button).transform))
      .toMatch(/^(none|matrix\(1, 0, 0, 1, 0, 0\))$/);
    expect(await places()).toEqual(before);
    await expect(copy).toHaveText('Copy');
    expect(await places()).toEqual(before);
  });

  test('the contact page copies its address, says so, and marks its own link in the footer', async ({
    page,
    context,
  }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.goto('/contact');
    await motionStarted(page);
    await expect(page.locator('footer a[aria-current="page"]')).toHaveAttribute('href', '/contact');
    const copy = page.locator('.mail [data-copy]');
    const width = () => copy.evaluate((button) => Math.round(button.getBoundingClientRect().width));
    const before = await width();

    await copy.click();
    await expect(copy).toHaveText('Copied');
    await expect(copy).toHaveAttribute('data-copied', '');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      await page.locator('.imprint-mail a').textContent(),
    );
    await expect
      .poll(() => copy.evaluate((button) => getComputedStyle(button).transform))
      .toMatch(/^(none|matrix\(1, 0, 0, 1, 0, 0\))$/);
    expect(await width()).toBe(before);
    await expect(copy).toHaveText('Copy address');
    await expect(copy).not.toHaveAttribute('data-copied', /.*/);
  });

  test('a question named by the address opens on its answer', async ({ page }) => {
    await page.goto('/#what-does-it-cost');

    const question = page.locator('#what-does-it-cost');
    await expect(question).toHaveAttribute('open', '');
  });
});
