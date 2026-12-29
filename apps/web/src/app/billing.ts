import { createLogger } from '@merkur/logger';
import {
  BOX_SIZE_ORDER,
  BOX_SIZE_QUARTER_POOLS,
  type BoxSize,
  type SessionFeature,
  type WaitedQuarters,
} from '@merkur/shared/api-schema';
import { Effect } from 'effect';
import { type Accessor, createSignal, onCleanup, refresh, untrack } from 'solid-js';

import {
  type BillingOutcome,
  type BillingResponse,
  changePlan,
  fetchBilling,
  fetchBillingOffer,
  joinWaitlist,
  leaveWaitlist,
  openBillingPortal,
  type PaidPlan,
  refundFirstPayment,
  setExtraMachines,
  setExtraQuarters,
  startCheckout,
} from '../api';
import type { ActiveBrowserAccount } from '../auth/account-workflow';
import { runForComputation } from '../lib/effect-solid';
import { heldForSkeleton, rememberAnswer, screenLifetime } from '../lib/skeleton-hold';

const logger = createLogger('billing');

const lastPlan = rememberAnswer<BillingResponse>();

/**
 * Quarter pools a box of `size` needs beyond the room the account's pools have
 * left: none for an operator account, or before the plan is known. A Mini box
 * takes one, a Small two, a Standard (a whole pool) four and a Large eight.
 */
export function quartersToAdd(view: BillingResponse | null, size: BoxSize): number {
  if (view === null || view.pools.total === null) return 0;
  const freeQuarters = Math.round(4 * (view.pools.total - view.pools.used));
  return Math.max(0, BOX_SIZE_QUARTER_POOLS[size] - freeQuarters);
}

/**
 * Whether the hosts have no room for a box of `size`: more than what is on sale
 * is missing from the account's pools. An operator account has no pools, so its
 * box takes all its room from the hosts. False before the plan is known.
 */
export function boxSoldOut(view: BillingResponse | null, size: BoxSize): boolean {
  if (view === null) return false;
  const needed =
    view.pools.total === null ? BOX_SIZE_QUARTER_POOLS[size] : quartersToAdd(view, size);
  return needed > view.room;
}

/**
 * The size the New box dialog offers first, from `smallest` up: the largest up
 * to Standard, the size most boxes are, that fits the room left, else the
 * largest the account can still buy room for. It never starts on a size that
 * costs a pool when one that does not is there to choose, nor on one that is
 * sold out unless every size it could start on is.
 */
export function defaultBoxSize(view: BillingResponse | null, smallest: BoxSize): BoxSize {
  const first = BOX_SIZE_ORDER.indexOf(smallest);
  const last = Math.max(first, BOX_SIZE_ORDER.indexOf('standard'));
  const offered = BOX_SIZE_ORDER.slice(first, last + 1).filter((size) => !boxSoldOut(view, size));
  return (
    offered.findLast((size) => quartersToAdd(view, size) === 0) ??
    offered.at(-1) ??
    BOX_SIZE_ORDER[last] ??
    smallest
  );
}

/** Why box room cannot be bought now, where a control that would buy it says so. */
export const SOLD_OUT = 'Sold out for now.';

/** What a place on the waitlist waits for, as its control names it. */
export const WAITED: Readonly<Record<WaitedQuarters, string>> = { 1: 'a Mini box', 4: 'Ultra' };

/** Ultra's pool, as the waitlist counts it (`PLAN_QUARTER_POOLS.ultra`); a Mini box is one. */
export const ULTRA_POOL: WaitedQuarters = 4;
export const MINI_BOX: WaitedQuarters = 1;

/**
 * Why box room cannot be bought now, and what the waitlist does about it:
 * the offer to join, or, once on it, what happens next. A deployment that
 * keeps no waitlist (`waitlist` null) says only that the room is sold out.
 */
export function soldOutText(view: BillingResponse, quarters: WaitedQuarters): string {
  if (view.waitlist === null) return SOLD_OUT;
  return view.waitlist === quarters
    ? `You are on the waitlist for ${WAITED[quarters]}. When it is back we email you once and hold it for a day.`
    : `${SOLD_OUT} We can email you when it is back and hold it for a day.`;
}

/** Room for boxes in pools, counted in quarters: `¼ pool`, `1½ pools`, `2 pools`. */
export function quartersText(quarters: number): string {
  if (quarters === 0) return 'No room';
  return `${poolsFigure(quarters)} ${quarters <= 4 ? 'pool' : 'pools'}`;
}

/** Quarter pools as a number of pools in fractions, as a person writes it: `0`, `¾`, `1¼`. */
export function poolsFigure(quarters: number): string {
  const whole = Math.floor(quarters / 4);
  const part = ['', '¼', '½', '¾'][quarters % 4] ?? '';
  return whole === 0 && part !== '' ? part : `${whole}${part}`;
}

/** Whether the account is paid, and so can buy machines and box room. */
export function buysExtras(view: BillingResponse | null): boolean {
  return view !== null && !view.unlimited && (view.plan === 'pro' || view.plan === 'ultra');
}

