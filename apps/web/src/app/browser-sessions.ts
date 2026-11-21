import {
  type Accessor,
  action,
  createOptimistic,
  createSignal,
  onCleanup,
  onFlush,
  onSettled,
  refresh,
} from 'solid-js';

import {
  type BrowserSessionRecord,
  listBrowserSessions,
  type RevocationAuthorization,
  revokeBrowserSession,
  revokeOtherBrowserSessions,
} from '../auth/account-api';
import { type ActiveBrowserAccount, unlockActiveBrowserDelegation } from '../auth/account-workflow';
import { createBrowserRevocation } from '../auth/browser-delegation';
import { heldForSkeleton } from '../lib/skeleton-hold';

/** How old a server clock reading may be before a revocation signs against it. */
const SERVER_CLOCK_MAX_AGE_MS = 20_000;

/** The server's clock as one answer read it, and when, on this page's monotonic clock. */
interface ServerClock {
  readonly serverTimeMs: number;
  readonly receivedAtMs: number;
}

export interface BrowserSessionsList {
  readonly sessions: readonly BrowserSessionRecord[];
  /** Every answer is a clock sample a revocation may sign against; none while signed out. */
  readonly clock: ServerClock | null;
}

const SIGNED_OUT: BrowserSessionsList = { sessions: [], clock: null };

/** What the account's session list is read and revoked through. */
export interface BrowserSessionsSource {
  account(): ActiveBrowserAccount | null;
  /**
   * Run one request with the account's live access token, refreshing it once on
   * a definitive 401. The token is not read from the account snapshot: it
   * rotates underneath it every access-token lifetime, and a list opened after
   * the first rotation would otherwise present an expired one.
   */
  authorize<T>(signal: AbortSignal, request: (accessToken: string) => Promise<T>): Promise<T>;
  /** Signs, with this browser's delegation, the statement that revokes `targets` (`signBrowserRevocation`). */
  signRevocation(
    account: ActiveBrowserAccount,
    targets: readonly BrowserSessionRecord[],
    issuedAt: number,
  ): Promise<RevocationAuthorization>;
  /** Hears that the account's sessions changed elsewhere; returns the unsubscribe. */
  onChanged(listener: () => void): () => void;
}

export interface BrowserSessions {
  /** The list, as an async read: under `<Loading>` until it first lands, `<Errored>` if it fails. */
  readonly list: Accessor<BrowserSessionsList>;
  /** The last revocation's failure, cleared by the next one. */
  readonly error: Accessor<string>;
  /** Ask again, keeping what is on screen until the answer lands. */
  refresh(): void;
  /** Resolves whether the browser was revoked; a failure is already in `error`. */
  revoke(delegationId: string): Promise<boolean>;
  /** Resolves whether every other browser was revoked; a failure is already in `error`. */
  revokeOthers(): Promise<boolean>;
}

type Send = (
  accessToken: string,
  authorization: RevocationAuthorization,
  signal: AbortSignal,
) => Promise<void>;

/**
 * Every browser holding a delegation for this account, for the screen that
 * shows them: created by it, read while it is mounted, released with it.
 *
 * The list is an async read of the current account, so a new account (a
 * password change re-issues it) asks again by itself, and an answer the next
 * question superseded is aborted, never shown. A revocation removes its rows at
 * once and rolls them back in place if it fails; on success the list is asked
 * again, and the rows stay gone until that answer replaces them.
 */
