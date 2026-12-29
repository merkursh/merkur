import type { Device } from '@merkur/shared';
import {
  type BillingPlan,
  type BillingRefund,
  type BillingResponse,
  BOX_SIZE_QUARTER_POOLS,
  BOX_SIZE_SPECS,
  MAX_EXTRA_MACHINES,
  MAX_EXTRA_QUARTERS,
  MONTHLY_PRICE,
  type PaidPlan,
  PLAN_MACHINES,
  PLAN_QUARTER_POOLS,
  REFUND_WINDOW_MS,
  type SessionFeature,
  SNAPSHOT_BYTES_PER_QUARTER_POOL,
  SNAPSHOTS_PER_QUARTER_POOL,
  type WaitedQuarters,
} from '@merkur/shared/api-schema';
import {
  type Component,
  createEffect,
  createSignal,
  type Element,
  For,
  Match,
  Show,
  Switch,
} from 'solid-js';

import {
  type BillingResult,
  type BillingSource,
  createBilling,
  MINI_BOX,
  openPaddleTab,
  type PaddleTab,
  paddleConverts,
  poolsFigure,
  price,
  quartersText,
  soldOutText,
  trialDaysLeft,
  ULTRA_POOL,
} from '../app/billing';
import { createArrival } from '../components/Arrival';
import BusyLabel from '../components/BusyLabel';
import HoldButton from '../components/HoldButton';
import MessageSlot from '../components/MessageSlot';
import RefundStatus from '../components/RefundStatus';
import RowChevron from '../components/RowChevron';
import { BoneLine, SkeletonSection } from '../components/SettingsSkeleton';
import StandingNotice from '../components/StandingNotice';
import { createSteel } from '../components/steel';
import { truncatedTooltip } from '../components/truncated';
import { useViewShown } from '../components/view-visibility';
import WaitlistButton from '../components/WaitlistButton';
import { ariaBool } from '../lib/aria';
import { missingSessionFeatures, SUPPORTED_BROWSERS_URL } from '../lib/browser-support';
import { LOCALE } from '../lib/locale';
import type { SteelMaterial } from '../lib/steel';
import { createSubmission, DONE, refused } from '../lib/submission';

const PLAN_LABEL: Readonly<Record<BillingPlan, string>> = {
  trial: 'Trial',
  none: 'No plan',
  pro: 'Pro',
  ultra: 'Ultra',
};

/** Each plan's metal: graphite without a paid plan, titanium for Pro, anodised violet for Ultra. */
const MATERIAL: Readonly<Record<BillingPlan, SteelMaterial>> = {
  trial: 'graphite',
  none: 'graphite',
  pro: 'titanium',
  ultra: 'violet',
};

const MATERIAL_CLASS: Readonly<Record<BillingPlan, string>> = {
  trial: 'steel-graphite',
  none: 'steel-graphite',
  pro: 'steel-titanium',
  ultra: 'steel-violet',
};

/** What each plan includes; Mini boxes are an add-on to either, never part of Pro. */
const PLAN_SHORT: Readonly<Record<PaidPlan, string>> = {
  pro: `${PLAN_MACHINES.pro} machines`,
  ultra: `${PLAN_MACHINES.ultra} machines · box pool`,
};

const POOL = BOX_SIZE_SPECS.standard;
const QUARTER = BOX_SIZE_SPECS.mini;
const QUARTER_PROSE = `${QUARTER.vcpus} vCPU, ${QUARTER.memoryGiB} GB and ${QUARTER.diskGiB} GB`;

/** The room Ultra's pool holds, and its snapshots; Pro buys its room a quarter pool at a time. */
const POOL_SPEC = `${POOL.vcpus} vCPU · ${POOL.memoryGiB} GB · ${POOL.diskGiB} GB`;
const POOL_SNAPSHOTS = `${PLAN_QUARTER_POOLS.ultra * SNAPSHOTS_PER_QUARTER_POOL} · up to ${(PLAN_QUARTER_POOLS.ultra * SNAPSHOT_BYTES_PER_QUARTER_POOL) / 1e9} GB`;
const QUARTER_SNAPSHOTS = `${SNAPSHOTS_PER_QUARTER_POOL} · up to ${SNAPSHOT_BYTES_PER_QUARTER_POOL / 1e9} GB per Mini box`;

const REFUND_DAYS = REFUND_WINDOW_MS / 86_400_000;

/**
 * Pools drawn as pads on the plan card, at most: four pads each, a pad a
 * quarter pool, beside the row of machine notches. More pools than this are
 * counted in the label alone.
 */
const PADS_SHOWN = 4;

/** The pads drawn for each pool: four, a pad a quarter pool. */
function poolPads(total: number): readonly number[] {
  const quarters = Math.round(4 * total);
  return Array.from({ length: Math.ceil(quarters / 4) }, (_, pool) =>
    Math.min(4, quarters - 4 * pool),
  );
}

/**
 * The room the pads take beside the label: each pool's pads (6 px wide, 2 px
 * apart), 7 px after each pool, and 6 px more.
 */
function padsWidth(total: number): number {
  return poolPads(total).reduce((width, pads) => width + pads * 8 - 2 + 7, 6);
}

const CHECKOUT_FINE =
  'Prices include VAT or sales tax. You buy from Paddle, our reseller and merchant of record. It shows the final total in your currency before you pay.';
const CHANGE_FINE =
  'Prices include VAT. When you change your plan, machines or boxes, the difference for the rest of this billing period is charged or credited now.';

/** The change fine print, and for a subscription Paddle bills in a currency of its own conversion, which. */
function changeFine(currency: string | null): string {
  return paddleConverts(currency)
    ? `${CHANGE_FINE} Paddle bills these dollar prices in ${currency} at its exchange rate.`
    : CHANGE_FINE;
}

const FAILED_ERROR = 'Unable to reach billing. Nothing changed; try again.';

/** What a refused change says, by the server's reason. */
function refusal(code: string): string {
  switch (code) {
    case 'boxes_need_pools':
      return 'Your boxes use that room. Delete a box first.';
    case 'machines_need_room':
      return 'Your linked machines use that room. Unlink a machine first.';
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
    case 'room_sold_out':
      return 'Box room is sold out for now, so nothing was charged. It comes back when we add a host.';
    case 'waitlist_unavailable':
      return 'This server keeps no waitlist, so nothing changed.';
    default:
      return FAILED_ERROR;
  }
}