/** Whole days left of the account's trial, counted up: 7 on its first day, 1 on its last. */
export function trialDaysLeft(view: BillingResponse, now: number): number {
  return Math.max(0, Math.ceil((view.trialEndsAt - now) / (24 * 60 * 60 * 1000)));
}

/**
 * A monthly figure from `MONTHLY_PRICE` as a subscription billed in `currency`
 * pays it: `€12` in euros, `$12` otherwise (Paddle bills any other currency as
 * its conversion of the dollar price, which `paddleConverts` names). Before
 * there is a subscription it reads as Europe and the US pay it: `$12 / €12`.
 */
export function price(amount: number, currency: string | null): string {
  if (currency === null) return `$${amount} / €${amount}`;
  return currency === 'EUR' ? `€${amount}` : `$${amount}`;
}

/**
 * The plan as the screen prices it: a subscription in the currency Paddle bills
 * it in, and before one, in the currency Paddle would bill this visitor in
 * (`visitor`, null while unknown or where Paddle cannot place them).
 */
export function inVisitorCurrency(
  answer: BillingResponse | null,
  visitor: string | null,
): BillingResponse | null {
  if (answer === null || answer.currency !== null || visitor === null) return answer;
  return { ...answer, currency: visitor };
}

/** Whether Paddle bills the subscription in a currency it converts the dollar price into. */
export function paddleConverts(currency: string | null): currency is string {
  return currency !== null && currency !== 'USD' && currency !== 'EUR';
}

/** What the account's plan is read and changed through. */
export interface BillingSource {
  account(): ActiveBrowserAccount | null;
  /** Run one request with the account's live access token, refreshing it once on a 401. */
  authorize<T>(signal: AbortSignal, request: (accessToken: string) => Promise<T>): Promise<T>;
  /** Hears that the account's plan changed elsewhere in this tab; returns the unsubscribe. */
  onChanged(listener: () => void): () => void;
  /** Tells every other reader in this tab that the plan changed. */
  changed(): void;
}

/**
 * How a change ended, for the screen to say: done, refused with the server's
 * reason, or failed without an answer.
 */
export type BillingResult =
  | { readonly kind: 'done' }
  | { readonly kind: 'refused'; readonly code: string }
  | { readonly kind: 'failed' };

/**
 * A Paddle page (checkout or the customer portal) in a tab of its own.
 *
 * Opened by the press itself, before the server has named the page, because a
 * browser lets only a user gesture open a window; it is pointed at the page
 * once the answer lands, or closed if none comes. Paddle's script runs on the
 * website and Paddle's own domains, never on this origin, and the page gets no
 * handle back to this one: its opener is cut before it navigates.
 */
export interface PaddleTab {
  /** Shows Paddle's customer portal. */
  go(url: string): void;
  /**
   * Shows a checkout on the website's `/pay`, and tells it in the address's
   * fragment how to bring the account back once it is paid: `#tab` closes the
   * tab opened for it, `#app` (no tab could be opened, so it is shown in this
   * one's place) loads the app again.
   */
  pay(url: string): void;
  close(): void;
}

export function openPaddleTab(): PaddleTab {
  const opened = window.open('about:blank', '_blank');
  if (opened !== null) opened.opener = null;
  /** The tab opened for the page, or null when the browser refused one or it was closed. */
  const tab = () => (opened === null || opened.closed ? null : opened);
  return {
    go(url) {
      const target = tab();
      if (target === null) window.location.assign(url);
      else target.location.replace(url);
    },
    pay(url) {
      const target = tab();
      if (target === null) window.location.assign(`${url}#app`);
      else target.location.replace(`${url}#tab`);
    },
    close() {
      opened?.close();
    },
  };
}

export interface Billing {
  /**
   * The account's plan; null until the first answer, so a screen can be up
   * at once and say it is checking. A failed read keeps the last answer.
   * Without a subscription to name a currency, its `currency` is the one
   * Paddle would bill this visitor in, once the server has asked Paddle; until
   * then, or where Paddle cannot place the visitor, it stays null and prices
   * read in both.
   */
  readonly view: Accessor<BillingResponse | null>;
  /**
   * The plan another screen read before this one opened, for drawing what
   * `view` will most likely say while it is null. Nothing is bought from it.
   */
  readonly lastKnown: BillingResponse | null;
  /** Ask again, keeping what is on screen until the answer lands. */
  refresh(): void;
  /**
   * Opens a checkout for `plan` in `tab`; the plan arrives once Paddle confirms
   * the payment. `missing` is what the plan list said this browser lacks.
   */
  checkout(
    plan: PaidPlan,
    tab: PaddleTab,
    missing: readonly SessionFeature[],
  ): Promise<BillingResult>;
  changePlan(plan: PaidPlan): Promise<BillingResult>;
  setExtraQuarters(extraQuarters: number): Promise<BillingResult>;
  setExtraMachines(extraMachines: number): Promise<BillingResult>;
  portal(tab: PaddleTab): Promise<BillingResult>;
  /** `asked` hears that the server took the request, before the plan is read again. */
  refund(asked: () => void): Promise<BillingResult>;
  /** Puts the account on the waitlist for Ultra's pool (4) or a Mini box (1) the hosts sold out. */
  joinWaitlist(quarters: WaitedQuarters): Promise<BillingResult>;
  leaveWaitlist(): Promise<BillingResult>;
}