export function createBrowserSessions(source: () => BrowserSessionsSource): BrowserSessions {
  const [list, setList] = createOptimistic<BrowserSessionsList>((previous) => {
    const { account, authorize } = source();
    const current = account();
    if (current === null) return SIGNED_OUT;
    // Aborted when the next question supersedes this one, or the screen goes.
    const request = new AbortController();
    onCleanup(() => request.abort());
    const answer = readList(authorize, request.signal);
    return previous === undefined ? heldForSkeleton(answer) : answer;
  });
  const [error, setError] = createSignal('');

  /** Ends every revocation in flight when the screen that asked for it goes. */
  const lifetime = new AbortController();
  onSettled(() => () => lifetime.abort());
  onSettled(() => source().onChanged(() => refresh(list)));

  /**
   * Revocations run one after another, each signing against a clock no older
   * than `SERVER_CLOCK_MAX_AGE_MS`. A second one confirmed while the first is
   * still signing waits its turn rather than being dropped, whichever way the
   * first ends: its outcome is its own caller's.
   */
  let turn: Promise<boolean> = Promise.resolve(true);

  const withdraw = action(function* (
    pick: (sessions: readonly BrowserSessionRecord[]) => readonly BrowserSessionRecord[],
    send: Send,
  ) {
    const shown = list();
    const targets = pick(shown.sessions);
    if (targets.length === 0) return true;
    const leaving = new Set(targets.map((target) => target.delegationId));
    setList((current) => ({
      ...current,
      sessions: current.sessions.filter((session) => !leaving.has(session.delegationId)),
    }));
    const from = source();
    const signer = from.account();
    const outcome = turn.then(() =>
      sendRevocation(from, signer, shown.clock, targets, send).then(
        () => true,
        () => false,
      ),
    );
    turn = outcome;
    const revoked: boolean = yield outcome;
    if (revoked) refresh(list);
    return revoked;
  });

  function withdrawReporting(
    failure: string,
    pick: (sessions: readonly BrowserSessionRecord[]) => readonly BrowserSessionRecord[],
    send: Send,
  ): Promise<boolean> {
    // Cleared now, not when the revocation settles: the transaction holds
    // every write made in the same frame as the one that starts it.
    onFlush(() => setError(''));
    return withdraw(pick, send).then(
      (revoked) => {
        if (!revoked) setError(failure);
        return revoked;
      },
      () => {
        setError(failure);
        return false;
      },
    );
  }

  async function sendRevocation(
    from: BrowserSessionsSource,
    account: ActiveBrowserAccount | null,
    clock: ServerClock | null,
    targets: readonly BrowserSessionRecord[],
    send: Send,
  ): Promise<void> {
    if (account === null) throw new Error('No active browser account');
    const signal = lifetime.signal;
    const fresh = isFresh(clock) ? clock : (await readList(from.authorize, signal)).clock;
    if (fresh === null) throw new Error('Browser-session server time is unavailable');
    const authorization = await from.signRevocation(account, targets, serverNow(fresh));
    await from.authorize(signal, (token) => send(token, authorization, signal));
  }

  return {
    list,
    error,
    refresh: () => refresh(list),
    revoke: (delegationId) =>
      withdrawReporting(
        'Unable to revoke that browser session.',
        (sessions) =>
          sessions.filter(
            (session) =>
              session.delegationId === delegationId &&
              !session.current &&
              session.revokedAt === null,
          ),
        (token, authorization, signal) =>
          revokeBrowserSession(token, delegationId, authorization, signal),
      ),
    revokeOthers: () =>
      withdrawReporting(
        'Unable to revoke other browser sessions.',
        (sessions) => sessions.filter((session) => !session.current && session.revokedAt === null),
        async (token, authorization, signal) => {
          await revokeOtherBrowserSessions(token, authorization, signal);
        },
      ),
  };
}

async function readList(
  authorize: BrowserSessionsSource['authorize'],
  signal: AbortSignal,
): Promise<BrowserSessionsList> {
  const response = await authorize(signal, (token) => listBrowserSessions(token, signal));
  return {
    sessions: response.sessions,
    clock: { serverTimeMs: response.serverTimeMs, receivedAtMs: performance.now() },
  };
}

function isFresh(clock: ServerClock | null): clock is ServerClock {
  if (clock === null) return false;
  const ageMs = performance.now() - clock.receivedAtMs;
  return ageMs >= 0 && ageMs <= SERVER_CLOCK_MAX_AGE_MS;
}

function serverNow(clock: ServerClock): number {
  return Math.round(clock.serverTimeMs + performance.now() - clock.receivedAtMs);
}

/**
 * The revocation of `targets`, signed by this browser's delegation as of
 * `issuedAt` on the server's clock. The unlocked seed is zeroed whatever happens.
 */
export async function signBrowserRevocation(
  account: ActiveBrowserAccount,
  targets: readonly BrowserSessionRecord[],
  issuedAt: number,
): Promise<RevocationAuthorization> {
  const unlocked = await unlockActiveBrowserDelegation(account);
  try {
    return {
      actorCertificate: unlocked.certificate,
      revocation: createBrowserRevocation(
        { certificate: unlocked.certificate, delegateSeed: unlocked.delegateSeed },
        targets.map((target) => ({
          delegationId: target.delegationId,
          expiresAt: target.expiresAt,
        })),
        issuedAt,
      ),
    };
  } finally {
    unlocked.delegateSeed.fill(0);
    unlocked.rootPublicKey.fill(0);
  }
}
