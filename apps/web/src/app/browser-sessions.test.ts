import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createEffect, createRoot, createSignal, flush } from 'solid-js';

import type { BrowserSessionRecord, RevocationAuthorization } from '../auth/account-api';
import type { ActiveBrowserAccount } from '../auth/account-workflow';
import { forgetAnswers } from '../lib/skeleton-hold';

// `account-api.ts` resolves request paths against `location.origin`. Writable,
// because other suites in the same shard install their own with assignment.
if (typeof globalThis.location === 'undefined') {
  Object.defineProperty(globalThis, 'location', {
    value: { origin: 'http://localhost' },
    configurable: true,
    writable: true,
  });
}

const { createBrowserSessions } = await import('./browser-sessions');
type BrowserSessions = ReturnType<typeof createBrowserSessions>;

/** What the fake server answers: a list, or a revocation's acknowledgement. */
type Answer =
  | { readonly serverTimeMs: number; readonly sessions: readonly BrowserSessionRecord[] }
  | { readonly ok: true };

interface PendingRequest {
  readonly method: string;
  readonly path: string;
  readonly authorization: string | null;
  readonly signal: AbortSignal | null;
  answer(body: Answer): void;
  fail(status: number): void;
}

const originalFetch = globalThis.fetch;
let requests: PendingRequest[] = [];

beforeEach(() => {
  requests = [];
  // SAFETY: the fake implements the call signature `account-api` uses; it
  // never reads `fetch.preconnect`, the one member the cast adds.
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      const signal = init?.signal ?? null;
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      requests.push({
        method: init?.method ?? 'GET',
        path: new URL(String(input)).pathname,
        authorization: new Headers(init?.headers).get('Authorization'),
        signal,
        answer(body) {
          resolve(Response.json(body));
        },
        fail(status) {
          resolve(Response.json({ error: 'request_failed' }, { status }));
        },
      });
    })) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  // Every test here signs in as the same user, who would start from the last one's list.
  forgetAnswers();
});

// SAFETY: the list reads only the account's identity, never its keys or token.
const ACCOUNT = { username: 'user', session: { userId: 'user' } } as ActiveBrowserAccount;
// SAFETY: the fake server never reads a revocation's body, only its path.
const CERTIFICATE = {} as RevocationAuthorization['actorCertificate'];
// SAFETY: as above; the statement is sent, never verified, by this fake.
const STATEMENT = {} as RevocationAuthorization['revocation'];

function session(delegationId: string, current = false): BrowserSessionRecord {
  return {
    delegationId,
    issuedAt: 1,
    expiresAt: 2,
    revokedAt: null,
    current,
    client: { browser: null, platform: null, installed: false },
  };
}

function listed(...sessions: BrowserSessionRecord[]): Answer {
  return { serverTimeMs: 1_000, sessions };
}

function request(index: number): PendingRequest {
  const pending = requests[index];
  if (pending === undefined) throw new Error(`request ${index} was never sent`);
  return pending;
}

/** Lets fetch continuations, the response body and the transaction run, then flushes. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 4; turn += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  flush();
}

interface Mounted {
  readonly sessions: BrowserSessions;
  /** Every list the screen drew, by delegation id. */
  readonly drawn: string[][];
  /** Every failure that reached the screen's error boundary. */
  readonly failures: unknown[];
  changed(): void;
  dispose(): void;
}

/**
 * The list as the Sessions screen holds it: created under an owner, read by a
 * computation, driven from outside the owner's body as the screen's handlers
 * drive it, and settled before it is driven, as a mounted screen is.
 */