/**
 * The account's plan, for the screen that shows it: created by it, read while
 * it is mounted, released with it. Every change waits for the server, which
 * waits for Paddle: nothing is shown as bought before it is paid.
 *
 * A checkout or the portal opens in its own tab. What is paid or changed there
 * shows here once Paddle has told the server: the server announces it on the
 * account's event stream (`billing-changed`), and the plan is read again.
 *
 * `lastKnown` starts from the plan another screen read last, for a screen that
 * only shows it. One that buys goes without: a purchase names absolute counts,
 * and counted from an old plan it would buy the wrong ones.
 */
export function createBilling(
  source: () => BillingSource,
  options: { readonly lastKnown?: boolean } = {},
): Billing {
  const lastKnown = untrack(() => lastPlan.recall(source().account())) ?? null;
  const known = options.lastKnown === true ? lastKnown : null;
  const [view] = createSignal<BillingResponse | null>(
    (previous) => {
      const { account, authorize } = source();
      const current = account();
      if (current === null) return null;
      const request = new AbortController();
      onCleanup(() => request.abort());
      return runForComputation(
        Effect.tryPromise({
          try: () => {
            const answer = authorize(request.signal, (token) =>
              fetchBilling(token, request.signal),
            ).then((next) => lastPlan.keep(current, next));
            return previous === undefined && known === null ? heldForSkeleton(answer) : answer;
          },
          catch: (cause) => cause,
        }).pipe(
          Effect.tapError((cause) =>
            Effect.sync(() => logger.warn('billing_read_failed', { error: String(cause) })),
          ),
          Effect.orElseSucceed(() => previous ?? known),
        ),
      );
    },
    { loadingValue: known },
  );

  /** The currency Paddle bills this visitor in, by their address: asked once, for prices before a plan. */
  const [localCurrency] = createSignal<string | null>(
    () => {
      if (source().account() === null) return null;
      const request = new AbortController();
      onCleanup(() => request.abort());
      return fetchBillingOffer(request.signal).then(
        (offer) => offer.currency,
        (cause: unknown) => {
          logger.warn('billing_offer_failed', { error: String(cause) });
          return null;
        },
      );
    },
    { loadingValue: null },
  );
  const shown = () => inVisitorCurrency(view(), localCurrency());

  const lifetime = {
    signal: screenLifetime(
      (listener) => source().onChanged(listener),
      () => refresh(view),
    ),
  };

  async function run<T>(
    operation: string,
    request: (token: string) => Promise<BillingOutcome<T>>,
    done?: (value: T) => void,
  ): Promise<BillingResult> {
    try {
      const outcome = await source().authorize(lifetime.signal, request);
      if (outcome.kind === 'refused') return outcome;
      done?.(outcome.value);
      return { kind: 'done' };
    } catch (error) {
      logger.warn('billing_change_failed', { operation, error: String(error) });
      return { kind: 'failed' };
    }
  }

  const changed = () => {
    lastPlan.forget();
    source().changed();
    refresh(view);
  };

  const inTab = async (
    operation: string,
    tab: PaddleTab,
    show: (url: string) => void,
    request: (token: string) => Promise<BillingOutcome<string>>,
  ): Promise<BillingResult> => {
    const result = await run(operation, request, show);
    if (result.kind !== 'done') tab.close();
    return result;
  };

  return {
    view: shown,
    lastKnown,
    refresh: () => refresh(view),
    checkout: (plan, tab, missing) =>
      inTab(
        'checkout',
        tab,
        (url) => tab.pay(url),
        (token) => startCheckout(token, plan, missing, lifetime.signal),
      ),
    portal: (tab) =>
      inTab(
        'portal',
        tab,
        (url) => tab.go(url),
        (token) => openBillingPortal(token, lifetime.signal),
      ),
    changePlan: (plan) => run('plan', (token) => changePlan(token, plan, lifetime.signal), changed),
    setExtraQuarters: (extraQuarters) =>
      run('pools', (token) => setExtraQuarters(token, extraQuarters, lifetime.signal), changed),
    setExtraMachines: (extraMachines) =>
      run('machines', (token) => setExtraMachines(token, extraMachines, lifetime.signal), changed),
    refund: (asked) =>
      run(
        'refund',
        (token) => refundFirstPayment(token, lifetime.signal),
        () => {
          asked();
          changed();
        },
      ),
    joinWaitlist: (quarters) =>
      run('waitlist', (token) => joinWaitlist(token, quarters, lifetime.signal), changed),
    leaveWaitlist: () => run('waitlist', (token) => leaveWaitlist(token, lifetime.signal), changed),
  };
}