const REFUSALS = [
  FAILED_ERROR,
  ...[
    'boxes_need_pools',
    'machines_need_room',
    'billing_refused',
    'checkout_pending',
    'subscription_exists',
    'refund_unavailable',
    'rate_limited',
    'change_pending',
    'account_unlimited',
    'room_sold_out',
    'waitlist_unavailable',
  ].map(refusal),
];

/** A sentence that follows another in a paragraph, or nothing. */
const then = (sentence: string | null): string => (sentence === null ? '' : ` ${sentence}`);

/**
 * The room the waitlist holds for this account until it buys it, or the
 * hold ends and the room goes to the next place; null while nothing is held.
 */
function heldText(view: BillingResponse, quarters: WaitedQuarters): string | null {
  if (view.heldUntil === null || view.waitlist !== quarters) return null;
  const until = new Date(view.heldUntil).toLocaleString(LOCALE, {
    day: 'numeric',
    month: 'long',
    hour: '2-digit',
    minute: '2-digit',
  });
  return `${quarters === ULTRA_POOL ? 'Ultra is' : 'A Mini box is'} held for you until ${until}, then goes to the next on the waitlist.`;
}

export function day(at: number): string {
  return new Date(at).toLocaleDateString(LOCALE, {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
}

/** A share of a payment, to two significant digits: `7%`, `0.42%`. */
const SHARE = new Intl.NumberFormat(LOCALE, { style: 'percent', maximumSignificantDigits: 2 });
/** The pools used of those held, as the plate and the rack say it: `1½ of 2 pools`. */
export function poolsText(used: number, total: number): string {
  const figure = (pools: number) => poolsFigure(Math.round(pools * 4));
  return `${figure(used)} of ${figure(total)} ${total <= 1 ? 'pool' : 'pools'}`;
}

/** What one quarter pool holds: a running box, a stopped one, or nothing. */
type Pad = 'lit' | 'plate' | 'well';

/**
 * The account's quarter pools, running boxes first: the server's count of what
 * the boxes hold, of which the device stream says how much is running.
 */
function padsOf(view: BillingResponse, boxes: readonly Device[]): readonly Pad[] {
  const total = view.pools.total ?? 0;
  const held = Math.round(view.pools.used * 4);
  let running = 0;
  for (const box of boxes) {
    if (box.box !== null && box.status !== 'offline') running += BOX_SIZE_QUARTER_POOLS[box.box];
  }
  return Array.from({ length: Math.round(4 * total) }, (_, quarter): Pad => {
    if (quarter < Math.min(running, held)) return 'lit';
    return quarter < held ? 'plate' : 'well';
  });
}

/** The largest box the free room takes. */
function roomText(freeQuarters: number): string {
  if (freeQuarters >= BOX_SIZE_QUARTER_POOLS.large) return 'room for a Large box';
  if (freeQuarters >= BOX_SIZE_QUARTER_POOLS.standard) return 'room for a Standard box';
  if (freeQuarters >= BOX_SIZE_QUARTER_POOLS.small) return 'room for a Small box';
  if (freeQuarters >= BOX_SIZE_QUARTER_POOLS.mini) return 'room for a Mini box';
  return 'no room left';
}

/** What every view reads and changes the plan through. */
interface Controls {
  readonly busy: boolean;
  readonly attempt: number;
  readonly error: string;
  readonly boxes: readonly Device[];
  switchPlan(plan: PaidPlan): void;
  setExtraQuarters(extraQuarters: number): void;
  setExtraMachines(extraMachines: number): void;
  portal(): void;
  refund(): void;
  /** Whether this screen asked for the refund and has not said so yet. */
  readonly refundAsked: boolean;
  onRefundAsked(refund: BillingRefund): void;
  joinWaitlist(quarters: WaitedQuarters): void;
  leaveWaitlist(): void;
  openBoxes(): void;
  openAccount(): void;
}

interface Props {
  readonly source: BillingSource;
  /** The account's boxes, from the device stream: what holds the pools, and which run. */
  readonly boxes: readonly Device[];
  /** Opens Settings → Boxes. */
  onOpenBoxes(): void;
  /** Opens Settings → Account, where the data transfer is. */
  onOpenAccount(): void;
  /** The refund just asked for is recorded, and this screen shows it. */
  onRefundRequested(refund: BillingRefund): void;
}

/**
 * The account's plan: what it includes and uses, and every change Paddle
 * takes: a checkout or the customer portal opens in its own tab, a switch or
 * a pool is charged (or credited) now for what is left of the period. Read
 * when the tab opens, on every return to Settings, and on coming back to this
 * tab from Paddle's.
 *
 * The plan is a plate of metal, one per plan, with a notch for each machine
 * it links and a pad for each quarter pool its boxes hold. It is the screen's
 * one display moment; every control around it is a plain row.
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
  /** The plan a checkout is open for, from the moment Paddle's page is up. */
  const [awaiting, setAwaiting] = createSignal<PaidPlan | null>(null);
  /** A checkout opens only under the line it records, so a press before the line is up waits. */
  const checkout = (plan: PaidPlan) => {
    const told = missing();
    if (told === null) return;
    inPaddleTab(async (tab) => {
      const result = await billing.checkout(plan, tab, told);
      if (result.kind === 'done') setAwaiting(plan);
      return result;
    });
  };

  /** Set by the request and spent by the row it brings, which is up only once the plan is read again. */
  let refundAsked = false;

  const controls: Controls = {
    get busy() {
      return pending();
    },
    get attempt() {
      return change.attempt();
    },
    get error() {
      return change.failure() ?? '';
    },
    get boxes() {
      return props.boxes;
    },
    switchPlan(plan) {
      setAwaiting(null);
      act(() => billing.changePlan(plan));
    },
    setExtraQuarters(extraQuarters) {
      act(() => billing.setExtraQuarters(extraQuarters));
    },
    setExtraMachines(extraMachines) {
      act(() => billing.setExtraMachines(extraMachines));
    },
    portal() {
      inPaddleTab((tab) => billing.portal(tab));
    },
    refund() {
      act(() =>
        billing.refund(() => {
          refundAsked = true;
        }),
      );
    },
    get refundAsked() {
      return refundAsked;
    },
    onRefundAsked(refund) {
      refundAsked = false;
      props.onRefundRequested(refund);
    },
    joinWaitlist(quarters) {
      act(() => billing.joinWaitlist(quarters));
    },
    leaveWaitlist() {
      act(() => billing.leaveWaitlist());
    },
    openBoxes() {
      props.onOpenBoxes();
    },
    openAccount() {
      props.onOpenAccount();
    },
  };

  const { host, waiting, Landed } = createArrival();
  return (
    <div ref={host} class="contents">
      <Show when={billing.view()} fallback={waiting(<PlanPending />)}>
        {(view) => (
          <>
            <Switch fallback={<StandingOnly view={view()} />}>
              <Match
                when={
                  view().available &&
                  !view().unlimited &&
                  (view().plan === 'trial' || view().plan === 'none')
                }
              >
                <ChooseView
                  view={view()}
                  controls={controls}
                  missing={missing()}
                  awaiting={awaiting()}
                  onCheckout={checkout}
                />
              </Match>
              <Match when={view().available && !view().unlimited}>
                <PaidView
                  view={view()}
                  controls={controls}
                  confirmed={awaiting() === view().plan}
                />
              </Match>
            </Switch>
            <Landed bones={AFTER_PLAN_HEADING} />
          </>
        )}
      </Show>
    </div>
  );
};

/** Everything the plan's answer brings: all of the tab but its first heading, which the wait shows. */
const AFTER_PLAN_HEADING =
  ':scope > :not(section), :scope > section:first-of-type > :not(.eyebrow), :scope > section ~ section';

/**
 * The plan while it is read: its heading and its plate, every line in the
 * plate's own type and place. What follows the plate (the upgrades, or the
 * plan's rows) depends on the answer, so nothing stands for it.
 */
const PlanPending: Component = () => (
  <SkeletonSection label="Loading your plan">
    <span class="eyebrow px-[2px]">Plan</span>
    <div class="flex h-[172px] flex-col justify-between rounded-[16px] bg-white/[0.035] px-5 pt-[18px] frame:h-[184px]">
      <div class="flex items-start justify-between gap-3">
        <div class="min-w-0 flex-1">
          <BoneLine width="34%" class="font-display text-[38px] leading-none" />
        </div>
        <div class="flex shrink-0 flex-col items-end gap-[3px]">
          <span class="font-mono text-[13px] tabular-nums">
            <span class="bone-text">$39 a month</span>
          </span>
          <span class="text-[12px] frame:text-[13px]">
            <span class="bone-text-sub">Renews January 31, 2027</span>
          </span>
        </div>
      </div>
      <div class="pb-[30px] font-mono text-[12px] tabular-nums">
        <span class="bone-text-sub">7 of 25 machines</span>
      </div>
    </div>
  </SkeletonSection>
);

/** The plan's description line, which a refused change takes the place of. */
const Notice: Component<{ readonly controls: Controls; readonly children: string }> = (props) => (
  <MessageSlot
    id="billing-description"
    errorId="billing-error"
    attempt={props.controls.attempt}
    error={props.controls.error}
    reserve={REFUSALS}
    class="pref-terms px-[2px]"
  >
    {props.children}
  </MessageSlot>
);

/** The account's refund, wherever its plan is shown. */
const Refunded: Component<{ readonly view: BillingResponse; readonly controls: Controls }> = (
  props,
) => (
  <Show when={props.view.refunded}>
    {(refund) => (
      <RefundStatus
        refund={refund()}
        asked={props.controls.refundAsked}
        onAsked={(asked) => props.controls.onRefundAsked(asked)}
      />
    )}
  </Show>
);

/** The refund terms in full, for the two places that state them in short. */
const RefundTermsLink: Component = () => (
  <a
    class="text-ink underline underline-offset-2"
    href="/terms#refunds"
    target="_blank"
    rel="noopener"
  >
    Refund terms
  </a>
);

const SectionHead: Component<{ readonly children: string }> = (props) => (
  <h2 class="eyebrow px-[2px]">{props.children}</h2>
);

/**
 * The plan as a plate: its name in the serif, its price and term, the
 * machines it links as notches along the bottom edge, and on a paid plan the
 * pools as pads beside them, a pad a quarter pool, lit under a running box.
 */
const PlanCard: Component<{
  readonly plan: BillingPlan;
  readonly name: string;
  /** What the rest of the plate does not show: the days a trial has left, what an end erases. */
  readonly detail?: string;
  /** Ultra ending: the way to the data transfer, after the line that says what the end erases. */
  readonly keepFiles?: () => void;
  readonly price: string;
  readonly term: string;
  readonly machines: BillingResponse['machines'];
  /** Notches the row shows: past the plan's own, those a chosen upgrade adds. */
  readonly shown?: number;
  /** What the chosen upgrade adds, beside the machine count. */
  readonly adds?: string;
  readonly pools?: { readonly pads: readonly Pad[]; readonly used: number; readonly total: number };
}> = (props) => {
  const steel = createSteel(() => {
    const limit = props.machines.limit;
    return {
      material: MATERIAL[props.plan],
      radius: 16,
      slots:
        limit === null
          ? undefined
          : {
              count: limit,
              used: Math.min(props.machines.used, limit),
              shown: props.shown ?? limit,
            },
    };
  });
  const padded = () => {
    const pools = props.pools;
    return pools !== undefined && pools.total <= PADS_SHOWN ? pools : null;
  };
  return (
    <div
      ref={steel.host}
      class={`steel ${MATERIAL_CLASS[props.plan]} flex h-[172px] flex-col justify-between rounded-[16px] px-5 pt-[18px] frame:h-[184px]`}
    >
      <canvas ref={steel.canvas} class="steel-canvas" />
      <div class="flex items-start justify-between gap-3">
        <div class="min-w-0">
          <h3 class="font-display text-[38px] font-normal leading-none tracking-[-0.01em] steel-ink">
            {props.name}
          </h3>
          <p class="mt-[6px] text-[12.5px] steel-meta frame:text-[14px]">
            {props.detail}
            <Show when={props.keepFiles}>
              {(keep) => (
                <>
                  {' '}
                  <button
                    type="button"
                    class="focusable relative cursor-pointer rounded-xs border-none bg-transparent p-0 font-medium text-accentink tap-transparent underline-offset-2 hover-gated:underline after:(content-empty absolute inset-x-0 top-1/2 h-11 -translate-y-1/2)"
                    onClick={() => keep()()}
                  >
                    Keep their files
                  </button>
                </>
              )}
            </Show>
          </p>
        </div>
        <div class="flex shrink-0 flex-col items-end gap-[3px] text-right">
          <span class="font-mono text-[13px] tabular-nums text-white">{props.price}</span>
          <span class="text-[12px] steel-meta frame:text-[13px]">{props.term}</span>
        </div>
      </div>
      <div class="flex items-end justify-between gap-3 pb-[30px]">
        <span class="font-mono text-[12px] tabular-nums text-[rgba(248,248,252,0.86)]">
          <Show
            when={props.machines.limit}
            fallback={
              <>
                {props.machines.used} {props.machines.used === 1 ? 'machine' : 'machines'}
              </>
            }
          >
            {(limit) => (
              <>
                {props.machines.used} of {limit()} machines
              </>
            )}
          </Show>
          <Show when={props.adds}>
            {(adds) => <span class="ml-2 text-accentink">{adds()}</span>}
          </Show>
        </span>
        <Show when={props.pools}>
          {(pools) => (
            <span
              class="font-mono text-[11px] tabular-nums steel-meta"
              style={{ 'margin-right': `${padded() === null ? 0 : padsWidth(pools().total)}px` }}
            >
              {poolsText(pools().used, pools().total)}
            </span>
          )}
        </Show>
      </div>
      <Show when={padded()}>
        {(pools) => (
          <span
            data-steel-reserve
            class="absolute bottom-3 right-5 flex gap-[7px]"
            aria-hidden="true"
          >
            <For each={poolPads(pools().total).map((count, pool) => ({ count, pool }))}>
              {(group) => (
                <span class="flex gap-[2px]">
                  <For each={Array.from({ length: group.count }, (_, pad) => pad)}>
                    {(pad) => <PoolPad pad={pools().pads[4 * group.pool + pad] ?? 'well'} />}
                  </For>
                </span>
              )}
            </For>
          </span>
        )}
      </Show>
    </div>
  );
};

const PoolPad: Component<{ readonly pad: Pad }> = (props) => (
  <i
    class="block h-3 w-[6px] rounded-[2px]"
    data-sk={props.pad}
    data-c={props.pad === 'lit' ? 'acc' : undefined}
  />
);

const CHECK_PATH = 'm3.2 7.3 2.4 2.4 5.2-5.4';

const Check: Component<{ readonly class: string }> = (props) => (
  <svg
    aria-hidden="true"
    viewBox="0 0 14 14"
    class={props.class}
    fill="none"
    stroke="currentColor"
    stroke-width="2"
    stroke-linecap="round"
    stroke-linejoin="round"
  >
    <path d={CHECK_PATH} />
  </svg>
);

/**
 * The trial, or the account once it has ended without a plan: what it has,
 * the two plans it can become, and the checkout. Without a plan no session
 * opens, so the plate says so before anything else.
 */
const ChooseView: Component<{
  readonly view: BillingResponse;
  readonly controls: Controls;
  readonly missing: readonly SessionFeature[] | null;
  readonly awaiting: PaidPlan | null;
  onCheckout(plan: PaidPlan): void;
}> = (props) => {
  // An account waiting for Ultra, or holding it, came here for Ultra.
  const [pick, setPick] = createSignal<PaidPlan>(
    props.view.waitlist === ULTRA_POOL ? 'ultra' : 'pro',
  );
  const ultra = () => pick() === 'ultra';
  /** Ultra brings a whole pool, which waits while the hosts have less room on sale. */
  const soldOut = () => ultra() && props.view.room < PLAN_QUARTER_POOLS.ultra;
  const trial = () => props.view.plan === 'trial';
  const days = () => trialDaysLeft(props.view, Date.now());
  const now = () => (trial() ? PLAN_MACHINES.trial : 0);
  /** A plan ended by a refund that is not settled: neither held any more nor paid back yet. */
  const unsettled = () => {
    const { ended, refunded } = props.view;
    if (trial() || ended === null || refunded === null || refunded.status === 'approved') {
      return null;
    }
    return {
      name: `${PLAN_LABEL[ended.plan]} ended`,
      detail: refunded.status === 'pending' ? 'Refund pending' : 'Refund not approved',
    };
  };
  const adds = () => {
    const more = PLAN_MACHINES[pick()] - now();
    if (more <= 0) return undefined;
    // Past the trial the account holds no slot, so the plan's are all it would have.
    return `${now() === 0 ? '' : '+'}${more} with ${PLAN_LABEL[pick()]}`;
  };
  return (
    <>
      <section class="flex flex-col gap-[10px]">
        <SectionHead>Plan</SectionHead>
        <PlanCard
          plan={props.view.plan}
          name={unsettled()?.name ?? PLAN_LABEL[props.view.plan]}
          detail={
            unsettled()?.detail ??
            (trial()
              ? `${days() === 1 ? '1 day' : `${days()} days`} left`
              : 'Choose a plan to open sessions again.')
          }
          price={trial() ? '$0 / €0' : ''}
          term={
            trial()
              ? `Ends ${day(props.view.trialEndsAt)}`
              : `Ended ${day(props.view.ended?.at ?? props.view.trialEndsAt)}`
          }
          machines={props.view.machines}
          shown={PLAN_MACHINES[pick()]}
          adds={adds()}
        />
        <Refunded view={props.view} controls={props.controls} />
      </section>
      <section class="flex flex-col gap-[10px]">
        <SectionHead>{trial() ? 'Keep going' : 'Choose a plan'}</SectionHead>
        {/* ui-allow composite: native radios sharing a name rove by themselves. */}
        <div role="radiogroup" aria-label="Plan" class="grid grid-cols-2 gap-[10px]">
          <PlanTile plan="pro" chosen={pick() === 'pro'} onChoose={() => setPick('pro')} />
          <PlanTile plan="ultra" chosen={ultra()} onChoose={() => setPick('ultra')} />
        </div>
        <div class="pref-group">
          <dl class="m-0 flex flex-col px-[14px] py-[2px]">
            <Fact term="Machines">
              <span class="font-mono text-[12.5px] tabular-nums text-ink">
                {PLAN_MACHINES[pick()]}
              </span>
              <span class="text-[12px] text-meta">
                then {price(MONTHLY_PRICE.machine, null)} each
              </span>
            </Fact>
            <Fact term="Boxes">
              <Show
                when={ultra()}
                fallback={
                  <span class="text-[12px] text-meta">
                    Add-on, {price(MONTHLY_PRICE.quarter, null)} a Mini box
                  </span>
                }
              >
                <Show
                  when={soldOut()}
                  fallback={
                    <Show
                      when={heldText(props.view, ULTRA_POOL)}
                      fallback={
                        <span class="font-mono text-[12.5px] tabular-nums text-ink">
                          {POOL_SPEC}
                        </span>
                      }
                    >
                      {(held) => <span class="text-pretty text-[12px] text-meta">{held()}</span>}
                    </Show>
                  }
                >
                  <span id="billing-ultra-sold-out" class="text-pretty text-[12px] text-meta">
                    {soldOutText(props.view, ULTRA_POOL)}
                  </span>
                </Show>
              </Show>
            </Fact>
            <Fact term="Snapshots">
              <span class="font-mono text-[12.5px] tabular-nums text-ink">
                {ultra() ? POOL_SNAPSHOTS : QUARTER_SNAPSHOTS}
              </span>
            </Fact>
            <Fact term="Renews">
              <span class="text-[13px] text-ink frame:text-[14px]">
                Every month until you cancel
              </span>
            </Fact>
          </dl>
          <SessionsHere missing={props.missing} />
          <div class="flex flex-col gap-[10px] px-[14px] pb-[14px] pt-1">
            <Show
              when={props.awaiting === pick()}
              fallback={
                <Show
                  when={soldOut() && props.view.waitlist !== null}
                  fallback={
                    <button
                      type="button"
                      class="btn-primary btn-lg !h-11 !justify-between !px-4"
                      aria-busy={ariaBool(props.controls.busy)}
                      aria-disabled={ariaBool(
                        props.controls.busy || props.missing === null || soldOut(),
                      )}
                      aria-describedby={soldOut() ? 'billing-ultra-sold-out' : undefined}
                      onClick={() => {
                        if (!soldOut()) props.onCheckout(pick());
                      }}
                    >
                      <BusyLabel
                        busy={props.controls.busy}
                        idle="Continue to checkout"
                        pending="Opening checkout…"
                        spinnerClass="h-3 w-3"
                        onFill
                      />
                      <span class="font-mono text-[13px] tabular-nums text-[rgba(255,255,255,0.82)]">
                        {price(MONTHLY_PRICE[pick()], null)} a month
                      </span>
                    </button>
                  }
                >
                  <WaitlistButton
                    view={props.view}
                    quarters={ULTRA_POOL}
                    controls={props.controls}
                    describedBy="billing-ultra-sold-out"
                    class="btn-primary btn-lg !h-11 !px-4"
                    onFill
                  />
                </Show>
              }
            >
              <AwaitingPaddle
                plan={pick()}
                busy={props.controls.busy}
                onReopen={() => props.onCheckout(pick())}
              />
            </Show>
            <Notice controls={props.controls}>{CHECKOUT_FINE}</Notice>
            <p class="pref-terms px-[2px]">
              You can cancel at any time in Settings, Billing. Within {REFUND_DAYS} days of your
              first payment you can also get it refunded, less the box room you used, once per
              account. Your legal rights stay the same. <RefundTermsLink />
            </p>
          </div>
        </div>
      </section>
    </>
  );
};

/**
 * A paid plan to choose, in its own metal; the accent edge marks the chosen
 * one. A native radio inside the plate, as `ChoiceTile` has it, so the pair is
 * one Tab stop and the arrows choose; the plate wears the radio's focus ring.
 */
const PlanTile: Component<{
  readonly plan: PaidPlan;
  readonly chosen: boolean;
  onChoose(): void;
}> = (props) => {
  const steel = createSteel(() => ({
    material: MATERIAL[props.plan],
    radius: 14,
    selected: props.chosen,
  }));
  return (
    <label
      ref={steel.host}
      class={`steel ${MATERIAL_CLASS[props.plan]} flex h-[118px] cursor-pointer select-none flex-col justify-between rounded-[14px] px-[15px] py-[14px] text-left tap-transparent has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-[3px] has-[:focus-visible]:outline-color-ring`}
    >
      <canvas ref={steel.canvas} class="steel-canvas" />
      <input
        type="radio"
        name="billing-plan"
        class="sr-only"
        checked={props.chosen}
        aria-label={`${PLAN_LABEL[props.plan]}, ${price(MONTHLY_PRICE[props.plan], null)} a month, ${PLAN_SHORT[props.plan]}`}
        onChange={() => props.onChoose()}
      />
      <span class="flex items-start justify-between">
        <span class="font-display text-[28px] leading-none steel-ink">
          {PLAN_LABEL[props.plan]}
        </span>
        <span
          class={[
            'grid h-5 w-5 place-items-center rounded-full bg-[rgba(255,255,255,0.92)] text-[#16131f] transition-[opacity,transform] duration-base motion-reduce:transition-none',
            { 'scale-80 opacity-0': !props.chosen },
          ]}
        >
          <Check class="h-3 w-3" />
        </span>
      </span>
      <span class="flex flex-col gap-px">
        <span class="text-[12.5px] steel-meta">
          <b class="mr-1 font-mono text-[13px] font-medium tabular-nums text-white">
            {price(MONTHLY_PRICE[props.plan], null)}
          </b>
          a month
        </span>
        <span class="text-[12.5px] text-[rgba(248,248,252,0.86)]">{PLAN_SHORT[props.plan]}</span>
      </span>
    </label>
  );
};

const Fact: Component<{ readonly term: string; readonly children: Element }> = (props) => (
  <div class="flex items-baseline justify-between gap-3 border-t border-solid border-line1 py-[9px] first:border-t-0">
    <dt class="text-[13px] text-body frame:text-[14px]">{props.term}</dt>
    <dd class="m-0 flex items-baseline gap-2 text-right">{props.children}</dd>
  </div>
);

/**
 * Whether this browser can open sessions: one verdict, in words and a glyph,
 * never colour alone. A checkout records which of the two it showed, so the
 * line is never a guess: until the browser has answered it says it is checking.
 */
const SessionsHere: Component<{ readonly missing: readonly SessionFeature[] | null }> = (props) => (
  <div id="billing-browser-notice" class="border-t border-solid border-line1 px-[14px] py-3">
    <div class="flex items-center justify-between gap-2">
      <span class="text-[13px] text-body frame:text-[14px]">Sessions in this browser</span>
      <Show when={props.missing} fallback={<span class="chip">Checking</span>}>
        {(missing) => (
          <Show
            when={missing().length > 0}
            fallback={
              <span class="chip-ok">
                <Check class="h-3 w-3" />
                Supported
              </span>
            }
          >
            <span class="chip-bad">
              <svg
                aria-hidden="true"
                viewBox="0 0 12 12"
                class="h-[11px] w-[11px]"
                fill="none"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
              >
                <path d="m3 3 6 6m0-6L3 9" />
              </svg>
              Unsupported
            </span>
          </Show>
        )}
      </Show>
    </div>
    <Show when={(props.missing?.length ?? 0) > 0}>
      <p class="mt-2 text-[12.5px] leading-[1.55] text-meta">
        Open them in the Merkur terminal app on macOS or Linux, or in a{' '}
        <a
          class="text-body underline underline-offset-2"
          href={SUPPORTED_BROWSERS_URL}
          target="_blank"
          rel="noopener"
        >
          supported browser
        </a>
        .
      </p>
    </Show>
  </div>
);

/** A checkout is open in Paddle's tab; the plan lands here when Paddle confirms it. */
const AwaitingPaddle: Component<{
  readonly plan: PaidPlan;
  readonly busy: boolean;
  onReopen(): void;
}> = (props) => (
  <div class="flex min-h-11 flex-col gap-[10px]" role="status">
    <p class="flex items-start gap-[9px] text-[12.5px] leading-[1.55] text-body frame:text-[14px]">
      <span class="spinner mt-[3px] h-3 w-3" aria-hidden="true" />
      <span>
        <b class="font-medium text-ink">Waiting for Paddle.</b> Finish checkout in its tab;{' '}
        {PLAN_LABEL[props.plan]} starts once the payment is confirmed.
      </span>
    </p>
    <button
      type="button"
      class="btn-secondary self-start"
      aria-busy={ariaBool(props.busy)}
      aria-disabled={ariaBool(props.busy)}
      onClick={() => props.onReopen()}
    >
      <BusyLabel
        busy={props.busy}
        idle="Reopen checkout"
        pending="Opening…"
        spinnerClass="h-3 w-3"
      />
    </button>
  </div>
);

/** Pro or Ultra: the plan, the switch to the other, its machines, its room for boxes, and payments. */
const PaidView: Component<{
  readonly view: BillingResponse;
  readonly controls: Controls;
  /** The checkout this screen opened was confirmed. */
  readonly confirmed: boolean;
}> = (props) => {
  const ultra = () => props.view.plan === 'ultra';
  const ending = () => props.view.status !== 'past_due' && props.view.cancelAt !== null;
  const pads = () => padsOf(props.view, props.controls.boxes);
  const quarters = () => PLAN_QUARTER_POOLS[props.view.plan] + props.view.extraQuarters;
  const term = () => {
    if (props.view.status === 'past_due') return 'Payment retrying';
    if (props.view.cancelAt !== null) return `Ends ${day(props.view.cancelAt)}`;
    return props.view.periodEndsAt === null ? '' : `Renews ${day(props.view.periodEndsAt)}`;
  };
  return (
    <>
      <Standing view={props.view} confirmed={props.confirmed} onPortal={props.controls.portal} />
      <section class="flex flex-col gap-[10px]">
        <SectionHead>Plan</SectionHead>
        <PlanCard
          plan={props.view.plan}
          name={PLAN_LABEL[props.view.plan]}
          detail={ending() ? 'Boxes and snapshots are deleted then.' : undefined}
          keepFiles={ending() ? props.controls.openAccount : undefined}
          price={`${price(
            (ultra() ? MONTHLY_PRICE.ultra : MONTHLY_PRICE.pro) +
              MONTHLY_PRICE.machine * props.view.extraMachines +
              MONTHLY_PRICE.quarter * props.view.extraQuarters,
            props.view.currency,
          )} a month`}
          term={term()}
          machines={props.view.machines}
          pools={
            quarters() > 0
              ? { pads: pads(), used: props.view.pools.used, total: quarters() / 4 }
              : undefined
          }
        />
        <Refunded view={props.view} controls={props.controls} />
        <Show when={ultra()} fallback={<UltraOffer view={props.view} controls={props.controls} />}>
          <div class="pref-group">
            <ToPro view={props.view} controls={props.controls} />
          </div>
        </Show>
        <Notice controls={props.controls}>{changeFine(props.view.currency)}</Notice>
      </section>
      <section class="flex flex-col gap-[10px]">
        <SectionHead>Machines</SectionHead>
        <div class="pref-group">
          <MachinesRow view={props.view} controls={props.controls} />
        </div>
      </section>
      <section class="flex flex-col gap-[10px]">
        <SectionHead>Boxes</SectionHead>
        <div class="pref-group">
          <RoomRow view={props.view} controls={props.controls} />
          <Show when={quarters() > 0}>
            <BoxesRow view={props.view} controls={props.controls} />
          </Show>
        </div>
      </section>
      <Payments view={props.view} controls={props.controls} />
    </>
  );
};

/**
 * What the plan's state asks of the user: a payment Paddle is retrying, or a
 * checkout just confirmed. An end date is the plate's: its term and its line.
 */
const Standing: Component<{
  readonly view: BillingResponse;
  readonly confirmed: boolean;
  onPortal(): void;
}> = (props) => (
  <Switch>
    <Match when={props.view.status === 'past_due'}>
      <StandingNotice
        tone="warn"
        announce
        action={{ label: 'Update payment method', onPress: () => props.onPortal() }}
      >
        <b class="font-medium text-warnink">Paddle couldn't take the last payment.</b> Your boxes
        are stopped until a retry succeeds. If it never does, your plan ends and your boxes and
        snapshots are deleted for good.
      </StandingNotice>
    </Match>
    <Match when={props.confirmed}>
      <StandingNotice tone="ok" announce>
        <b class="font-medium text-okink">{PLAN_LABEL[props.view.plan]} is active.</b>
        {props.view.plan === 'ultra' ? ' Your pool is ready for a box.' : ''}
      </StandingNotice>
    </Match>
  </Switch>
);

/**
 * Pro's way up, as Ultra's own plate: what the pool it adds holds, and the
 * pool drawn as its four pads ringed in the accent, beside the switch. While
 * the hosts have no room for the pool, the plate says so and the switch is
 * the waitlist's.
 */
const UltraOffer: Component<{
  readonly view: BillingResponse;
  readonly controls: Controls;
}> = (props) => {
  const steel = createSteel(() => ({ material: MATERIAL.ultra, radius: 14 }));
  const soldOut = () => props.view.room < PLAN_QUARTER_POOLS.ultra;
  const currency = () => props.view.currency;
  const onSteel =
    'btn shrink-0 bg-[rgba(255,255,255,0.92)] text-[#16131f] shadow-raise hover-gated:bg-white';
  return (
    <div
      ref={steel.host}
      class={`steel ${MATERIAL_CLASS.ultra} flex flex-col gap-[10px] rounded-[14px] px-[15px] pt-[14px] pb-[15px]`}
    >
      <canvas ref={steel.canvas} class="steel-canvas" />
      <div class="flex items-start justify-between gap-3">
        <h3 class="font-display text-[28px] font-normal leading-none tracking-[-0.01em] steel-ink">
          Build on Ultra
        </h3>
        <span class="shrink-0 pt-[3px] font-mono text-[13px] tabular-nums text-white">
          {price(MONTHLY_PRICE.ultra, currency())} a month
        </span>
      </div>
      <p
        id="billing-ultra-offer"
        class="text-pretty text-[12.5px] leading-[1.55] steel-meta frame:text-[14px]"
      >
        {PLAN_MACHINES.ultra} machines, and a pool for a Standard box, two Small or four Mini.
        {then(soldOut() ? soldOutText(props.view, ULTRA_POOL) : heldText(props.view, ULTRA_POOL))}
      </p>
      <div class="flex items-center justify-between gap-3 pt-[4px]">
        <span class="flex items-center gap-[10px]">
          <span class="flex gap-[2px]" aria-hidden="true">
            <i class="block h-3 w-[6px] rounded-[2px]" data-sk="well" data-c="acc" />
            <i class="block h-3 w-[6px] rounded-[2px]" data-sk="well" data-c="acc" />
            <i class="block h-3 w-[6px] rounded-[2px]" data-sk="well" data-c="acc" />
            <i class="block h-3 w-[6px] rounded-[2px]" data-sk="well" data-c="acc" />
          </span>
          <span class="font-mono text-[11px] tabular-nums steel-meta">{POOL_SPEC}</span>
        </span>
        <Show
          when={soldOut() && props.view.waitlist !== null}
          fallback={
            <button
              type="button"
              class={onSteel}
              aria-label={`Switch to Ultra, ${price(MONTHLY_PRICE.ultra, currency())} a month`}
              aria-describedby={soldOut() ? 'billing-ultra-offer' : undefined}
              aria-busy={ariaBool(props.controls.busy)}
              aria-disabled={ariaBool(props.controls.busy || soldOut())}
              onClick={() => {
                if (!soldOut()) props.controls.switchPlan('ultra');
              }}
            >
              <BusyLabel
                busy={props.controls.busy}
                idle="Switch to Ultra"
                pending="Switching…"
                spinnerClass="h-3 w-3"
              />
            </button>
          }
        >
          <WaitlistButton
            view={props.view}
            quarters={ULTRA_POOL}
            controls={props.controls}
            describedBy="billing-ultra-offer"
            class={onSteel}
          />
        </Show>
      </div>
    </div>
  );
};

const ToPro: Component<{ readonly view: BillingResponse; readonly controls: Controls }> = (
  props,
) => {
  /**
   * What Pro would leave too small: its room is only the quarters bought on
   * top, and its machines its own and those bought on top. The server refuses
   * to lower below either.
   */
  const boxed = () => Math.round(props.view.pools.used * 4) > props.view.extraQuarters;
  const crowded = () => props.view.machines.used > PLAN_MACHINES.pro + props.view.extraMachines;
  const blocked = () => boxed() || crowded();
  return (
    <div class="pref-row">
      <div class="min-w-0 flex-1">
        <p class="pref-name">
          Switch to Pro{' '}
          <span class="ml-[6px] font-mono text-[12px] font-normal tabular-nums text-meta">
            {price(MONTHLY_PRICE.pro, props.view.currency)} a month
          </span>
        </p>
        <p id="billing-pro-reason" class="pref-sub">
          {boxed()
            ? 'Delete a box first: Pro has less room.'
            : crowded()
              ? 'Unlink a machine first: Pro has fewer slots.'
              : `${PLAN_MACHINES.pro + props.view.extraMachines} machines and any room you added, without Ultra's pool`}
        </p>
      </div>
      <button
        type="button"
        class="btn-secondary"
        aria-label="Switch to Pro"
        aria-describedby="billing-pro-reason"
        aria-busy={ariaBool(props.controls.busy)}
        aria-disabled={ariaBool(props.controls.busy || blocked())}
        onClick={() => {
          if (!blocked()) props.controls.switchPlan('pro');
        }}
      >
        <BusyLabel busy={props.controls.busy} idle="Switch" pending="…" spinnerClass="h-3 w-3" />
      </button>
    </div>
  );
};

const StepGlyph: Component<{ readonly path: string }> = (props) => (
  <svg
    aria-hidden="true"
    viewBox="0 0 16 16"
    class="h-[14px] w-[14px]"
    fill="none"
    stroke="currentColor"
    stroke-width="1.7"
    stroke-linecap="round"
  >
    <path d={props.path} />
  </svg>
);

/** A count with a step down and a step up, each refused in place with its reason described. */
const Stepper: Component<{
  readonly id: string;
  readonly busy: boolean;
  readonly count: string;
  readonly less: string;
  readonly more: string;
  readonly lowerable: boolean;
  readonly raisable: boolean;
  onLower(): void;
  onRaise(): void;
}> = (props) => (
  <div class="flex shrink-0 items-center gap-2">
    <button
      type="button"
      class="btn-icon"
      aria-label={props.less}
      aria-describedby={props.id}
      aria-busy={ariaBool(props.busy)}
      aria-disabled={ariaBool(props.busy || !props.lowerable)}
      onClick={() => {
        if (!props.busy && props.lowerable) props.onLower();
      }}
    >
      <StepGlyph path="M3.5 8h9" />
    </button>
    <span
      class="min-w-[18px] text-center font-mono text-[13px] tabular-nums text-ink"
      aria-live="polite"
    >
      {props.count}
    </span>
    <button
      type="button"
      class="btn-icon"
      aria-label={props.more}
      aria-describedby={props.id}
      aria-busy={ariaBool(props.busy)}
      aria-disabled={ariaBool(props.busy || !props.raisable)}
      onClick={() => {
        if (!props.busy && props.raisable) props.onRaise();
      }}
    >
      <StepGlyph path="M8 3.5v9M3.5 8h9" />
    </button>
  </div>
);

/** How many machines: the plan's own, and each more at its monthly price; one goes only while unused. */
const MachinesRow: Component<{ readonly view: BillingResponse; readonly controls: Controls }> = (
  props,
) => {
  const total = () => PLAN_MACHINES[props.view.plan] + props.view.extraMachines;
  const removable = () => props.view.extraMachines > 0 && props.view.machines.used < total();
  return (
    <div class="pref-row">
      <div class="min-w-0 flex-1">
        <p class="pref-name">Machine slots</p>
        <p id="billing-machines-reason" class="pref-sub">
          {PLAN_MACHINES[props.view.plan]} included, then{' '}
          {price(MONTHLY_PRICE.machine, props.view.currency)} a month each.
          {props.view.extraMachines > 0 && !removable() ? ' Unlink a machine to remove one.' : ''}
        </p>
      </div>
      <Stepper
        id="billing-machines-reason"
        busy={props.controls.busy}
        count={String(total())}
        less="Remove a machine"
        more="Add a machine"
        lowerable={removable()}
        raisable={props.view.extraMachines < MAX_EXTRA_MACHINES}
        onLower={() => props.controls.setExtraMachines(props.view.extraMachines - 1)}
        onRaise={() => props.controls.setExtraMachines(props.view.extraMachines + 1)}
      />
    </div>
  );
};

/**
 * The Mini box add-on, a quarter pool at a step: the room for boxes beyond
 * Ultra's pool, or all of Pro's, each at its monthly price; one goes only
 * while it is free. While the hosts have no room for one more, the step up
 * waits and the row offers the waitlist.
 */
const RoomRow: Component<{ readonly view: BillingResponse; readonly controls: Controls }> = (
  props,
) => {
  const total = () => PLAN_QUARTER_POOLS[props.view.plan] + props.view.extraQuarters;
  const free = () => total() - Math.round(props.view.pools.used * 4);
  const removable = () => props.view.extraQuarters > 0 && free() >= 1;
  const soldOut = () => props.view.room < MINI_BOX;
  return (
    <div class="pref-row">
      <div class="min-w-0 flex-1">
        <p class="pref-name">Mini box add-on</p>
        <p id="billing-room-reason" class="pref-sub">
          ¼ pool: {QUARTER_PROSE}. {price(MONTHLY_PRICE.quarter, props.view.currency)} a month each.
          {props.view.extraQuarters > 0 && !removable() ? ' Delete a box to remove one.' : ''}
          {then(soldOut() ? soldOutText(props.view, MINI_BOX) : heldText(props.view, MINI_BOX))}
        </p>
        <Show when={soldOut() && props.view.waitlist !== null}>
          <WaitlistButton
            view={props.view}
            quarters={MINI_BOX}
            controls={props.controls}
            describedBy="billing-room-reason"
            class="btn-secondary mt-[10px]"
          />
        </Show>
      </div>
      <Stepper
        id="billing-room-reason"
        busy={props.controls.busy}
        count={quartersText(total())}
        less="Remove a Mini box add-on"
        more="Add a Mini box add-on"
        lowerable={removable()}
        raisable={props.view.extraQuarters < MAX_EXTRA_QUARTERS && !soldOut()}
        onLower={() => props.controls.setExtraQuarters(props.view.extraQuarters - 1)}
        onRaise={() => props.controls.setExtraQuarters(props.view.extraQuarters + 1)}
      />
    </div>
  );
};

/** The boxes holding the pools, and the room left: opens Settings → Boxes. */
const BoxesRow: Component<{
  readonly view: BillingResponse;
  readonly controls: Controls;
}> = (props) => {
  const count = () => props.controls.boxes.length;
  const names = () => props.controls.boxes.map((box) => box.name).join(', ');
  const room = () =>
    roomText(Math.round(4 * (props.view.pools.total ?? 0)) - Math.round(props.view.pools.used * 4));
  return (
    <button
      type="button"
      class="pref-row pref-press border-t border-solid border-line1"
      onClick={() => props.controls.openBoxes()}
    >
      <span class="min-w-0 flex-1">
        <span class="pref-name">{count() === 1 ? '1 box' : `${count()} boxes`}</span>
        <span ref={truncatedTooltip(() => names())} class="pref-sub truncate">
          {names() === '' ? '' : `${names()} · `}
          {room()}
        </span>
      </span>
      <RowChevron />
    </button>
  );
};

/** Paddle's portal, and the first payment's refund while it can be had. */
const Payments: Component<{ readonly view: BillingResponse; readonly controls: Controls }> = (
  props,
) => (
  <section class="flex flex-col gap-[10px]">
    <SectionHead>Payments</SectionHead>
    <div class="pref-group">
      <div class="pref-row">
        <div class="min-w-0 flex-1">
          <p class="pref-name">Manage billing</p>
          <p id="billing-cancel-terms" class="pref-terms mt-1">
            Invoices, payment method and cancelling. A cancelled plan runs to the end of the month
            you paid for. Then its boxes and snapshots are deleted for good.
          </p>
        </div>
        <button
          type="button"
          class="btn-secondary"
          aria-label="Manage billing on Paddle, in a new tab"
          aria-describedby="billing-cancel-terms"
          aria-disabled={ariaBool(props.controls.busy)}
          onClick={() => props.controls.portal()}
        >
          Open
          <svg
            aria-hidden="true"
            viewBox="0 0 12 12"
            class="h-3 w-3"
            fill="none"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linecap="round"
          >
            <path d="M4 2.5h5.5V8M9.5 2.5 3 9" />
          </svg>
        </button>
      </div>
      <Show when={props.view.refund}>
        {(refund) => (
          <div class="pref-row flex-col !items-start border-t border-solid border-line1">
            <div>
              <p class="pref-name">Refund the first payment</p>
              {/* The money, what it costs, and the limits: a paragraph each. */}
              <div id="billing-refund-reason" class="mt-1 flex flex-col gap-2">
                <p class="pref-terms">
                  {refund().used === 0
                    ? 'You get the whole first payment back.'
                    : `You get the first payment back, less ${SHARE.format(refund().used)} for the box room you used.`}{' '}
                  Later payments for extra room are not refunded.
                </p>
                <p class="pref-terms">
                  <b class="font-medium text-ink">
                    {PLAN_LABEL[props.view.plan]} ends at once, and your boxes and snapshots are
                    deleted for good.
                  </b>
                </p>
                <p class="pref-terms">
                  Paddle approves the refund first. Then your bank can take a few days to show it.
                </p>
                <p class="pref-terms">
                  Available until {day(refund().until)}, once per account, email and card. Your
                  legal rights stay the same. <RefundTermsLink />
                </p>
              </div>
            </div>
            <HoldButton
              class="btn-danger shrink-0"
              label="Hold to refund the first payment"
              describedBy="billing-refund-reason"
              busy={props.controls.busy}
              onConfirm={() => props.controls.refund()}
            >
              Hold to refund
            </HoldButton>
          </div>
        )}
      </Show>
    </div>
  </section>
);

/** An operator account, or a server that sells no plans: the plan, and why there is nothing to buy. */
const StandingOnly: Component<{ readonly view: BillingResponse }> = (props) => (
  <section class="flex flex-col gap-[10px]">
    <SectionHead>Plan</SectionHead>
    <PlanCard
      plan={props.view.unlimited ? 'ultra' : props.view.plan}
      name={props.view.unlimited ? 'Unlimited' : PLAN_LABEL[props.view.plan]}
      detail={
        props.view.unlimited ? 'No machine or box limits' : 'Plans are not on sale on this server.'
      }
      price=""
      term={props.view.unlimited ? 'Nothing to buy' : ''}
      machines={props.view.machines}
    />
  </section>
);

export default BillingSettings;
