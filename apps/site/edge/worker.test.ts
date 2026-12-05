import { afterEach, describe, expect, test } from 'bun:test';

import worker from './worker';

const ENVIRONMENT = {
  RYBBIT_ORIGIN: 'https://analytics.merkur.test',
  RYBBIT_SITE_ID: '1',
  RYBBIT_INGEST_KEY: 'rb_org_edge',
};
const NAVIGATION = {
  'user-agent': 'Mozilla/5.0 Chrome/143.0.0.0',
  'sec-fetch-dest': 'document',
  'sec-fetch-mode': 'navigate',
  'cf-connecting-ip': '203.0.113.7',
};

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

interface Sent {
  readonly url: string;
  readonly authorization: string | null;
  readonly body: string | null;
}

/** The site behind the Worker answers `answer`; Rybbit takes every report, or refuses with `refused`. */
function stubNetwork(answer: Response, refused = false): Sent[] {
  const reports: Sent[] = [];
  // SAFETY: the Worker only calls `fetch(input, init)`; the stub lacks Bun's `preconnect`,
  // which nothing here reads.
  globalThis.fetch = (async (input: Request | string | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith(ENVIRONMENT.RYBBIT_ORIGIN)) {
      reports.push({
        url,
        authorization: new Headers(init?.headers).get('authorization'),
        body: init?.body === undefined || init.body === null ? null : String(init.body),
      });
      if (refused) throw new TypeError('connection refused');
      return new Response('{}');
    }
    return answer;
  }) as typeof fetch;
  return reports;
}

/** Runs the Worker and settles every count it handed to `waitUntil`. */
async function visit(request: Request): Promise<Response> {
  const pending: Promise<unknown>[] = [];
  const response = await worker.fetch(request, ENVIRONMENT, {
    waitUntil: (promise) => pending.push(promise),
  });
  await Promise.all(pending);
  return response;
}

describe('the edge Worker', () => {
  test('answers with the site’s own response and reports the page view after it', async () => {
    const page = new Response('<!doctype html>', {
      headers: { 'content-type': 'text/html; charset=utf-8', etag: '"page"' },
    });
    const reports = stubNetwork(page);
    const response = await visit(new Request('https://merkur.sh/', { headers: NAVIGATION }));
    expect(response).toBe(page);
    expect(reports).toEqual([
      {
        url: 'https://analytics.merkur.test/api/track',
        authorization: 'Bearer rb_org_edge',
        body: JSON.stringify({
          site_id: '1',
          type: 'pageview',
          hostname: 'merkur.sh',
          pathname: '/',
          user_agent: NAVIGATION['user-agent'],
          ip_address: '203.0.113.7',
        }),
      },
    ]);
  });

  test('reports nothing for what it does not count, and a lost report costs the visitor nothing', async () => {
    const asset = new Response('body{}', { headers: { 'content-type': 'text/css' } });
    const quiet = stubNetwork(asset);
    const subresource = { ...NAVIGATION, 'sec-fetch-dest': 'style', 'sec-fetch-mode': 'no-cors' };
    await visit(new Request('https://merkur.sh/site.css', { headers: subresource }));
    expect(quiet).toEqual([]);

    const page = new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } });
    const refused = stubNetwork(page, true);
    expect(await visit(new Request('https://merkur.sh/', { headers: NAVIGATION }))).toBe(page);
    expect(refused).toHaveLength(1);
  });
});
