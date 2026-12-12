import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { flush } from 'solid-js';

const ORIGIN = 'https://merkur.test';
const ADDRESS = 'someone@example.test';

// Flow ids as the server issues them, 32 bytes in canonical base64url:
// responses are checked against its schemas.
const CODE_FLOW = Buffer.alloc(32, 1).toString('base64url');

const SECOND_CODE_FLOW = Buffer.alloc(32, 2).toString('base64url');

const PROVEN_FLOW = Buffer.alloc(32, 3).toString('base64url');

const originalFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
const realFetch = globalThis.fetch;
const originalFormData = Object.getOwnPropertyDescriptor(globalThis, 'FormData');
const originalLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');

let createAuth: typeof import('./createAuth').createAuth;

beforeAll(async () => {
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { origin: ORIGIN },
  });
  // The handlers read the submitted form; these tests hand them its fields.
  Object.defineProperty(globalThis, 'FormData', {
    configurable: true,
    value: class {
      constructor(private readonly form: { readonly fields: Record<string, string> }) {}
      get(name: string): string | null {
        return this.form.fields[name] ?? null;
      }
    },
  });
  ({ createAuth } = await import('./createAuth'));
});

afterAll(() => {
  for (const [key, descriptor] of [
    ['fetch', originalFetch],
    ['FormData', originalFormData],
    ['location', originalLocation],
  ] as const) {
    if (descriptor === undefined) Reflect.deleteProperty(globalThis, key);
    else Object.defineProperty(globalThis, key, descriptor);
  }
});

type Answer = { readonly status: number; readonly body: unknown };

/** Serves the policy, then whatever each test queues for the reset routes. */
function serve(identity: 'username' | 'email', answers: Record<string, Answer[]>) {
  const requests: Array<{ path: string; body: unknown }> = [];
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    value: async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const path = new URL(String(input)).pathname;
      // The signing module loads its WebAssembly through `fetch` too.
      if (!path.startsWith('/api/')) return realFetch(input, init);
      if (path === '/api/auth/policy') return json(200, { identity, registration: true });
      requests.push({ path, body: JSON.parse(String(init?.body)) });
      const next = answers[path]?.shift();
      if (next === undefined) throw new Error(`Unexpected request: ${path}`);
      return json(next.status, next.body);
    },
  });
  return requests;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function submit(fields: Record<string, string>): SubmitEvent {
  return {
    preventDefault() {},
    currentTarget: { fields, reset() {} },
  } as unknown as SubmitEvent;
}

async function auth(identity: 'username' | 'email') {
  const installed: unknown[] = [];
  const created = createAuth({
    enterAuth: () => Promise.resolve(),
    endSignedInState: () => {},
    signedIn: () => {},
    setAccessToken: (next) => void installed.push(next),
    setAccount: (next) => void installed.push(next),
    getAccount: () => null,
    loadDevices: async () => {},
  });
  await created.loadAuthPolicy();
  expect(created.authIdentity()).toBe(identity);
  return { auth: created, installed };
}

