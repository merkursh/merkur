import type { Device } from '@merkur/shared';
import {
  type BillingPlan,
  type BillingResponse,
  BOX_SIZE_QUARTER_POOLS,
  BOX_SIZE_SPECS,
  MAX_EXTRA_POOLS,
  MONTHLY_PRICE,
  type PaidPlan,
  PLAN_MACHINES,
  PLAN_QUARTER_POOLS,
  REFUND_WINDOW_MS,
  type SessionFeature,
  SNAPSHOT_BYTES_PER_QUARTER_POOL,
  SNAPSHOTS_PER_QUARTER_POOL,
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
  openPaddleTab,
  type PaddleTab,
  paddleConverts,
  price,
} from '../app/billing';
import BusyLabel from '../components/BusyLabel';
import HoldButton from '../components/HoldButton';
import MessageSlot from '../components/MessageSlot';
import RowChevron from '../components/RowChevron';
import { BoneLine, SkeletonSection } from '../components/SettingsSkeleton';
import StandingNotice from '../components/StandingNotice';
import { createSteel } from '../components/steel';
import { truncatedTooltip } from '../components/truncated';
import { useViewShown } from '../components/view-visibility';
import { ariaBool } from '../lib/aria';
import { missingSessionFeatures, SUPPORTED_BROWSERS_URL } from '../lib/browser-support';
import type { SteelMaterial } from '../lib/steel';
import { createSubmission, DONE, refused } from '../lib/submission';

const PLAN_LABEL: Readonly<Record<BillingPlan, string>> = {
  free: 'Free',
  pro: 'Pro',
  ultra: 'Ultra',
};

/** Each plan's metal: graphite for Free, titanium for Pro, anodised violet for Ultra. */
const MATERIAL: Readonly<Record<BillingPlan, SteelMaterial>> = {
  free: 'graphite',
  pro: 'titanium',
  ultra: 'violet',
};

const MATERIAL_CLASS: Readonly<Record<BillingPlan, string>> = {
  free: 'steel-graphite',
  pro: 'steel-titanium',
  ultra: 'steel-violet',
};

const PLAN_SHORT: Readonly<Record<PaidPlan, string>> = {
  pro: `${PLAN_MACHINES.pro} machines · Mini box`,
  ultra: `${PLAN_MACHINES.ultra} machines · box pool`,
};

const POOL = BOX_SIZE_SPECS.standard;
const POOL_PROSE = `${POOL.vcpus} vCPU, ${POOL.memoryGiB} GB and ${POOL.diskGiB} GB`;

/** The room each plan's box pool holds: Pro's quarter is one Mini box, Ultra's the whole pool. */
const ROOM_SPEC: Readonly<Record<PaidPlan, string>> = {
  pro: specText(BOX_SIZE_SPECS.mini),
  ultra: specText(POOL),
};

/** Snapshots each plan's room includes. */
const SNAPSHOT_SPEC: Readonly<Record<PaidPlan, string>> = {
  pro: snapshotText(PLAN_QUARTER_POOLS.pro),
  ultra: snapshotText(PLAN_QUARTER_POOLS.ultra),
};

function specText(spec: (typeof BOX_SIZE_SPECS)['small']): string {
  return `${spec.vcpus} vCPU · ${spec.memoryGiB} GB · ${spec.diskGiB} GB`;
}

function snapshotText(quarters: number): string {
  return `${quarters * SNAPSHOTS_PER_QUARTER_POOL} · up to ${(quarters * SNAPSHOT_BYTES_PER_QUARTER_POOL) / 1e9} GB`;
}

const REFUND_DAYS = REFUND_WINDOW_MS / 86_400_000;

/**
 * Pools drawn as pads on the plan card, at most: four pads each, a pad a
 * quarter pool, beside the row of machine notches. More pools than this are
 * counted in the label alone.
 */
const PADS_SHOWN = 4;

/** The pads drawn for each pool: four, or fewer for the part of one Pro holds. */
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

