/**
 * What the edge in front of merkur.sh counts, and what it tells Rybbit of it.
 *
 * The site runs no analytics in the browser: nothing is read from or stored on
 * the visitor's device. The Cloudflare Worker (`worker.ts`) sees each request
 * on its way to the cache and the site, and reports to Rybbit what the request
 * itself carries: the address and user agent the browser sent, the page, the
 * page it came from, its language, and the campaign the address names.
 *
 * Counted, once each:
 * - a page view: a navigation the site answered with a page (200), or the edge
 *   confirmed the browser's copy of (304);
 * - a link out: a navigation to `/go/<target>` the site answered by sending
 *   the visitor on (302), as the event `go_<target>`.
 *
 * Not counted: anything a document did not navigate to (assets, a fetch), a
 * prefetch, a page rendered ahead of another site's link, a missing page, and
 * a request with no user agent. Chromium renders a page of this site ahead
 * only once a link to it is pressed (`server/site-server.ts`), so a page
 * rendered ahead of this site's own link is counted as the visit it all but
 * always becomes.
 */

/** The query parameters of a campaign link; every other parameter stays out of Rybbit. */
const CAMPAIGN_PARAMETER = /^utm_[a-z]+$/;
/** What a `from` names: a section of a page, as the site's own links spell it. */
const LINK_SOURCE = /^[a-z0-9-]{1,32}$/;
const GO_PREFIX = '/go/';
/** Rybbit refuses a longer user agent or language, and the event with it. */
const MAX_USER_AGENT_LENGTH = 512;
const MAX_LANGUAGE_LENGTH = 35;

export type Count =
  | { readonly kind: 'pageview' }
  | { readonly kind: 'link'; readonly target: string; readonly from: string | null };

/** What the site answered: its status and, for a page, its type. */
export interface Answer {
  readonly status: number;
  readonly contentType: string | null;
}

/** Whether, and as what, a request the site answered is counted. */
export function countOf(request: Request, answer: Answer): Count | null {
  if (request.method !== 'GET') return null;
  const headers = request.headers;
  if ((headers.get('user-agent') ?? '') === '') return null;
  const url = new URL(request.url);
  if (!isNavigation(headers, url)) return null;
  if (url.pathname.startsWith(GO_PREFIX)) {
    if (answer.status !== 302) return null;
    const from = url.searchParams.get('from');
    return {
      kind: 'link',
      target: url.pathname.slice(GO_PREFIX.length),
      from: from !== null && LINK_SOURCE.test(from) ? from : null,
    };
  }
  const page =
    answer.status === 304 ||
    (answer.status === 200 && (answer.contentType ?? '').startsWith('text/html'));
  return page ? { kind: 'pageview' } : null;
}

/**
 * A document's own navigation: the browser says so in `Sec-Fetch-*`, and one
 * too old to say so asks for HTML. A prefetch is a guess and never counted; a
 * prerender is counted when this site's own page asked for it.
 */
function isNavigation(headers: Headers, url: URL): boolean {
  const purpose = headers.get('sec-purpose') ?? '';
  if (purpose.includes('prefetch')) {
    if (!purpose.includes('prerender')) return false;
    if (!sameSite(headers.get('referer'), url)) return false;
  }
  const destination = headers.get('sec-fetch-dest');
  const mode = headers.get('sec-fetch-mode');
  if (destination === null && mode === null) {
    return (headers.get('accept') ?? '').includes('text/html');
  }
  return destination === 'document' && mode === 'navigate';
}

function sameSite(referer: string | null, url: URL): boolean {
  if (referer === null) return false;
  try {
    return new URL(referer).host === url.host;
  } catch {
    return false;
  }
}

/** A body of Rybbit's `/api/track`, as its trusted ingestion takes one. */
export interface RybbitTrackBody {
  readonly site_id: string;
  readonly type: 'pageview' | 'custom_event';
  readonly hostname: string;
  readonly pathname: string;
  readonly user_agent: string;
  ip_address?: string;
  querystring?: string;
  referrer?: string;
  language?: string;
  event_name?: string;
  /** Rybbit takes an event's properties as a JSON string. */
  properties?: string;
}

/** What Rybbit is told of a counted request. */
export function trackBody(request: Request, count: Count, siteId: string): RybbitTrackBody {
  const headers = request.headers;
  const url = new URL(request.url);
  const referer = headers.get('referer');
  const body: RybbitTrackBody = {
    site_id: siteId,
    type: count.kind === 'pageview' ? 'pageview' : 'custom_event',
    hostname: url.hostname,
    // A link out happened on the page it was pressed on.
    pathname: count.kind === 'pageview' ? url.pathname : sourcePath(referer, url),
    user_agent: (headers.get('user-agent') ?? '').slice(0, MAX_USER_AGENT_LENGTH),
  };
  // Cloudflare's own header, which a client cannot set past it.
  const address = headers.get('cf-connecting-ip');
  if (address !== null) body.ip_address = address;
  const campaign = campaignQuery(url);
  if (campaign !== '') body.querystring = campaign;
  if (referer !== null) body.referrer = referer;
  const language = firstLanguage(headers.get('accept-language'));
  if (language !== null) body.language = language;
  if (count.kind === 'link') {
    body.event_name = `go_${count.target}`;
    if (count.from !== null) body.properties = JSON.stringify({ from: count.from });
  }
  return body;
}

/** The path of this site's page a link was pressed on, or `/` when it came from elsewhere. */
function sourcePath(referer: string | null, url: URL): string {
  if (referer === null || !sameSite(referer, url)) return '/';
  return new URL(referer).pathname;
}

/** `?utm_source=…&…`: the campaign parameters alone, in the address's order. */
function campaignQuery(url: URL): string {
  const campaign = new URLSearchParams();
  for (const [name, value] of url.searchParams) {
    if (CAMPAIGN_PARAMETER.test(name)) campaign.append(name, value);
  }
  const query = campaign.toString();
  return query === '' ? '' : `?${query}`;
}

/** The visitor's first language, `de-DE` from `de-DE,de;q=0.9,en;q=0.8`. */
function firstLanguage(acceptLanguage: string | null): string | null {
  const first = (acceptLanguage ?? '').split(',')[0]?.split(';')[0]?.trim() ?? '';
  if (first === '' || first === '*' || first.length > MAX_LANGUAGE_LENGTH) return null;
  return first;
}