function mount(
  options: { account?: () => ActiveBrowserAccount | null; token?: () => string } = {},
): Mounted {
  const account = options.account ?? (() => ACCOUNT);
  const token = options.token ?? (() => 'live-token');
  const listeners = new Set<() => void>();
  const drawn: string[][] = [];
  const failures: unknown[] = [];
  let dispose = (): void => undefined;
  const sessions = createRoot((disposeRoot) => {
    dispose = disposeRoot;
    const created = createBrowserSessions(() => ({
      account,
      authorize: (_signal, send) => send(token()),
      // Signing unlocks the delegation from IndexedDB and signs with ML-DSA;
      // what is under test is what the list does around it.
      signRevocation: async () => ({ actorCertificate: CERTIFICATE, revocation: STATEMENT }),
      onChanged(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    }));
    createEffect(() => created.list().sessions.map((entry) => entry.delegationId), {
      effect: (ids) => {
        drawn.push(ids);
      },
      error: (cause) => {
        failures.push(cause);
      },
    });
    return created;
  });
  flush();
  return {
    sessions,
    drawn,
    failures,
    changed: () => {
      for (const listener of listeners) listener();
    },
    dispose,
  };
}

describe('createBrowserSessions', () => {
  test('asks once mounted, with the token the authorizer supplies at the time', async () => {
    let token = 'first-token';
    const screen = mount({ token: () => token });
    expect(request(0).authorization).toBe('Bearer first-token');
    request(0).answer(listed(session('current', true), session('other')));
    await settle();
    expect(screen.drawn.at(-1)).toEqual(['current', 'other']);

    token = 'rotated-token';
    screen.changed();
    flush();
    expect(request(1).authorization).toBe('Bearer rotated-token');
    request(1).answer(listed(session('current', true)));
    await settle();
    expect(screen.drawn.at(-1)).toEqual(['current']);
    screen.dispose();
  });

  test('a new account asks again, and the answer it superseded is aborted', async () => {
    const [account, setAccount] = createSignal<ActiveBrowserAccount | null>(ACCOUNT);
    const screen = mount({ account });
    setAccount({ ...ACCOUNT });
    flush();
    expect(request(0).signal?.aborted).toBe(true);
    request(1).answer(listed(session('current', true)));
    await settle();
    expect(screen.drawn).toEqual([['current']]);
    expect(screen.failures).toEqual([]);
    screen.dispose();
  });

  test('a failed read reaches the error boundary, and the next answer heals it', async () => {
    const screen = mount();
    request(0).fail(503);
    await settle();
    expect(screen.failures).toHaveLength(1);
    expect(screen.drawn).toEqual([]);

    screen.sessions.refresh();
    flush();
    request(1).answer(listed(session('current', true)));
    await settle();
    expect(screen.drawn.at(-1)).toEqual(['current']);
  });

  test('a screen opened again starts from the last list, and asks behind it', async () => {
    const first = mount();
    request(0).answer(listed(session('current', true), session('other')));
    await settle();
    first.dispose();

    const again = mount();
    expect(again.drawn).toEqual([['current', 'other']]);
    request(1).answer(listed(session('current', true)));
    await settle();
    expect(again.drawn.at(-1)).toEqual(['current']);
    again.dispose();
  });

  test("another account never starts from this one's list", async () => {
    const first = mount();
    request(0).answer(listed(session('current', true)));
    await settle();
    first.dispose();

    // SAFETY: as `ACCOUNT`, another identity.
    const other = { username: 'else', session: { userId: 'else' } } as ActiveBrowserAccount;
    const screen = mount({ account: () => other });
    expect(screen.drawn).toEqual([]);
    screen.dispose();
  });

  test('leaving the screen aborts the read in flight', () => {
    const screen = mount();
    screen.dispose();
    expect(request(0).signal?.aborted).toBe(true);
  });

  test('a revocation removes the row at once, and the re-read keeps it gone', async () => {
    const screen = mount();
    request(0).answer(listed(session('current', true), session('other'), session('third')));
    await settle();

    const pressedAt = screen.drawn.length;
    const revoked = screen.sessions.revoke('other');
    flush();
    expect(screen.drawn.at(-1)).toEqual(['current', 'third']);

    await settle();
    expect(request(1)).toMatchObject({ method: 'DELETE', path: '/api/browser-sessions/other' });
    request(1).answer({ ok: true });
    await settle();
    // The row stays gone while the list is asked again, and the answer keeps it gone.
    expect(request(2)).toMatchObject({ method: 'GET', path: '/api/browser-sessions' });
    expect(screen.drawn.at(-1)).toEqual(['current', 'third']);
    request(2).answer(listed(session('current', true), session('third')));
    expect(await revoked).toBe(true);
    await settle();
    expect(screen.drawn.at(-1)).toEqual(['current', 'third']);
    // No frame between the press and the answer drew the row again.
    expect(screen.drawn.slice(pressedAt).filter((ids) => ids.includes('other'))).toEqual([]);
    expect(screen.sessions.error()).toBe('');
    screen.dispose();
  });

  test('a refused revocation puts the row back where it was, and says so', async () => {
    const screen = mount();
    request(0).answer(listed(session('current', true), session('other'), session('third')));
    await settle();

    const revoked = screen.sessions.revoke('other');
    await settle();
    request(1).fail(503);
    expect(await revoked).toBe(false);
    await settle();
    expect(screen.drawn.at(-1)).toEqual(['current', 'other', 'third']);
    expect(screen.sessions.error()).toBe('Unable to revoke that browser session.');
    expect(requests).toHaveLength(2);

    // The next revocation clears it as it starts.
    void screen.sessions.revokeOthers();
    await settle();
    expect(screen.sessions.error()).toBe('');
    screen.dispose();
  });

  test('a second revocation waits for the first to be sent', async () => {
    const screen = mount();
    request(0).answer(listed(session('current', true), session('a'), session('b')));
    await settle();

    void screen.sessions.revoke('a');
    void screen.sessions.revoke('b');
    flush();
    expect(screen.drawn.at(-1)).toEqual(['current']);
    await settle();
    expect(requests.slice(1).map((sent) => sent.path)).toEqual(['/api/browser-sessions/a']);
    request(1).answer({ ok: true });
    await settle();
    expect(requests.slice(1).map((sent) => `${sent.method} ${sent.path}`)).toContain(
      'DELETE /api/browser-sessions/b',
    );
    screen.dispose();
  });

  test('the current browser is never a target', async () => {
    const screen = mount();
    request(0).answer(listed(session('current', true)));
    await settle();
    expect(await screen.sessions.revoke('current')).toBe(true);
    expect(await screen.sessions.revokeOthers()).toBe(true);
    expect(requests).toHaveLength(1);
    screen.dispose();
  });
});