const CHECKOUT_FINE = `Prices include VAT: in euros in Europe and US dollars in the US, and elsewhere as Paddle shows them at checkout. Paddle sells Merkur as merchant of record. You can refund the first payment within ${REFUND_DAYS} days, once per account.`;
const CHANGE_FINE =
  'Prices include VAT. A switch or a pool is charged or credited now for what is left of this period.';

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

export function day(at: number): string {
  return new Date(at).toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
}

/** A share of a payment, to two significant digits: `7%`, `0.42%`. */
const SHARE = new Intl.NumberFormat(undefined, { style: 'percent', maximumSignificantDigits: 2 });
/** Pools in use, which boxes count in quarters: `1.25`. */
const POOLS = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });

/** The pools used of those held, as the plate and the rack say it: `1.5 of 2 pools`. */
export function poolsText(used: number, total: number): string {
  if (total === PLAN_QUARTER_POOLS.pro / 4)
    return used === 0 ? 'Room for a Mini box' : 'Mini box in use';
  return `${POOLS.format(used)} of ${total} ${total === 1 ? 'pool' : 'pools'}`;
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
  setExtraPools(extraPools: number): void;
  portal(): void;
  refund(): void;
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
    setExtraPools(extraPools) {
      act(() => billing.setExtraPools(extraPools));
    },
    portal() {
      inPaddleTab((tab) => billing.portal(tab));
    },
    refund() {
      act(() => billing.refund());
    },
    openBoxes() {
      props.onOpenBoxes();
    },
    openAccount() {
      props.onOpenAccount();
    },
  };

  return (
    <Show when={billing.view()} fallback={<PlanPending />}>
      {(view) => (
        <Switch fallback={<StandingOnly view={view()} />}>
          <Match when={view().available && !view().unlimited && view().plan === 'free'}>
            <FreeView
              view={view()}
              controls={controls}
              missing={missing()}
              awaiting={awaiting()}
              onCheckout={checkout}
            />
          </Match>
          <Match when={view().available && !view().unlimited}>
            <PaidView view={view()} controls={controls} confirmed={awaiting() === view().plan} />
          </Match>
        </Switch>
      )}
    </Show>
  );
};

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
          <BoneLine width="62%" sub class="mt-[6px] text-[12.5px] frame:text-[14px]" />
        </div>
        <div class="flex shrink-0 flex-col items-end gap-[3px]">
          <span class="font-mono text-[13px] tabular-nums">
            <span class="bone-text">$30 a month</span>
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
    class="px-[2px] text-[12px] leading-[1.55] text-meta frame:text-[13px]"
  >
    {props.children}
  </MessageSlot>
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
  readonly detail: string;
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
          <Show when={props.machines.limit} fallback={<>{props.machines.used} machines</>}>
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

