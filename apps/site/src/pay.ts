/**
 * The checkout page (`/pay`): Paddle sends a checkout Merkur opened here, as
 * `?_ptxn=<transaction id>`, and Paddle.js on this page shows it.
 *
 * Paddle's script runs on this origin, which holds no account and no key,
 * never on the app's: the app opens this page in a tab of its own. The page's
 * CSP admits Paddle's CDN, its inline styles and its checkout frame, and only
 * on this route (`server/site-server.ts`). The client token Paddle.js starts
 * with is public; the app server hands it out (`GET /api/billing/paddle`), so
 * a sandbox or live deployment needs nothing of this build. With the
 * transaction in the address, Paddle.js opens its checkout as it starts, and
 * once it is paid the page takes the account back to the app (`returnFrom`).
 *
 * Every state the page can be in is in its markup; this only sets `data-s`,
 * and leaves the page once it is paid.
 */

const PADDLE_JS = 'https://cdn.paddle.com/paddle/v2/paddle.js';
const TRANSACTION_ID = /^txn_[a-z0-9]{1,64}$/;
const CLIENT_TOKEN = /^(test|live)_[A-Za-z0-9]{27}$/;

export type PayState = 'opening' | 'missing' | 'unreached' | 'closed' | 'done';

interface PaddleEvent {
  readonly name?: string;
}

interface PaddleJs {
  readonly Environment: { set(environment: 'sandbox'): void };
  Initialize(options: {
    readonly token: string;
    readonly checkout: {
      readonly settings: {
        readonly displayMode: 'overlay';
        readonly theme: 'dark';
        readonly allowLogout: boolean;
      };
    };
    eventCallback(event: PaddleEvent): void;
  }): void;
  readonly Checkout: { open(options: { readonly transactionId: string }): void };
}

declare global {
  interface Window {
    /** Set by Paddle.js once it has loaded. */
    Paddle?: PaddleJs;
  }
}

/** The one field of `/api/billing/paddle` the page reads. */
interface PaddleClientAnswer {
  readonly clientToken?: string;
}

/** The transaction the address names, or null for an address that names none. */
export function transactionFrom(search: string): string | null {
  const id = new URLSearchParams(search).get('_ptxn');
  return id !== null && TRANSACTION_ID.test(id) ? id : null;
}

/**
 * How the page brings the account back to Merkur once the checkout is paid,
 * from the address's fragment, which the app writes (`openPaddleTab`):
 * `close` the tab the app opened for it, or `app`, load the app in place of
 * this page, which the app was showing before. A checkout reached any other
 * way (a link in one of Paddle's emails) stays here and says it is paid.
 */
export type PayReturn = 'close' | 'app' | null;

export function returnFrom(hash: string): PayReturn {
  if (hash === '#tab') return 'close';
  if (hash === '#app') return 'app';
  return null;
}

/** What a Paddle.js event means for the page, or null for one that changes nothing. */
export function stateAfter(event: PaddleEvent, current: PayState): PayState | null {
  if (event.name === 'checkout.completed') return 'done';
  if (event.name === 'checkout.closed' && current !== 'done') return 'closed';
  return null;
}

async function readClientToken(apiOrigin: string): Promise<string | null> {
  const response = await fetch(new URL('/api/billing/paddle', apiOrigin), {
    credentials: 'omit',
  });
  if (!response.ok) return null;
  const answer: PaddleClientAnswer = await response.json();
  // The pattern is the check: a token of any other shape, or none, is refused.
  const token = String(answer.clientToken ?? '');
  return CLIENT_TOKEN.test(token) ? token : null;
}

function loadPaddleJs(): Promise<PaddleJs> {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = PADDLE_JS;
    script.addEventListener('load', () => {
      const paddle = window.Paddle;
      if (paddle === undefined) reject(new Error('pay: Paddle.js did not start'));
      else resolve(paddle);
    });
    script.addEventListener('error', () => reject(new Error('pay: Paddle.js did not load')));
    document.head.append(script);
  });
}

/**
 * Takes the account back to the app, where the plan shows as soon as Paddle
 * has told the server. A browser that keeps a tab open after it was asked to
 * close (a phone's in-app browser can) leaves this page up, saying it is paid.
 */
function returnToMerkur(how: PayReturn, appOrigin: string): void {
  if (how === 'close') window.close();
  else if (how === 'app') window.location.replace(new URL('/', appOrigin));
}

export async function openCheckout(root: HTMLElement): Promise<void> {
  let state: PayState = 'opening';
  const show = (next: PayState) => {
    state = next;
    root.dataset.s = next;
  };
  const transactionId = transactionFrom(window.location.search);
  const apiOrigin = root.dataset.api;
  if (transactionId === null || apiOrigin === undefined) {
    show('missing');
    return;
  }
  try {
    const token = await readClientToken(apiOrigin);
    if (token === null) throw new Error('pay: no client token');
    const paddle = await loadPaddleJs();
    if (token.startsWith('test_')) paddle.Environment.set('sandbox');
    paddle.Initialize({
      token,
      checkout: { settings: { displayMode: 'overlay', theme: 'dark', allowLogout: false } },
      eventCallback(event) {
        const next = stateAfter(event, state);
        if (next === null) return;
        show(next);
        if (next === 'done') returnToMerkur(returnFrom(window.location.hash), apiOrigin);
      },
    });
    for (const button of root.querySelectorAll<HTMLButtonElement>('[data-pay-reopen]')) {
      button.addEventListener('click', () => {
        show('opening');
        paddle.Checkout.open({ transactionId });
      });
    }
  } catch {
    show('unreached');
  }
}
