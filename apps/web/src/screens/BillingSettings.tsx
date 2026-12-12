import {
  type BillingPlan,
  type BillingResponse,
  MAX_EXTRA_POOLS,
  MONTHLY_USD,
  type PaidPlan,
  PLAN_MACHINES,
  type SessionFeature,
} from '@merkur/shared/api-schema';
import { type Component, createEffect, createSignal, For, Show } from 'solid-js';

import {
  type BillingResult,
  type BillingSource,
  createBilling,
  openPaddleTab,
  type PaddleTab,
} from '../app/billing';
import BusyLabel from '../components/BusyLabel';
import HoldButton from '../components/HoldButton';
import MessageSlot from '../components/MessageSlot';
import PrefActionRow from '../components/PrefActionRow';
import { useViewShown } from '../components/view-visibility';
import { ariaBool } from '../lib/aria';
import {
  missingFeaturesText,
  missingSessionFeatures,
  SUPPORTED_BROWSERS_URL,
} from '../lib/browser-support';
import { createSubmission, DONE, refused } from '../lib/submission';

const PLAN_LABEL: Readonly<Record<BillingPlan, string>> = {
  free: 'Free',
  pro: 'Pro',
  ultra: 'Ultra',
};

const PLAN_PRICE: Readonly<Record<BillingPlan, string>> = {
  free: '$0',
  pro: `$${MONTHLY_USD.pro} a month incl. VAT`,
  ultra: `$${MONTHLY_USD.ultra} a month incl. VAT`,
};

const PLAN_DETAIL: Readonly<Record<BillingPlan, string>> = {
  free: `${PLAN_MACHINES.free} of your own machines.`,
  pro: `${PLAN_MACHINES.pro} of your own machines.`,
  ultra: `${PLAN_MACHINES.ultra} of your own machines and one box pool: a Standard box or two Small ones.`,
};

const PLANS: readonly BillingPlan[] = ['free', 'pro', 'ultra'];

const FAILED_ERROR = 'Unable to reach billing. Nothing changed; try again.';

/** What a refused change says, by the server's reason. */
function refusal(code: string): string {
  switch (code) {
    case 'boxes_need_pools':
      return 'Your boxes use that room. Delete a box first.';
    case 'billing_refused':
      return 'Paddle refused the change, so nothing was charged. Check the payment method in Manage billing.';
    case 'checkout_pending':
      return 'Paddle is still confirming a payment. It shows here within moments.';
    case 'subscription_exists':
      return 'This account already has a plan.';
    case 'refund_unavailable':
      return 'The first payment can no longer be refunded.';
    case 'rate_limited':
      return 'Too many changes at once. Try again in a few minutes.';
    case 'change_pending':
      return 'Another change is still going through. Try again in a moment.';
    case 'account_unlimited':
      return 'This account has unlimited access and nothing to buy.';
    default:
      return FAILED_ERROR;
  }
}

const REFUSALS = [
  FAILED_ERROR,
  ...[
    'boxes_need_pools',
    'billing_refused',
    'checkout_pending',
    'subscription_exists',
    'refund_unavailable',
    'rate_limited',
    'change_pending',
    'account_unlimited',
  ].map(refusal),
];

function day(at: number): string {
  return new Date(at).toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
}

/** A share of a payment, to two significant digits: `7%`, `0.42%`. */
const SHARE = new Intl.NumberFormat(undefined, { style: 'percent', maximumSignificantDigits: 2 });

interface Props {
  readonly source: BillingSource;
}

/**
 * The account's plan: what it includes and uses, and every change Paddle
 * takes: a checkout or the customer portal opens in its own tab, a switch or
 * a pool is charged (or credited) now for what is left of the period. Read
 * when the tab opens, on every return to Settings, and on coming back to this
 * tab from Paddle's.
 */