describe('createAuth password reset', () => {
  test('a username server offers no reset and sends nothing', async () => {
    const requests = serve('username', {});
    const { auth: created } = await auth('username');

    created.onAuthResetOpen('someone');
    flush();
    await created.onAuthResetStart('someone');
    flush();

    expect(created.authReset()).toBeNull();
    expect(requests).toEqual([]);
  });

  test('walks code to confirmation, keeping the step through a wrong code and a busy server', async () => {
    const devices = [{ name: 'laptop', platform: 'macOS', box: false }];
    const requests = serve('email', {
      '/api/auth/reset/code': [
        { status: 200, body: { flowId: CODE_FLOW } },
        { status: 200, body: { flowId: SECOND_CODE_FLOW } },
      ],
      '/api/auth/reset/verify': [
        { status: 400, body: { error: 'invalid_email_code' } },
        { status: 429, body: { error: 'rate_limited' } },
        { status: 200, body: { flowId: PROVEN_FLOW, devices } },
      ],
    });
    const { auth: created } = await auth('email');

    // The page opens on the step that asks which account, and mails nothing.
    created.onAuthResetOpen(ADDRESS);
    flush();
    expect(created.authReset()).toEqual({ step: 'address', address: ADDRESS });
    expect(requests).toEqual([]);

    await created.onAuthResetStart(ADDRESS);
    flush();
    expect(created.authReset()).toMatchObject({ step: 'code', address: ADDRESS });
    expect(created.authFeedback().message).toBe('');

    // Not six digits: refused here, never sent, and the code field is the one at fault.
    await created.onAuthResetCodeSubmit(submit({ code: '12a456' }));
    flush();
    expect(created.authFeedback()).toEqual({
      message: 'Enter the six-digit code from the email.',
      tone: 'error',
      target: 'code',
    });
    expect(requests).toHaveLength(1);

    await created.onAuthResetCodeSubmit(submit({ code: '000000' }));
    flush();
    expect(created.authFeedback()).toEqual({
      message: 'That code is not right. Check the latest email, then try again.',
      tone: 'error',
      target: 'code',
    });
    expect(created.authReset()?.step).toBe('code');

    // A limit no field can fix moves nothing.
    await created.onAuthResetCodeSubmit(submit({ code: '000001' }));
    flush();
    expect(created.authFeedback()).toEqual({
      message: 'Too many attempts. Try again later.',
      tone: 'error',
      target: 'none',
    });
    expect(created.authReset()?.step).toBe('code');

    // A resend opens a new flow; the next guess goes to it. It turns only
    // itself busy, and says it went without saying the address has an account.
    const resent = created.onAuthResetCodeResend();
    flush();
    expect(created.authResending()).toBe(true);
    expect(created.authPending()).toBe(false);
    await resent;
    flush();
    expect(created.authResending()).toBe(false);
    expect(created.authFeedback()).toEqual({
      message: 'If this address has an account, we sent it a new code.',
      tone: 'notice',
      target: 'none',
    });
    await created.onAuthResetCodeSubmit(submit({ code: ' 123456 ' }));
    flush();

    expect(created.authReset()).toMatchObject({ step: 'confirm', address: ADDRESS, devices });
    expect(created.authFeedback().message).toBe('');
    expect(requests.map((request) => request.body)).toEqual([
      { username: ADDRESS },
      { flowId: CODE_FLOW, emailCode: '000000' },
      { flowId: CODE_FLOW, emailCode: '000001' },
      { username: ADDRESS },
      { flowId: SECOND_CODE_FLOW, emailCode: '123456' },
    ]);
    expect(created.authPending()).toBe(false);

    created.onAuthResetCancel();
    flush();
    expect(created.authReset()).toBeNull();
  });

  test('a flow the server no longer has goes back to the address step', async () => {
    serve('email', {
      '/api/auth/reset/code': [{ status: 200, body: { flowId: CODE_FLOW } }],
      '/api/auth/reset/verify': [{ status: 400, body: { error: 'authentication_failed' } }],
    });
    const { auth: created } = await auth('email');
    created.onAuthResetOpen('');
    flush();
    await created.onAuthResetStart(ADDRESS);
    flush();

    await created.onAuthResetCodeSubmit(submit({ code: '123456' }));
    flush();

    expect(created.authReset()).toEqual({ step: 'address', address: ADDRESS });
    expect(created.authFeedback().message).toBe(
      'This password reset has expired. Start again to get a new code.',
    );
  });

  test('a refused address and an exhausted mail budget each say what to do', async () => {
    const requests = serve('email', {
      '/api/auth/reset/code': [
        { status: 400, body: { error: 'authentication_failed' } },
        { status: 429, body: { error: 'rate_limited' } },
      ],
    });
    const { auth: created } = await auth('email');

    created.onAuthResetOpen('');
    flush();
    // Nothing, and something that cannot be an address, are answered here.
    await created.onAuthResetStart('');
    flush();
    expect(created.authFeedback()).toEqual({
      message: 'Enter your email address.',
      tone: 'error',
      target: 'username',
    });
    await created.onAuthResetStart('not-an-address');
    flush();
    expect(created.authFeedback()).toEqual({
      message: 'Enter an email address, like name@example.com.',
      tone: 'error',
      target: 'username',
    });
    expect(requests).toEqual([]);

    await created.onAuthResetStart('refused@example.test');
    flush();
    expect(created.authFeedback()).toEqual({
      message: 'Enter the email address of your account, then try again.',
      tone: 'error',
      target: 'username',
    });
    await created.onAuthResetStart(ADDRESS);
    flush();
    expect(created.authFeedback().message).toBe('Too many attempts. Try again later.');
    // Neither answer leaves the page: the step that asks is still the one showing.
    expect(created.authReset()).toEqual({ step: 'address', address: '' });
  });

  test('the new password is held to the account policy before anything is sent', async () => {
    const requests = serve('email', {
      '/api/auth/reset/code': [{ status: 200, body: { flowId: CODE_FLOW } }],
      '/api/auth/reset/verify': [{ status: 200, body: { flowId: PROVEN_FLOW, devices: [] } }],
    });
    const { auth: created, installed } = await auth('email');
    created.onAuthResetOpen('');
    flush();
    await created.onAuthResetStart(ADDRESS);
    flush();
    await created.onAuthResetCodeSubmit(submit({ code: '123456' }));
    flush();

    await created.onAuthResetConfirm(submit({ password: 'short' }));
    flush();

    expect(created.authFeedback().message).not.toBe('');
    expect(created.authReset()?.step).toBe('confirm');
    expect(requests).toHaveLength(2);
    expect(installed).toEqual([]);
  });

  test('a spent reset goes back to the address step, and nothing is installed', async () => {
    const requests = serve('email', {
      '/api/auth/reset/code': [{ status: 200, body: { flowId: CODE_FLOW } }],
      '/api/auth/reset/verify': [{ status: 200, body: { flowId: PROVEN_FLOW, devices: [] } }],
      '/api/auth/reset/start': [{ status: 400, body: { error: 'authentication_failed' } }],
    });
    const { auth: created, installed } = await auth('email');
    created.onAuthResetOpen('');
    flush();
    await created.onAuthResetStart(ADDRESS);
    flush();
    await created.onAuthResetCodeSubmit(submit({ code: '123456' }));
    flush();

    await created.onAuthResetConfirm(submit({ password: 'a second correct horse battery' }));
    flush();

    expect(requests.at(-1)?.path).toBe('/api/auth/reset/start');
    expect(created.authReset()).toEqual({ step: 'address', address: ADDRESS });
    expect(created.authFeedback().message).toBe(
      'This password reset has expired. Start again to get a new code.',
    );
    // The account and token are cleared, never set.
    expect(installed).toEqual([null, null]);
  }, 30_000);

  test("an account whose attempts are spent keeps the reset and says it is the account's", async () => {
    serve('email', {
      '/api/auth/reset/code': [{ status: 200, body: { flowId: CODE_FLOW } }],
      '/api/auth/reset/verify': [{ status: 200, body: { flowId: PROVEN_FLOW, devices: [] } }],
      '/api/auth/reset/start': [{ status: 429, body: { error: 'attempts_exhausted' } }],
    });
    const { auth: created, installed } = await auth('email');
    created.onAuthResetOpen('');
    flush();
    await created.onAuthResetStart(ADDRESS);
    flush();
    await created.onAuthResetCodeSubmit(submit({ code: '123456' }));
    flush();

    await created.onAuthResetConfirm(submit({ password: 'a second correct horse battery' }));
    flush();

    expect(created.authReset()?.step).toBe('confirm');
    expect(created.authFeedback().message).toBe(
      'Too many attempts for this account. Try again later, or use a signed-in device.',
    );
    expect(installed).toEqual([]);
  }, 30_000);
});

describe('createAuth sign-in checks', () => {
  test('answers an empty or malformed field itself, naming the field, and sends nothing', async () => {
    const requests = serve('email', {});
    const { auth: created } = await auth('email');

    const cases = [
      [
        { username: '  ', password: 'correct horse battery' },
        'Enter your email address.',
        'username',
      ],
      [
        { username: 'someone', password: 'correct horse battery' },
        'Enter an email address, like name@example.com.',
        'username',
      ],
      [{ username: ADDRESS, password: '' }, 'Enter your password.', 'password'],
      [{ username: ADDRESS, password: 'short' }, 'Use at least 12 characters.', 'password'],
    ] as const;
    for (const [fields, message, target] of cases) {
      await created.onAuthSubmit(submit(fields));
      flush();
      expect(created.authFeedback()).toEqual({ message, tone: 'error', target });
    }

    // The same error twice is still a change, so its field takes focus again.
    const first = created.authFeedback();
    await created.onAuthSubmit(submit({ username: ADDRESS, password: 'short' }));
    flush();
    expect(created.authFeedback()).not.toBe(first);
    expect(requests).toEqual([]);
    expect(created.authPending()).toBe(false);
  });
});
