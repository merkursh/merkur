import { createLogger } from '@merkur/logger';
import { createSignal } from 'solid-js';
import { isApiError, refreshAccessToken, retireAccountRefreshCredential } from '../api';
import {
  type AccountSessionResponse,
  type AuthPolicy,
  fetchAuthPolicy,
  logoutAccountSession,
  type RevocationAuthorization,
} from '../auth/account-api';
import {
  type ActiveBrowserAccount,
  authenticateBrowserAccount,
  estimateAccountServerTime,
  type PendingEmailRegistration,
  resumeBrowserAccount,
  unlockActiveBrowserDelegation,
} from '../auth/account-workflow';
import { createBrowserRevocation } from '../auth/browser-delegation';
import {
  type BrowserDelegationIdentity,
  clearBrowserDelegation,
  hasBrowserDelegation,
  type UnlockedBrowserDelegation,
} from '../auth/delegation-vault';
import { accountPasswordPolicyError } from '../auth/password-policy';
import { beginPasswordReset, type PasswordReset } from '../auth/password-reset';
import {
  clearLogoutTombstone,
  retryPendingLogout,
  storeLogoutTombstone,
} from '../auth/revocation-outbox';
import { missingSessionFeatures } from '../lib/browser-support';

// Every message here fits two lines of the card's narrowest column: the
// feedback cell above the button reserves two, and a third would move the
// button out from under the pointer.

// The server gives one answer for a new name and for a wrong password on an
// existing one, so each text has to fit both readings.
const AUTH_FEEDBACK = {
  username: 'Unable to continue. Check your username and password, then try again.',
  email: 'Unable to continue. Check your email and password, then try again.',
} as const;
const REGISTRATION_CLOSED_FEEDBACK = {
  username: 'Check your username and password. This server is not accepting new accounts.',
  email: 'Check your email and password. This server is not accepting new accounts.',
} as const;
const EMAIL_NOT_ACCEPTED_FEEDBACK =
  'Merkur cannot create an account with this email address. Use a different address.';
const EMAIL_CODE_FEEDBACK = 'That code is not right. Check the latest email, then try again.';
const CODE_FORMAT_FEEDBACK = 'Enter the six-digit code from the email.';
const EMAIL_CODE_EXPIRED_FEEDBACK = 'That code has expired. Start again to get a new one.';
const EMAIL_CODE_RESENT_NOTICE = 'We sent a new code. Enter the one in the latest email.';
const RESET_CODE_RESENT_NOTICE = 'If this address has an account, we sent it a new code.';
const RESET_ADDRESS_FEEDBACK = 'Enter the email address of your account, then try again.';
const RESET_EXPIRED_FEEDBACK = 'This password reset has expired. Start again to get a new code.';
const RESET_RATE_LIMITED_FEEDBACK = 'Too many attempts. Try again later.';
const RESET_REFUSED_FEEDBACK = 'This account’s password cannot be reset.';
const NETWORK_FEEDBACK = 'Unable to reach Merkur. Check your connection, then try again.';
const RATE_LIMITED_FEEDBACK = 'Too many attempts. Wait a moment, then try again.';
const ACCOUNT_ATTEMPTS_FEEDBACK =
  'Too many attempts for this account. Try again later, or use a signed-in device.';
const UNAVAILABLE_FEEDBACK = 'Authentication is temporarily unavailable. Try again shortly.';
const EMPTY_NAME_FEEDBACK = {
  username: 'Enter your username.',
  email: 'Enter your email address.',
} as const;
const EMAIL_FORMAT_FEEDBACK = 'Enter an email address, like name@example.com.';
const EMPTY_PASSWORD_FEEDBACK = 'Enter your password.';
/**
 * Whether a typed value can be an address at all: one `@`, something on both
 * sides, a dot in the domain, no space. The server decides the rest; this only
 * keeps a value that cannot be one from costing a round trip.
 */
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
const STATUS_BAD_REQUEST = 400;
const STATUS_UNAUTHORIZED = 401;
const STATUS_TOO_MANY_REQUESTS = 429;
const STATUS_SERVICE_UNAVAILABLE = 503;