const BillingSettings: Component<Props> = (props) => {
  const billing = createBilling(() => props.source);
  /** What the plan list tells this browser about sessions; a checkout carries it to the server. */
  const [missing] = createSignal<readonly SessionFeature[] | null>(() => missingSessionFeatures(), {
    loadingValue: null,
  });
  const shown = useViewShown();
  createEffect(shown, (now, before) => {
    if (now && before === false) billing.refresh();
  });

  const change = createSubmission(async (run: () => Promise<BillingResult>) => {
    const result = await run();
    if (result.kind === 'done') return DONE;
    return refused(result.kind === 'refused' ? refusal(result.code) : FAILED_ERROR);
  });
  const pending = change.pending;
  const act = (run: () => Promise<BillingResult>) => {
    if (!pending()) void change.submit(run);
  };
  /** A Paddle page: the tab is opened by the press itself, before the server names the page. */
  const inPaddleTab = (run: (tab: PaddleTab) => Promise<BillingResult>) => {
    if (pending()) return;
    const tab = openPaddleTab();
    void change.submit(() => run(tab));
  };
  /** A checkout opens only under the line it records, so a press before the line is up waits. */
  const checkout = (plan: PaidPlan) => {
    const told = missing();
    if (told !== null) inPaddleTab((tab) => billing.checkout(plan, tab, told));
  };

  return (
    <Show when={billing.view()} fallback={<div class="pref-group h-[196px]" aria-hidden="true" />}>
      {(view) => (
        <>
          <section class="flex flex-col gap-[10px]">
            <div class="flex items-baseline justify-between gap-2">
              <h2 class="eyebrow">Plan</h2>
              <span class="font-mono text-[12px] tabular-nums text-meta">
                <Show
                  when={view().machines.limit !== null}
                  fallback={<>{view().machines.used} machines</>}
                >
                  {view().machines.used} of {view().machines.limit} machines
                </Show>
              </span>
            </div>
            <MessageSlot
              id="billing-description"
              errorId="billing-error"
              attempt={change.attempt()}
              error={change.failure() ?? ''}
              reserve={REFUSALS}
              class="text-[12.5px] leading-[1.55] text-meta"
            >
              <PlanStanding view={view()} />
            </MessageSlot>
            <div class="pref-group">
              <For each={PLANS}>
                {(plan) => (
                  <PlanRow
                    plan={plan}
                    view={view()}
                    busy={pending()}
                    onChoose={(chosen) =>
                      view().plan === 'free'
                        ? checkout(chosen)
                        : act(() => billing.changePlan(chosen))
                    }
                  />
                )}
              </For>
            </div>
            <Show when={view().plan === 'free' && view().available && !view().unlimited}>
              <SessionSupport missing={missing()} />
            </Show>
          </section>

          <Show when={view().plan === 'ultra' && !view().unlimited}>
            <section class="flex flex-col gap-[10px]">
              <div class="flex items-baseline justify-between gap-2">
                <h2 class="eyebrow">Box pools</h2>
                <span class="font-mono text-[12px] tabular-nums text-meta">
                  {view().pools.used} of {view().pools.total} in use
                </span>
              </div>
              <div class="pref-group">
                <div class="pref-row items-center">
                  <div class="min-w-0 flex-1">
                    <p class="text-[14px] font-medium leading-5 text-ink">
                      {1 + view().extraPools} {view().extraPools === 0 ? 'pool' : 'pools'}
                    </p>
                    <p class="text-[11.5px] leading-[1.5] text-meta">
                      Each is 4 vCPU, 8 GB and 80 GB, reserved for your boxes. One comes with Ultra;
                      more are ${MONTHLY_USD.pool} a month each incl. VAT, charged or credited now
                      for what is left of this period.
                    </p>
                  </div>
                  <div class="flex shrink-0 items-center gap-2">
                    <button
                      type="button"
                      class="btn-ghost btn-sm"
                      aria-disabled={ariaBool(pending() || view().extraPools === 0)}
                      onClick={() => {
                        if (view().extraPools > 0) {
                          act(() => billing.setExtraPools(view().extraPools - 1));
                        }
                      }}
                    >
                      Remove one
                    </button>
                    <button
                      type="button"
                      class="btn-ghost btn-sm"
                      aria-busy={ariaBool(pending())}
                      aria-disabled={ariaBool(pending() || view().extraPools >= MAX_EXTRA_POOLS)}
                      onClick={() => {
                        if (view().extraPools < MAX_EXTRA_POOLS) {
                          act(() => billing.setExtraPools(view().extraPools + 1));
                        }
                      }}
                    >
                      Add one
                    </button>
                  </div>
                </div>
              </div>
            </section>
          </Show>

          <Show when={view().status !== null}>
            <section class="flex flex-col gap-[10px]">
              <h2 class="eyebrow">Payments</h2>
              <div class="pref-group">
                <PrefActionRow
                  title="Manage billing"
                  detail="Invoices, the payment method and cancelling, on Paddle, which sells Merkur as merchant of record."
                >
                  <button
                    type="button"
                    class="btn-ghost btn-sm shrink-0"
                    aria-disabled={ariaBool(pending())}
                    onClick={() => inPaddleTab((tab) => billing.portal(tab))}
                  >
                    Open
                  </button>
                </PrefActionRow>
                <Show when={view().refund}>
                  {(refund) => (
                    <div class="pref-row items-center">
                      <div class="min-w-0 flex-1">
                        <p class="text-[14px] font-medium leading-5 text-ink">
                          Refund the first payment
                        </p>
                        <p id="billing-refund-reason" class="text-[11.5px] leading-[1.5] text-meta">
                          {refund().used === 0
                            ? 'Refunds the first payment in full'
                            : `Refunds the first payment less the ${SHARE.format(refund().used)} your boxes used of its pool,`}{' '}
                          and ends the plan now: your boxes and snapshots are deleted at once and
                          cannot be brought back. Once per account, email and card, until{' '}
                          {day(refund().until)}.
                        </p>
                      </div>
                      <HoldButton
                        class="btn-danger btn-sm shrink-0"
                        label="Hold to refund the first payment"
                        describedBy="billing-refund-reason"
                        busy={pending()}
                        onConfirm={() => act(() => billing.refund())}
                      >
                        Hold to refund
                      </HoldButton>
                    </div>
                  )}
                </Show>
              </div>
            </section>
          </Show>
        </>
      )}
    </Show>
  );
};

