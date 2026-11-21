import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createEffect, createRoot, createSignal, flush } from 'solid-js';

import type { ActiveBrowserAccount } from '../auth/account-workflow';

// `api.ts` resolves request paths against `location.origin`. Writable, because
// other suites in the same shard install their own with assignment.
if (typeof globalThis.location === 'undefined') {
  Object.defineProperty(globalThis, 'location', {
    value: { origin: 'http://localhost' },
    configurable: true,
    writable: true,
  });
}

const { createBoxAccessController } = await import('./box-access-controller');

type Status = 'none' | 'waitlisted' | 'approved';

interface PendingRequest {
  readonly method: string;
  readonly path: string;
  readonly authorization: string | null;
  readonly signal: AbortSignal | null;
  answer(status: Status): void;
  fail(code: number): void;
}

const originalFetch = globalThis.fetch;
let requests: PendingRequest[] = [];

beforeEach(() => {
  requests = [];
  // SAFETY: the fake implements the call signature Eden uses; it never reads
  // `fetch.preconnect`, the one member the cast adds.
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      const request = input instanceof Request ? input : null;
      const signal = init?.signal ?? request?.signal ?? null;
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      requests.push({
        method: init?.method ?? request?.method ?? 'GET',
        path: new URL(request?.url ?? String(input)).pathname,
        authorization: new Headers(init?.headers ?? request?.headers).get('Authorization'),
        signal,
        answer(status) {
          resolve(Response.json({ status }));
        },
        fail(code) {
          resolve(Response.json({ error: 'unavailable' }, { status: code }));
        },
      });
    })) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function account(userId: string, accessToken: string): ActiveBrowserAccount {
  // SAFETY: the controller reads only the session's identity and token.
  return { username: userId, session: { userId, accessToken } } as ActiveBrowserAccount;
}

function request(index: number): PendingRequest {
  const pending = requests[index];
  if (pending === undefined) throw new Error(`request ${index} was never sent`);
  return pending;
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 6; turn += 1) await new Promise((r) => setTimeout(r, 0));
  flush();
}

/** Built under a root, observed as the dialog observes it, driven from outside the body. */
function mount(signedIn: ActiveBrowserAccount | null, token: () => string | null) {
  const [current, setCurrent] = createSignal(signedIn);
  const shown: Array<Status | null> = [];
  let dispose = (): void => undefined;
  const controller = createRoot((disposeRoot) => {
    dispose = disposeRoot;
    const created = createBoxAccessController({ account: current, getAccessToken: token });
    createEffect(
      () => created.access()?.status ?? null,
      (status) => {
        shown.push(status);
      },
    );
    return created;
  });
  flush();
  return { controller, shown, setCurrent, dispose };
}

describe('createBoxAccessController', () => {
  test('nothing is asked while signed out', () => {
    const box = mount(null, () => null);
    expect(requests).toHaveLength(0);
    expect(box.shown).toEqual([null]);
    box.dispose();
  });

  test('asks for the signed-in account with the live token, null until it answers', async () => {
    const box = mount(account('u1', 'sign-in-token'), () => 'live-token');
    await settle();
    expect(request(0)).toMatchObject({ method: 'GET', path: '/api/boxes/access' });
    expect(request(0).authorization).toBe('Bearer live-token');
    expect(box.shown).toEqual([null]);
    request(0).answer('waitlisted');
    await settle();
    expect(box.shown.at(-1)).toBe('waitlisted');
    box.dispose();
  });

  test('a refresh asks again and keeps the answer on screen until it lands, or fails', async () => {
    const box = mount(account('u1', 't'), () => 't');
    await settle();
    request(0).answer('waitlisted');
    await settle();
    box.controller.refresh();
    await settle();
    expect(requests).toHaveLength(2);
    expect(box.shown.at(-1)).toBe('waitlisted');
    request(1).fail(503);
    await settle();
    expect(box.shown.at(-1)).toBe('waitlisted');
    box.controller.refresh();
    await settle();
    request(2).answer('approved');
    await settle();
    expect(box.shown.at(-1)).toBe('approved');
    box.dispose();
  });

  test("a new account asks again, and the last account's answer never lands on it", async () => {
    const box = mount(account('u1', 't1'), () => 't1');
    await settle();
    box.setCurrent(account('u2', 't2'));
    await settle();
    expect(request(0).signal?.aborted).toBe(true);
    request(1).answer('approved');
    await settle();
    expect(box.shown.at(-1)).toBe('approved');
    box.setCurrent(null);
    flush();
    await settle();
    expect(box.shown.at(-1)).toBeNull();
    box.dispose();
  });

  test("joining puts the server's answer in place", async () => {
    const box = mount(account('u1', 't'), () => 't');
    await settle();
    request(0).answer('none');
    await settle();
    const joined = box.controller.join();
    await settle();
    expect(request(1)).toMatchObject({ method: 'POST', path: '/api/boxes/waitlist' });
    request(1).answer('waitlisted');
    expect(await joined).toBe(true);
    await settle();
    expect(box.shown.at(-1)).toBe('waitlisted');
    box.dispose();
  });
});