const logger = createLogger('web');

/** The field an error is about; `none` when nothing typed can fix it. */
export type AuthErrorTarget = 'username' | 'password' | 'code' | 'none';

/**
 * What the card's feedback cell says: an error, linked to the field it is
 * about while it shows, or a notice that something asked for has happened.
 * Each one is a new object, so the same error raised twice is still a change:
 * its field takes focus again and the alert is announced again.
 */
export interface AuthFeedback {
  readonly message: string;
  readonly tone: 'error' | 'notice';
  readonly target: AuthErrorTarget;
}

const NO_FEEDBACK: AuthFeedback = { message: '', tone: 'error', target: 'none' };

function failure(message: string, target: AuthErrorTarget): AuthFeedback {
  return { message, tone: 'error', target };
}

function notice(message: string): AuthFeedback {
  return { message, tone: 'notice', target: 'none' };
}

/**
 * What the password reset page is showing: the step that asks which account,
 * where nothing has been sent and `address` is what its field starts with, or
 * a reset in progress on one of its own steps.
 */
export type PasswordResetPage =
  | { readonly step: 'address'; readonly address: string }
  | PasswordReset;

interface CreateAuthOptions {
  /**
   * Show the login screen. Pending state is carried by `authPending`. Resolves
   * once whatever was showing has left the screen.
   */
  enterAuth(): Promise<void>;
  /**
   * The signed-in state is over and its screen is gone: drop what the shell
   * was showing. Runs after `enterAuth` has resolved, never before, so the
   * shell leaves whole.
   */
  endSignedInState(): void;
  /**
   * An account was just signed in, or created, on the sign-in card: never a
   * resumed session. Runs once the account is installed.
   */
  signedIn(account: ActiveBrowserAccount): void;
  setAccessToken(next: string | null): void;
  setAccount(next: ActiveBrowserAccount | null): void;
  getAccount(): ActiveBrowserAccount | null;
  loadDevices(token: string, userId: string): Promise<void>;
  readonly browserDelegationStore?: BrowserDelegationStore;
}

interface BrowserDelegationStore {
  /** Whether a complete delegation record is stored, for any account. */
  has(): Promise<boolean>;
  unlock(account: ActiveBrowserAccount): Promise<UnlockedBrowserDelegation>;
  clear(expected?: BrowserDelegationIdentity): Promise<unknown>;
}

