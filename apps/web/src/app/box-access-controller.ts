import { Effect } from 'effect';
import { type Accessor, createSignal, refresh, untrack } from 'solid-js';

import { type BoxAccess, fetchBoxAccessEffect, joinBoxWaitlistEffect } from '../api';
import type { ActiveBrowserAccount } from '../auth/account-workflow';
import { runForComputation } from '../lib/effect-solid';

/**
 * The account's own standing on the hosted-box waitlist, and — for an operator
 * — every account.
 *
 * `access` is null until the first answer arrives, so the New box dialog can
 * tell "not asked yet" from "not approved" rather than flashing the waitlist
 * prompt at an approved account.
 *
 * The operator's view is the account list rather than the waitlist alone: box
 * access is one column of an account, beside whether it is suspended and
 * whether it has asked to be erased.
 */
export interface BoxAccessController {
  readonly access: Accessor<BoxAccess | null>;
  /** Asks again, keeping the last answer meanwhile: an operator may have approved since. */
  refresh(): void;
  /** Joins the waitlist; false when the request failed. */
  join(): Promise<boolean>;
}

export function createBoxAccessController(options: {
  account(): ActiveBrowserAccount | null;
  getAccessToken(): string | null;
}): BoxAccessController {
  /**
   * An async read of the signed-in account's standing: a new account asks
   * again, and the answer for one never lands on the next, which signing out
   * empties. A failed read keeps the last answer. Writable, so joining the
   * waitlist puts the server's answer in place at once.
   */
  const [access, setAccess] = createSignal<BoxAccess | null>(
    (previous) => {
      const account = options.account();
      if (account === null) return null;
      // The token rotates under one account; asking again is not the rotation's
      // to decide, so it is read once, as the request goes.
      const token = untrack(options.getAccessToken) ?? account.session.accessToken;
      return runForComputation(
        fetchBoxAccessEffect(token).pipe(Effect.orElseSucceed(() => previous ?? null)),
      );
    },
    { loadingValue: null },
  );

  async function join(): Promise<boolean> {
    const account = options.account();
    const token = options.getAccessToken();
    if (account === null || token === null) return false;
    try {
      const next = await Effect.runPromise(joinBoxWaitlistEffect(token));
      if (options.account() === account) setAccess(next);
      return true;
    } catch {
      return false;
    }
  }

  return { access, refresh: () => refresh(access), join };
}
