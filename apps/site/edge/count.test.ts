import { describe, expect, test } from 'bun:test';

import { type Answer, countOf, trackBody } from './count';

const CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/143.0.0.0 Safari/537.36';
/** What a browser sends when the visitor follows a link or types the address. */
const NAVIGATION = {
  'user-agent': CHROME,
  'sec-fetch-dest': 'document',
  'sec-fetch-mode': 'navigate',
  accept: 'text/html,application/xhtml+xml',
};
const PAGE: Answer = { status: 200, contentType: 'text/html; charset=utf-8' };
const SENT_ON: Answer = { status: 302, contentType: null };

function request(target: string, headers: Record<string, string> = NAVIGATION, method = 'GET') {
  return new Request(`https://merkur.sh${target}`, { method, headers });
}

describe('what the edge counts', () => {
  test('a navigation to a page, answered whole or from the browser’s copy, is a page view', () => {
    expect(countOf(request('/'), PAGE)).toEqual({ kind: 'pageview' });
    expect(countOf(request('/security'), { status: 304, contentType: null })).toEqual({
      kind: 'pageview',
    });
    // A browser too old for Sec-Fetch-* still asks for HTML.
    expect(
      countOf(request('/', { 'user-agent': CHROME, accept: 'text/html,*/*;q=0.8' }), PAGE),
    ).toEqual({ kind: 'pageview' });
  });

  test('a link out is counted by its target and where it was pressed', () => {
    expect(countOf(request('/go/app?from=plan-pro'), SENT_ON)).toEqual({
      kind: 'link',
      target: 'app',
      from: 'plan-pro',
    });
    // A `from` the site's links never spell is left out, never stored as typed.
    expect(countOf(request('/go/github?from=<script>'), SENT_ON)).toEqual({
      kind: 'link',
      target: 'github',
      from: null,
    });
    // A target the site does not have answered 404, so nothing left.
    expect(countOf(request('/go/elsewhere'), { status: 404, contentType: 'text/html' })).toBeNull();
  });

  test('what no visitor navigated to is never counted', () => {
    const subresource = { ...NAVIGATION, 'sec-fetch-dest': 'script', 'sec-fetch-mode': 'no-cors' };
    for (const [name, counted, answer] of [
      ['an asset', request('/assets/main-Ab12.js', subresource), PAGE],
      [
        'a fetch',
        request('/', { ...NAVIGATION, 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors' }),
        PAGE,
      ],
      ['a prefetch', request('/security', { ...NAVIGATION, 'sec-purpose': 'prefetch' }), PAGE],
      [
        'a page rendered ahead of another site’s link',
        request('/security', {
          ...NAVIGATION,
          'sec-purpose': 'prefetch;prerender',
          referer: 'https://elsewhere.test/',
        }),
        PAGE,
      ],
      ['a request without a user agent', request('/', { ...NAVIGATION, 'user-agent': '' }), PAGE],
      [
        'a client that asks for no page',
        request('/', { 'user-agent': 'curl/8.7.1', accept: '*/*' }),
        PAGE,
      ],
      ['a HEAD request', request('/', NAVIGATION, 'HEAD'), PAGE],
      ['the missing page', request('/nowhere'), { status: 404, contentType: 'text/html' }],
      [
        'a file that is not a page',
        request('/robots.txt'),
        { status: 200, contentType: 'text/plain' },
      ],
    ] as const) {
      expect({ name, count: countOf(counted, answer) }).toEqual({ name, count: null });
    }
  });

  test('a page rendered ahead of this site’s own link is counted as the visit it becomes', () => {
    const ahead = request('/security', {
      ...NAVIGATION,
      'sec-purpose': 'prefetch;prerender',
      referer: 'https://merkur.sh/',
    });
    expect(countOf(ahead, PAGE)).toEqual({ kind: 'pageview' });
  });
});

describe('what Rybbit is told', () => {
  test('a page view carries the request’s address, user agent, page, origin and language', () => {
    const viewed = request('/?utm_source=hn&utm_campaign=launch&ref=secret&from=x', {
      ...NAVIGATION,
      'cf-connecting-ip': '203.0.113.7',
      referer: 'https://news.ycombinator.com/',
      'accept-language': 'de-DE,de;q=0.9,en;q=0.8',
    });
    expect(trackBody(viewed, { kind: 'pageview' }, '1')).toEqual({
      site_id: '1',
      type: 'pageview',
      hostname: 'merkur.sh',
      pathname: '/',
      user_agent: CHROME,
      ip_address: '203.0.113.7',
      // The campaign alone: every other parameter stays out of Rybbit.
      querystring: '?utm_source=hn&utm_campaign=launch',
      referrer: 'https://news.ycombinator.com/',
      language: 'de-DE',
    });
  });

  test('a link out is an event on the page it was pressed on', () => {
    const pressed = request('/go/app?from=hero', {
      ...NAVIGATION,
      'cf-connecting-ip': '2001:db8::7',
      referer: 'https://merkur.sh/security',
    });
    expect(trackBody(pressed, { kind: 'link', target: 'app', from: 'hero' }, '1')).toEqual({
      site_id: '1',
      type: 'custom_event',
      hostname: 'merkur.sh',
      pathname: '/security',
      user_agent: CHROME,
      ip_address: '2001:db8::7',
      referrer: 'https://merkur.sh/security',
      event_name: 'go_app',
      properties: '{"from":"hero"}',
    });
    // Pressed on no page of this site: the event has no page of its own.
    const typed = trackBody(
      request('/go/github', { ...NAVIGATION, 'user-agent': 'x'.repeat(600) }),
      { kind: 'link', target: 'github', from: null },
      '1',
    );
    expect(typed).toEqual({
      site_id: '1',
      type: 'custom_event',
      hostname: 'merkur.sh',
      pathname: '/',
      user_agent: 'x'.repeat(512),
      event_name: 'go_github',
    });
  });
});
