import { Elysia } from 'elysia';

/**
 * The routes the public website calls: checkout's read of Paddle.js's token,
 * the pricing section's read of what the visitor is offered, and its
 * waitlist's two posts, an address and the code mailed to it.
 */
const WEBSITE_PATHS = [
  '/api/billing/paddle',
  '/api/billing/offer',
  '/api/waitlist',
  '/api/waitlist/confirm',
] as const;
const SLASH = 0x2f;
const QUESTION_MARK = 0x3f;

/**
 * Cross-origin access for the routes the public website calls.
 *
 * The website calls each with a CORS simple request: a plain GET, or a POST
 * of a form (`application/x-www-form-urlencoded`), no custom header, no
 * credentials. The browser
 * sends no preflight for it, so this server answers no `OPTIONS`; what the
 * browser does check is that the answer names the website in
 * `Access-Control-Allow-Origin`. Every answer on the path carries it, errors
 * included, so the page can tell a refusal from a network failure.
 *
 * A request hook rather than a route hook, so it runs before anything can
 * fail. The allowed origin is the configured one, never a reflection of the
 * request, and credentials are never allowed.
 *
 * Registered ahead of `apiErrorPlugin`, like the security headers, so it sits
 * in front of every route and every error the app answers on this path.
 */
export function websiteCorsPlugin(siteOrigin: string) {
  return new Elysia({ name: 'website-cors' }).onRequest(({ request, set }) => {
    if (!isWebsiteUrl(request.url)) return;
    set.headers['access-control-allow-origin'] = siteOrigin;
    set.headers.vary = 'Origin';
  });
}

/**
 * Whether a request URL names one of the website's routes the way the router matches
 * it: the raw path, undecoded, exactly or with the one trailing slash the
 * app's non-strict routing also sends to the route, and with any query.
 *
 * Compared in place rather than through `new URL`, because the hook runs for
 * every request the server answers.
 */
function isWebsiteUrl(url: string): boolean {
  const start = url.indexOf('/', url.indexOf('//') + 2);
  if (start === -1) return false;
  return WEBSITE_PATHS.some((path) => {
    if (!url.startsWith(path, start)) return false;
    let end = start + path.length;
    if (url.charCodeAt(end) === SLASH) end += 1;
    return end === url.length || url.charCodeAt(end) === QUESTION_MARK;
  });
}