export function createAuth(options: CreateAuthOptions): {
  authFeedback: () => AuthFeedback;
  authPending: () => boolean;
  /** A new code is being mailed; only the control that asked for it is busy. */
  authResending: () => boolean;
  /** What the form asks for; `null` until the server has said. */
  authIdentity: () => AuthPolicy['identity'] | null;
  /** The address a sign-up code was mailed to, while the form waits for it. */
  authCodeAddress: () => string | null;
  /** The password reset page and the step it is on; `null` while sign-in is showing. */
  authReset: () => PasswordResetPage | null;
  attemptSessionRefresh(): Promise<void>;
  /**
   * Reads the policy the form needs, once. Boot reads it before the sign-in
   * card enters; the card calls this when shown, which re-reads only after a
   * failed read.
   */
  loadAuthPolicy(): Promise<void>;
  onAuthSubmit(event: SubmitEvent): Promise<void>;
  onAuthCodeSubmit(event: SubmitEvent): Promise<void>;
  onAuthCodeResend(): Promise<void>;
  onAuthCodeCancel(): void;
  /** Opens the password reset page; `address` is what sign-in had typed, possibly nothing. */
  onAuthResetOpen(address: string): void;
  /** Mails a reset code to the address the reset page's first step submits. */
  onAuthResetStart(address: string): Promise<void>;
  onAuthResetCodeSubmit(event: SubmitEvent): Promise<void>;
  onAuthResetCodeResend(): Promise<void>;
  onAuthResetConfirm(event: SubmitEvent): Promise<void>;
  onAuthResetCancel(): void;
  onLogout(): Promise<void>;
  onSessionRejected(): void;
} {
  const [authFeedback, setAuthFeedback] = createSignal<AuthFeedback>(NO_FEEDBACK);
  const [authPending, setAuthPending] = createSignal(false);
  const [authResending, setAuthResending] = createSignal(false);
  const [policy, setPolicy] = createSignal<AuthPolicy | null>(null);
  const [pendingRegistration, setPendingRegistration] =
    createSignal<PendingEmailRegistration | null>(null);
  const [reset, setReset] = createSignal<PasswordResetPage | null>(null);
  const identity = () => policy()?.identity ?? 'username';
  const browserDelegationStore = options.browserDelegationStore ?? {
    has: hasBrowserDelegation,
    unlock: unlockActiveBrowserDelegation,
    clear: clearBrowserDelegation,
  };

  /** The account a rejection is already ending; see `onSessionRejected`. */
  let rejecting: ActiveBrowserAccount | null = null;

  let policyRequest: Promise<void> | null = null;
  /**
   * The feedback showing, as written. Signal writes are read back only after
   * the queue drains, and the policy read has to know in the same turn whether
   * the error on the card is still the one it raised.
   */
  let shownFeedback = NO_FEEDBACK;
  /** The error the last failed policy read raised, and the only one its success clears. */
  let policyFailure: AuthFeedback | null = null;
  /** Mirrors `authResending`, for the same reason as `shownFeedback`. */
  let resendInFlight = false;

  function show(next: AuthFeedback): void {
    shownFeedback = next;
    setAuthFeedback(next);
  }

  function clearFeedback(): void {
    show(NO_FEEDBACK);
  }

  /**
   * The policy decides which field the form shows. Boot reads it alongside the
   * session refresh, and the sign-in card enters only once it has settled, so
   * the card's first frame already has its fields. A failed read leaves them
   * in place but read-only, and the button reads it again.
   */
  function loadPolicy(): Promise<void> {
    if (policy() !== null) return Promise.resolve();
    policyRequest ??= readPolicy().finally(() => {
      policyRequest = null;
    });
    return policyRequest;
  }

  /**
   * Its own state, never `authPending`: nobody pressed anything for it. And
   * its success clears only the error its own failure raised, so a refresh
   * that failed at boot still says so on the card.
   */
  async function readPolicy(): Promise<void> {
    try {
      setPolicy(await fetchAuthPolicy(AbortSignal.timeout(8_000)));
      if (policyFailure !== null && shownFeedback === policyFailure) clearFeedback();
      policyFailure = null;
    } catch {
      policyFailure = failure(NETWORK_FEEDBACK, 'none');
      show(policyFailure);
    }
  }

  function endPendingRegistration(): void {
    pendingRegistration()?.cancel();
    setPendingRegistration(null);
  }

  function clearLocalAccount(): void {
    options.setAccount(null);
    options.setAccessToken(null);
  }

  function installAccount(account: ActiveBrowserAccount): void {
    rejecting = null;
    options.setAccount(account);
    options.setAccessToken(account.session.accessToken);
  }

  async function attemptSessionRefresh(): Promise<void> {
    // Read alongside the refresh rather than after it, so a boot that ends on
    // the sign-in card waits for one round trip, not two. The card enters only
    // once the read has settled: entering first showed a card with no fields,
    // then inserted them above the button while the centred card was still
    // springing in. A session that resumes has spent one small read on it.
    const policyRead = loadPolicy();
    // The card's last line says when this browser cannot open sessions, so
    // the card waits for that answer too rather than growing a line later.
    const supportRead = missingSessionFeatures();
    const enterAuth = async (): Promise<void> => {
      await Promise.all([policyRead, supportRead]);
      options.enterAuth();
    };
    const logoutRetry = await retryPendingLogout(AbortSignal.timeout(4_000));
    if (logoutRetry !== 'none') {
      await browserDelegationStore.clear().catch(() => undefined);
      await retireAccountRefreshCredential();
      clearLocalAccount();
      await enterAuth();
      return;
    }
    // The HttpOnly refresh cookie is invisible to script, but the delegation it
    // pairs with is not: a refreshed session is resumed only against the record
    // this profile stores, and `resumeBrowserAccount` discards it otherwise. So
    // an empty vault is the exact fact that no refresh can succeed here, and a
    // signed-out visitor never posts to `/api/auth/refresh` to be told 401.
    // An unreadable vault ends the same way a refresh it could not resume would.
    if (!(await browserDelegationStore.has().catch(() => false))) {
      clearLocalAccount();
      await enterAuth();
      return;
    }
    const accountBeforeRefresh = options.getAccount();
    let definitivelyUnauthorized = false;
    const session = await refreshAccessToken().catch((error: unknown) => {
      if (isApiError(error) && error.status === STATUS_UNAUTHORIZED) {
        definitivelyUnauthorized = true;
        return null;
      }
      show(failure(NETWORK_FEEDBACK, 'none'));
      return null;
    });
    if (session === null) {
      if (definitivelyUnauthorized) {
        await browserDelegationStore
          .clear(
            accountBeforeRefresh === null
              ? undefined
              : {
                  userId: accountBeforeRefresh.session.userId,
                  delegationId: accountBeforeRefresh.session.delegationId,
                },
          )
          .catch(() => undefined);
      }
      clearLocalAccount();
      await enterAuth();
      return;
    }

    const account = await resumeBrowserAccount(session);
    if (account === null) {
      // The HttpOnly account credential is insufficient by itself. A missing,
      // expired, corrupted, or wrong-account delegation ends the local session.
      await retireAccountRefreshCredential();
      clearLocalAccount();
      await enterAuth();
      return;
    }

    installAccount(account);
    await loadDevicesAfterAuth(account.session, 'refresh');
  }

  async function onAuthSubmit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const currentPolicy = policy();
    if (currentPolicy === null) {
      // The fields wait on the policy, and this press is what asks for it
      // again, so the press is what turns busy.
      setAuthPending(true);
      await loadPolicy();
      setAuthPending(false);
      return;
    }
    const form = event.currentTarget as HTMLFormElement;
    const data = new FormData(form);
    const username = (data.get('username') as string | null)?.trim() ?? '';
    const passwordValue = data.get('password');
    const password = typeof passwordValue === 'string' ? passwordValue : '';
    // The form is `novalidate`: every check answers here, in the card's own
    // words and cell, rather than in a browser bubble that pre-empts them.
    if (username.length === 0) {
      show(failure(EMPTY_NAME_FEEDBACK[currentPolicy.identity], 'username'));
      return;
    }
    if (currentPolicy.identity === 'email' && !EMAIL_PATTERN.test(username)) {
      show(failure(EMAIL_FORMAT_FEEDBACK, 'username'));
      return;
    }
    if (password.length === 0) {
      show(failure(EMPTY_PASSWORD_FEEDBACK, 'password'));
      return;
    }
    const policyError = accountPasswordPolicyError(password);
    if (policyError !== null) {
      show(failure(policyError, 'password'));
      options.enterAuth();
      return;
    }

    setAuthPending(true);
    clearFeedback();
    options.enterAuth();

    try {
      if ((await retryPendingLogout(AbortSignal.timeout(4_000))) === 'pending') {
        throw new Error('Pending logout could not be delivered');
      }
      const result = await authenticateBrowserAccount(username, password, currentPolicy.identity);
      form.reset();
      if (result.kind === 'email-code') {
        setPendingRegistration(result);
        return;
      }
      installAccount(result.account);
      options.signedIn(result.account);
      await loadDevicesAfterAuth(result.account.session, 'authentication');
    } catch (error) {
      show(authErrorFeedback(error, identity()));
      clearLocalAccount();
      options.enterAuth();
    } finally {
      setAuthPending(false);
    }
  }

  async function onAuthCodeSubmit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const pending = pendingRegistration();
    // A resend in flight may replace the flow this code would be checked against.
    if (pending === null || resendInFlight) return;
    const form = event.currentTarget as HTMLFormElement;
    const codeValue = new FormData(form).get('code');
    const code = typeof codeValue === 'string' ? codeValue.trim() : '';
    if (!/^\d{6}$/.test(code)) {
      show(failure(CODE_FORMAT_FEEDBACK, 'code'));
      return;
    }
    setAuthPending(true);
    clearFeedback();
    try {
      const account = await pending.submit(code);
      setPendingRegistration(null);
      installAccount(account);
      options.signedIn(account);
      await loadDevicesAfterAuth(account.session, 'authentication');
    } catch (error) {
      if (isApiError(error) && error.code === 'invalid_email_code') {
        show(failure(EMAIL_CODE_FEEDBACK, 'code'));
        return;
      }
      // Anything else ended the server's flow; the sign-up starts over.
      setPendingRegistration(null);
      show(
        isApiError(error) && error.status === STATUS_BAD_REQUEST
          ? failure(EMAIL_CODE_EXPIRED_FEEDBACK, 'username')
          : authErrorFeedback(error, identity()),
      );
      clearLocalAccount();
    } finally {
      setAuthPending(false);
    }
  }

  /**
   * Mails another code. Only the control that asked turns busy: the primary
   * stays as it was, and success says so in the card's status line.
   */
  async function resendCode(
    resend: () => Promise<void>,
    sent: string,
    failed: (cause: unknown) => AuthFeedback | 'ended',
  ): Promise<void> {
    if (resendInFlight || authPending()) return;
    resendInFlight = true;
    setAuthResending(true);
    clearFeedback();
    try {
      await resend();
      show(notice(sent));
    } catch (error) {
      const answer = failed(error);
      if (answer !== 'ended') show(answer);
    } finally {
      resendInFlight = false;
      setAuthResending(false);
    }
  }

  async function onAuthCodeResend(): Promise<void> {
    const pending = pendingRegistration();
    if (pending === null) return;
    await resendCode(
      () => pending.resend(),
      EMAIL_CODE_RESENT_NOTICE,
      (error) => {
        if (isApiError(error) && error.status === STATUS_BAD_REQUEST) {
          endPendingRegistration();
          return failure(EMAIL_CODE_EXPIRED_FEEDBACK, 'username');
        }
        return authErrorFeedback(error, identity());
      },
    );
  }

  function onAuthCodeCancel(): void {
    if (resendInFlight) return;
    endPendingRegistration();
    clearFeedback();
  }

  function onAuthResetOpen(address: string): void {
    // A username server proves no mailbox; its sign-in never offers this.
    if (policy()?.identity !== 'email') return;
    endPendingRegistration();
    clearFeedback();
    setReset({ step: 'address', address });
  }

  async function onAuthResetStart(address: string): Promise<void> {
    if (reset()?.step !== 'address') return;
    if (address.length === 0) {
      show(failure(EMPTY_NAME_FEEDBACK.email, 'username'));
      return;
    }
    if (!EMAIL_PATTERN.test(address)) {
      show(failure(EMAIL_FORMAT_FEEDBACK, 'username'));
      return;
    }
    setAuthPending(true);
    clearFeedback();
    try {
      setReset(await beginPasswordReset(address));
    } catch (error) {
      show(
        isApiError(error) && error.status === STATUS_BAD_REQUEST
          ? failure(RESET_ADDRESS_FEEDBACK, 'username')
          : resetErrorFeedback(error),
      );
    } finally {
      setAuthPending(false);
    }
  }

  async function onAuthResetCodeSubmit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const current = reset();
    if (current?.step !== 'code' || resendInFlight) return;
    const codeValue = new FormData(event.currentTarget as HTMLFormElement).get('code');
    const code = typeof codeValue === 'string' ? codeValue.trim() : '';
    if (!/^\d{6}$/.test(code)) {
      show(failure(CODE_FORMAT_FEEDBACK, 'code'));
      return;
    }
    setAuthPending(true);
    clearFeedback();
    try {
      setReset(await current.submitCode(code));
    } catch (error) {
      if (isApiError(error) && error.code === 'invalid_email_code') {
        show(failure(EMAIL_CODE_FEEDBACK, 'code'));
      } else if (isApiError(error) && error.status === STATUS_BAD_REQUEST) {
        // The server's flow is gone: its code ran out of time or of guesses.
        // The page goes back to the step that asks for a new one.
        setReset({ step: 'address', address: current.address });
        show(failure(RESET_EXPIRED_FEEDBACK, 'username'));
      } else {
        // The flow is untouched; the same code can be tried again.
        show(resetErrorFeedback(error));
      }
    } finally {
      setAuthPending(false);
    }
  }

  async function onAuthResetCodeResend(): Promise<void> {
    const current = reset();
    if (current?.step !== 'code') return;
    // The notice does not say a code was sent, for the reason the step's own
    // sentence does not: the server answers an address with no account alike.
    await resendCode(
      async () => {
        setReset(await current.resend());
      },
      RESET_CODE_RESENT_NOTICE,
      resetErrorFeedback,
    );
  }

  async function onAuthResetConfirm(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const current = reset();
    if (current?.step !== 'confirm') return;
    const form = event.currentTarget as HTMLFormElement;
    const passwordValue = new FormData(form).get('password');
    const password = typeof passwordValue === 'string' ? passwordValue : '';
    const policyError = accountPasswordPolicyError(password);
    if (policyError !== null) {
      show(failure(policyError, 'password'));
      return;
    }
    setAuthPending(true);
    clearFeedback();
    try {
      const account = await current.complete(password);
      form.reset();
      setReset(null);
      installAccount(account);
      await loadDevicesAfterAuth(account.session, 'authentication');
    } catch (error) {
      if (
        isApiError(error) &&
        error.status !== STATUS_TOO_MANY_REQUESTS &&
        error.status !== STATUS_SERVICE_UNAVAILABLE
      ) {
        // The server answered the reset itself: it is spent, expired or
        // refused, and only a new code starts another.
        setReset({ step: 'address', address: current.address });
        show(
          error.status === STATUS_BAD_REQUEST
            ? failure(RESET_EXPIRED_FEEDBACK, 'username')
            : failure(RESET_REFUSED_FEEDBACK, 'none'),
        );
        clearLocalAccount();
        return;
      }
      show(resetErrorFeedback(error));
    } finally {
      setAuthPending(false);
    }
  }

  function onAuthResetCancel(): void {
    if (resendInFlight) return;
    setReset(null);
    clearFeedback();
  }

  function onSessionRejected(): void {
    const account = options.getAccount();
    // The account stays readable until the shell has left, so a second
    // rejection in that window is recognised by identity, not by absence.
    if (account === null || account === rejecting) return;
    rejecting = account;
    // Leave the shell synchronously; IndexedDB cleanup must not hold the UI open.
    // The identity check keeps a late deletion from clearing a later login.
    void retireAccountRefreshCredential();
    void options.enterAuth().then(() => {
      clearLocalAccount();
      options.endSignedInState();
    });
    void browserDelegationStore
      .clear({
        userId: account.session.userId,
        delegationId: account.session.delegationId,
      })
      .catch((error: unknown) => {
        logger.warn('browser_session_vault_clear_failed', { error: String(error) });
      });
  }

  async function onLogout(): Promise<void> {
    const account = options.getAccount();
    let authorization: RevocationAuthorization | null = null;
    try {
      if (account !== null) {
        const unlocked = await browserDelegationStore.unlock(account);
        try {
          const revocation = createBrowserRevocation(
            {
              certificate: unlocked.certificate,
              delegateSeed: unlocked.delegateSeed,
            },
            [
              {
                delegationId: unlocked.certificate.delegationId,
                expiresAt: unlocked.certificate.expiresAt,
              },
            ],
            estimateAccountServerTime(account),
          );
          authorization = {
            actorCertificate: unlocked.certificate,
            revocation,
          };
          try {
            storeLogoutTombstone(authorization);
          } catch (error) {
            logger.warn('browser_logout_tombstone_store_failed', { error: String(error) });
          }
        } finally {
          unlocked.delegateSeed.fill(0);
          unlocked.rootPublicKey.fill(0);
        }
      }
    } catch (error) {
      logger.warn('browser_logout_signing_failed', { error: String(error) });
    }

    // Delete the usable secret before touching the network. Only the public,
    // signed tombstone may survive an offline logout.
    await browserDelegationStore
      .clear(
        account === null
          ? undefined
          : {
              userId: account.session.userId,
              delegationId: account.session.delegationId,
            },
      )
      .catch((error: unknown) => {
        logger.warn('browser_logout_vault_clear_failed', { error: String(error) });
      });
    void retireAccountRefreshCredential();
    // The phase flips now; the account, and with it everything the shell was
    // showing, is dropped only once the shell has left the screen. A frame
    // earlier and the list empties and the link command blanks while the
    // shell is still up — and the sign-out transition's old snapshot carries
    // that instead of the screen the user was looking at.
    await options.enterAuth();
    clearLocalAccount();
    options.endSignedInState();

    if (authorization === null) return;
    try {
      await logoutAccountSession(authorization, AbortSignal.timeout(4_000));
      clearLogoutTombstone();
    } catch (error) {
      logger.warn('browser_logout_revocation_failed', { error: String(error) });
    }
  }

  async function loadDevicesAfterAuth(
    session: AccountSessionResponse,
    source: 'authentication' | 'refresh',
  ): Promise<void> {
    await options.loadDevices(session.accessToken, session.userId).catch((error: unknown) => {
      logger.warn(`device_list_load_failed_after_${source}`, { error: String(error) });
    });
  }

  return {
    authFeedback,
    authPending,
    authResending,
    authIdentity: () => policy()?.identity ?? null,
    authCodeAddress: () => pendingRegistration()?.address ?? null,
    authReset: reset,
    attemptSessionRefresh,
    loadAuthPolicy: loadPolicy,
    onAuthSubmit,
    onAuthCodeSubmit,
    onAuthCodeResend,
    onAuthCodeCancel,
    onAuthResetOpen,
    onAuthResetStart,
    onAuthResetCodeSubmit,
    onAuthResetCodeResend,
    onAuthResetConfirm,
    onAuthResetCancel,
    onLogout,
    onSessionRejected,
  };
}