/** One sentence on where the plan stands: renewing, ending, or a payment Paddle is retrying. */
const PlanStanding: Component<{ readonly view: BillingResponse }> = (props) => (
  <Show
    when={!props.view.unlimited}
    fallback={<>An operator account: no machine or box limits, and nothing to buy.</>}
  >
    <Show when={props.view.available} fallback={<>Plans are not on sale on this server.</>}>
      <Show
        when={props.view.status === 'past_due'}
        fallback={
          <Show
            when={props.view.cancelAt}
            fallback={
              <Show
                when={props.view.plan !== 'free' ? props.view.periodEndsAt : null}
                fallback={<>Paid through Paddle. A plan starts the moment Paddle confirms it.</>}
              >
                {(renews) => <>Renews on {day(renews())}.</>}
              </Show>
            }
          >
            {(ends) => (
              <>
                Ends on {day(ends())}. Your boxes and snapshots are then deleted and cannot be
                brought back. To take them elsewhere, request a data transfer before then.
              </>
            )}
          </Show>
        }
      >
        Paddle could not take the last payment and is trying again; your boxes are stopped until it
        does. If it ends the plan, your boxes and snapshots are deleted. Update the payment method
        in Manage billing.
      </Show>
    </Show>
  </Show>
);

/**
 * Under the plans a checkout starts from: what sessions need, and whether
 * this browser has it. Every checkout records which of the two it showed, so
 * the line is never a guess: until the browser has answered, it holds its
 * line's height and says nothing.
 */
const SessionSupport: Component<{ readonly missing: readonly SessionFeature[] | null }> = (
  props,
) => (
  <p id="billing-browser-notice" class="min-h-[18px] text-[11.5px] leading-[1.5] text-meta">
    <Show when={props.missing}>
      {(missing) => (
        <Show
          when={missing().length > 0}
          fallback={
            <>
              <svg
                aria-hidden="true"
                viewBox="0 0 14 14"
                class="mr-[5px] inline-block h-3 w-3 align-[-1px] text-ok"
                fill="none"
                stroke="currentColor"
                stroke-width="1.7"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path d="m3.2 7.3 2.4 2.4 5.2-5.4" />
              </svg>
              Works in this browser. Sessions need WebGPU and WebTransport; see the{' '}
              <SupportedBrowsersLink />.
            </>
          }
        >
          This browser can't open sessions: it lacks {missingFeaturesText(missing())}. The Merkur
          terminal app and <SupportedBrowsersLink /> can.
        </Show>
      )}
    </Show>
  </p>
);

const SupportedBrowsersLink: Component = () => (
  <a class="text-body underline" href={SUPPORTED_BROWSERS_URL} target="_blank" rel="noopener">
    supported browsers
  </a>
);

const PlanRow: Component<{
  readonly plan: BillingPlan;
  readonly view: BillingResponse;
  readonly busy: boolean;
  onChoose(plan: PaidPlan): void;
}> = (props) => {
  const current = () => props.view.plan === props.plan;
  /** A paid plan this account can move to here; Free is reached by cancelling. */
  const choosable = (): PaidPlan | null =>
    props.plan !== 'free' && !current() && props.view.available && !props.view.unlimited
      ? props.plan
      : null;
  const action = () => (props.view.plan === 'free' ? 'Choose' : 'Switch');

  return (
    <div class="pref-row items-center">
      <div class="min-w-0 flex-1">
        <p class="text-[14px] font-medium leading-5 text-ink">
          {PLAN_LABEL[props.plan]}{' '}
          <span class="font-mono text-[11.5px] font-normal tabular-nums text-meta">
            {PLAN_PRICE[props.plan]}
          </span>
        </p>
        <p class="text-[11.5px] leading-[1.5] text-meta">{PLAN_DETAIL[props.plan]}</p>
      </div>
      <Show
        when={choosable()}
        fallback={
          <Show when={current()}>
            <span class="shrink-0 text-[12px] text-meta">Current</span>
          </Show>
        }
      >
        {(plan) => (
          <button
            type="button"
            class="btn-ghost btn-sm shrink-0"
            aria-busy={ariaBool(props.busy)}
            aria-disabled={ariaBool(props.busy)}
            aria-label={`${action()} to ${PLAN_LABEL[props.plan]}`}
            onClick={() => props.onChoose(plan())}
          >
            <BusyLabel busy={props.busy} idle={action()} pending="…" spinnerClass="h-3 w-3" />
          </button>
        )}
      </Show>
    </div>
  );
};

export default BillingSettings;