/** Free: the plan as it is, the two plans it can become, and the checkout. */
const FreeView: Component<{
  readonly view: BillingResponse;
  readonly controls: Controls;
  readonly missing: readonly SessionFeature[] | null;
  readonly awaiting: PaidPlan | null;
  onCheckout(plan: PaidPlan): void;
}> = (props) => {
  const [pick, setPick] = createSignal<PaidPlan>('ultra');
  const ultra = () => pick() === 'ultra';
  return (
    <>
      <section class="flex flex-col gap-[10px]">
        <SectionHead>Plan</SectionHead>
        <PlanCard
          plan="free"
          name="Free"
          detail={`Up to ${PLAN_MACHINES.free} of your own machines.`}
          price="$0"
          term="No payment method"
          machines={props.view.machines}
          shown={PLAN_MACHINES[pick()]}
          adds={`+${PLAN_MACHINES[pick()] - PLAN_MACHINES.free} with ${PLAN_LABEL[pick()]}`}
        />
      </section>
      <section class="flex flex-col gap-[10px]">
        <SectionHead>Upgrade</SectionHead>
        {/* ui-allow composite: native radios sharing a name rove by themselves. */}
        <div role="radiogroup" aria-label="Plan" class="grid grid-cols-2 gap-[10px]">
          <PlanTile plan="pro" chosen={pick() === 'pro'} onChoose={() => setPick('pro')} />
          <PlanTile plan="ultra" chosen={ultra()} onChoose={() => setPick('ultra')} />
        </div>
        <div class="pref-group">
          <dl class="m-0 flex flex-col px-[14px] py-[2px]">
            <Fact term="Machines">
              <span class="text-[12px] text-meta">now {PLAN_MACHINES.free}</span>
              <span class="font-mono text-[12.5px] tabular-nums text-ink">
                {PLAN_MACHINES[pick()]}
              </span>
            </Fact>
            <Fact term={ultra() ? 'Box pool' : 'Mini box'}>
              <span class="font-mono text-[12.5px] tabular-nums text-ink">{ROOM_SPEC[pick()]}</span>
            </Fact>
            <Fact term="Snapshots">
              <span class="font-mono text-[12.5px] tabular-nums text-ink">
                {SNAPSHOT_SPEC[pick()]}
              </span>
            </Fact>
          </dl>
          <SessionsHere missing={props.missing} />
          <div class="flex flex-col gap-[10px] px-[14px] pb-[14px] pt-1">
            <Show
              when={props.awaiting === pick()}
              fallback={
                <button
                  type="button"
                  class="btn-primary btn-lg !h-11 !justify-between !px-4"
                  aria-busy={ariaBool(props.controls.busy)}
                  aria-disabled={ariaBool(props.controls.busy || props.missing === null)}
                  onClick={() => props.onCheckout(pick())}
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
              <AwaitingPaddle
                plan={pick()}
                busy={props.controls.busy}
                onReopen={() => props.onCheckout(pick())}
              />
            </Show>
            <Notice controls={props.controls}>{CHECKOUT_FINE}</Notice>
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
        They open in the Merkur terminal app on macOS and Linux, or in a{' '}
        <a
          class="text-body underline underline-offset-2"
          href={SUPPORTED_BROWSERS_URL}
          target="_blank"
          rel="noopener"
        >
          supported browser
        </a>
        . Everything else works here.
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
        <b class="font-medium text-ink">Waiting for Paddle.</b> Checkout is open in a new tab;{' '}
        {PLAN_LABEL[props.plan]} starts here as soon as Paddle confirms the payment.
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

/** Pro or Ultra: the plan, the switch to the other, its boxes (and Ultra's pools), and payments. */
const PaidView: Component<{
  readonly view: BillingResponse;
  readonly controls: Controls;
  /** The checkout this screen opened was confirmed. */
  readonly confirmed: boolean;
}> = (props) => {
  const ultra = () => props.view.plan === 'ultra';
  const ending = () => props.view.status !== 'past_due' && props.view.cancelAt !== null;
  const pads = () => padsOf(props.view, props.controls.boxes);
  const term = () => {
    if (props.view.status === 'past_due') return 'Payment retrying';
    if (props.view.cancelAt !== null) return `Ends ${day(props.view.cancelAt)}`;
    return props.view.periodEndsAt === null ? '' : `Renews ${day(props.view.periodEndsAt)}`;
  };
  /** The plan, or once it is ending, what its end does: the term beside it has the day. */
  const detail = () => {
    if (ending()) return 'Boxes and snapshots are erased then.';
    return ultra()
      ? `Up to ${PLAN_MACHINES.ultra} machines, and pools for boxes.`
      : `Up to ${PLAN_MACHINES.pro} machines, and a Mini box.`;
  };
  return (
    <>
      <Standing view={props.view} confirmed={props.confirmed} onPortal={props.controls.portal} />
      <section class="flex flex-col gap-[10px]">
        <SectionHead>Plan</SectionHead>
        <PlanCard
          plan={props.view.plan}
          name={PLAN_LABEL[props.view.plan]}
          detail={detail()}
          keepFiles={ending() ? props.controls.openAccount : undefined}
          price={`${price(
            ultra()
              ? MONTHLY_PRICE.ultra + MONTHLY_PRICE.pool * props.view.extraPools
              : MONTHLY_PRICE.pro,
            props.view.currency,
          )} a month`}
          term={term()}
          machines={props.view.machines}
          pools={{
            pads: pads(),
            used: props.view.pools.used,
            total: props.view.pools.total ?? 0,
          }}
        />
        <Show
          when={ultra()}
          fallback={<UltraOffer currency={props.view.currency} controls={props.controls} />}
        >
          <div class="pref-group">
            <ToPro view={props.view} controls={props.controls} />
          </div>
        </Show>
        <Notice controls={props.controls}>{changeFine(props.view.currency)}</Notice>
      </section>
      <section class="flex flex-col gap-[10px]">
        <SectionHead>Boxes</SectionHead>
        <div class="pref-group">
          <Show when={ultra()}>
            <PoolsRow view={props.view} controls={props.controls} />
          </Show>
          <BoxesRow view={props.view} controls={props.controls} first={!ultra()} />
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
        <b class="font-medium text-warnink">Paddle couldn't take the last payment.</b> It is trying
        again; your boxes stay stopped until it succeeds. If it ends the plan, your boxes and
        snapshots are deleted.
      </StandingNotice>
    </Match>
    <Match when={props.confirmed}>
      <StandingNotice tone="ok" announce>
        <b class="font-medium text-okink">{PLAN_LABEL[props.view.plan]} is active.</b> Paddle
        confirmed the payment
        {props.view.plan === 'ultra'
          ? '; your pool is ready for a box.'
          : '; your Mini box is ready to create.'}
      </StandingNotice>
    </Match>
  </Switch>
);

/**
 * Pro's way up, as Ultra's own plate: what the whole pool holds, and the pool
 * drawn as its four pads, the Mini's quarter Pro has lit and the three Ultra
 * adds ringed in the accent, beside the switch.
 */
const UltraOffer: Component<{ readonly currency: string | null; readonly controls: Controls }> = (
  props,
) => {
  const steel = createSteel(() => ({ material: MATERIAL.ultra, radius: 14 }));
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
          {price(MONTHLY_PRICE.ultra, props.currency)} a month
        </span>
      </div>
      <p class="text-pretty text-[12.5px] leading-[1.55] steel-meta frame:text-[14px]">
        A whole pool of {POOL_PROSE}: four times the Mini's room, enough to build. More pools when
        you need them, and {PLAN_MACHINES.ultra} machines.
      </p>
      <div class="flex items-center justify-between gap-3 pt-[4px]">
        <span class="flex items-center gap-[10px]">
          <span class="flex gap-[2px]" aria-hidden="true">
            <i class="block h-3 w-[6px] rounded-[2px]" data-sk="lit" data-c="acc" />
            <i class="block h-3 w-[6px] rounded-[2px]" data-sk="well" data-c="acc" />
            <i class="block h-3 w-[6px] rounded-[2px]" data-sk="well" data-c="acc" />
            <i class="block h-3 w-[6px] rounded-[2px]" data-sk="well" data-c="acc" />
          </span>
          <span class="font-mono text-[11px] tabular-nums steel-meta">4× the room</span>
        </span>
        <button
          type="button"
          class="btn shrink-0 bg-[rgba(255,255,255,0.92)] text-[#16131f] shadow-raise hover-gated:bg-white"
          aria-label={`Switch to Ultra, ${price(MONTHLY_PRICE.ultra, props.currency)} a month`}
          aria-busy={ariaBool(props.controls.busy)}
          aria-disabled={ariaBool(props.controls.busy)}
          onClick={() => props.controls.switchPlan('ultra')}
        >
          <BusyLabel
            busy={props.controls.busy}
            idle="Switch to Ultra"
            pending="Switching…"
            spinnerClass="h-3 w-3"
          />
        </button>
      </div>
    </div>
  );
};

const ToPro: Component<{ readonly view: BillingResponse; readonly controls: Controls }> = (
  props,
) => {
  /** The boxes take more than Pro's Mini box, which the server refuses to lower below. */
  const boxed = () => props.view.pools.used > PLAN_QUARTER_POOLS.pro / 4;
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
            ? 'Pro holds one Mini box: delete the rest first.'
            : `${PLAN_MACHINES.pro} machines and one Mini box.`}
        </p>
      </div>
      <button
        type="button"
        class="btn-secondary"
        aria-label="Switch to Pro"
        aria-describedby="billing-pro-reason"
        aria-busy={ariaBool(props.controls.busy)}
        aria-disabled={ariaBool(props.controls.busy || boxed())}
        onClick={() => {
          if (!boxed()) props.controls.switchPlan('pro');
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

/** How many pools: one comes with Ultra; one more can go only while a whole one is free. */
const PoolsRow: Component<{ readonly view: BillingResponse; readonly controls: Controls }> = (
  props,
) => {
  const total = () => 1 + props.view.extraPools;
  const freeQuarters = () => 4 * total() - Math.round(props.view.pools.used * 4);
  const removable = () => props.view.extraPools > 0 && freeQuarters() >= 4;
  const addable = () => props.view.extraPools < MAX_EXTRA_POOLS;
  return (
    <div class="pref-row">
      <div class="min-w-0 flex-1">
        <p class="pref-name">Pools</p>
        <p id="billing-pools-reason" class="pref-sub">
          {POOL_PROSE} each. One comes with Ultra; each more is{' '}
          {price(MONTHLY_PRICE.pool, props.view.currency)} a month.
          {props.view.extraPools > 0 && !removable()
            ? ' To remove one, free a whole pool first.'
            : ''}
        </p>
      </div>
      <div class="flex shrink-0 items-center gap-2">
        <button
          type="button"
          class="btn-icon"
          aria-label="Remove a pool"
          aria-describedby="billing-pools-reason"
          aria-busy={ariaBool(props.controls.busy)}
          aria-disabled={ariaBool(props.controls.busy || !removable())}
          onClick={() => {
            if (removable()) props.controls.setExtraPools(props.view.extraPools - 1);
          }}
        >
          <StepGlyph path="M3.5 8h9" />
        </button>
        <span
          class="min-w-[18px] text-center font-mono text-[13px] tabular-nums text-ink"
          aria-live="polite"
        >
          {total()}
          <span class="sr-only">{total() === 1 ? ' pool' : ' pools'}</span>
        </span>
        <button
          type="button"
          class="btn-icon"
          aria-label="Add a pool"
          aria-busy={ariaBool(props.controls.busy)}
          aria-disabled={ariaBool(props.controls.busy || !addable())}
          onClick={() => {
            if (addable()) props.controls.setExtraPools(props.view.extraPools + 1);
          }}
        >
          <StepGlyph path="M8 3.5v9M3.5 8h9" />
        </button>
      </div>
    </div>
  );
};

/** The boxes holding the pools, and the room left: opens Settings → Boxes. */
const BoxesRow: Component<{
  readonly view: BillingResponse;
  readonly controls: Controls;
  /** The group's first row (Pro's, which has no Pools row above it): no rule over it. */
  readonly first: boolean;
}> = (props) => {
  const count = () => props.controls.boxes.length;
  const names = () => props.controls.boxes.map((box) => box.name).join(', ');
  const room = () =>
    roomText(Math.round(4 * (props.view.pools.total ?? 0)) - Math.round(props.view.pools.used * 4));
  return (
    <button
      type="button"
      class={['pref-row pref-press', { 'border-t border-solid border-line1': !props.first }]}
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
          <p class="pref-sub">Invoices, the payment method and cancelling, on Paddle.</p>
        </div>
        <button
          type="button"
          class="btn-secondary"
          aria-label="Manage billing on Paddle, in a new tab"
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
          <div class="pref-row border-t border-solid border-line1">
            <div class="min-w-0 flex-1">
              <p class="pref-name">Refund the first payment</p>
              <p id="billing-refund-reason" class="pref-sub">
                {refund().used === 0
                  ? 'No box has used its room yet, so it is refunded in full.'
                  : `Refunds it less the ${SHARE.format(refund().used)} of its room your boxes used.`}{' '}
                It ends {PLAN_LABEL[props.view.plan]} now: your boxes and snapshots are deleted at
                once and cannot be brought back. Once per account, email and card, until{' '}
                {day(refund().until)}.
              </p>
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
        props.view.unlimited
          ? 'An operator account: no machine or box limits.'
          : 'Plans are not on sale on this server.'
      }
      price=""
      term={props.view.unlimited ? 'Nothing to buy' : ''}
      machines={props.view.machines}
    />
  </section>
);

export default BillingSettings;