/** A reset step that failed without the server ending the reset. */
function resetErrorFeedback(error: unknown): AuthFeedback {
  if (!isApiError(error)) return failure(NETWORK_FEEDBACK, 'none');
  if (error.code === 'attempts_exhausted') return failure(ACCOUNT_ATTEMPTS_FEEDBACK, 'none');
  if (error.status === STATUS_TOO_MANY_REQUESTS)
    return failure(RESET_RATE_LIMITED_FEEDBACK, 'none');
  if (error.status === STATUS_SERVICE_UNAVAILABLE) return failure(UNAVAILABLE_FEEDBACK, 'none');
  return failure(NETWORK_FEEDBACK, 'none');
}

/**
 * A wrong name and a wrong password are one answer from the server, so that
 * answer selects the password: it is the field most often mistyped, and the
 * name above it is still in view. An answer about the connection or a limit
 * moves nothing; no field can fix it.
 */
function authErrorFeedback(error: unknown, identity: AuthPolicy['identity']): AuthFeedback {
  if (!isApiError(error))
    return error instanceof Error && error.message.includes('authentication')
      ? failure(AUTH_FEEDBACK[identity], 'password')
      : failure(NETWORK_FEEDBACK, 'none');
  if (error.code === 'registration_closed') {
    return failure(REGISTRATION_CLOSED_FEEDBACK[identity], 'password');
  }
  if (error.code === 'email_not_accepted') return failure(EMAIL_NOT_ACCEPTED_FEEDBACK, 'username');
  if (error.code === 'attempts_exhausted') return failure(ACCOUNT_ATTEMPTS_FEEDBACK, 'none');
  if (error.code === 'authentication_failed' || error.status === STATUS_UNAUTHORIZED) {
    return failure(AUTH_FEEDBACK[identity], 'password');
  }
  if (error.status === STATUS_BAD_REQUEST) {
    return failure(error.details ?? AUTH_FEEDBACK[identity], 'password');
  }
  if (error.status === STATUS_TOO_MANY_REQUESTS) return failure(RATE_LIMITED_FEEDBACK, 'none');
  if (error.status === STATUS_SERVICE_UNAVAILABLE) return failure(UNAVAILABLE_FEEDBACK, 'none');
  return failure(NETWORK_FEEDBACK, 'none');
}
