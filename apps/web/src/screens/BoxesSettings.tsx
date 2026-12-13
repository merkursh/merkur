import {
  type BillingResponse,
  BOX_SIZE_SPECS,
  type BoxSize,
  MONTHLY_PRICE,
  PLAN_MACHINES,
} from '@merkur/shared/api-schema';
import {
  type Component,
  createEffect,
  createMemo,
  createSignal,
  type Element,
  Errored,
  For,
  Loading,
  Match,
  onCleanup,
  Show,
  Switch,
} from 'solid-js';

import { type BillingSource, createBilling, price } from '../app/billing';
import {
  type BoxSnapshots,
  type BoxSnapshotsSource,
  createBoxSnapshots,
} from '../app/box-snapshots';
import {
  CONNECTION_PROVIDERS,
  type Connections,
  type ConnectionsSource,
  createConnections,
  PROVIDER_NAME,
} from '../app/connections';
import type { BoxesSheet, SnapshotStart } from '../app/navigation';
import {
  createSecretProfiles,
  type SecretProfiles,
  type SecretProfilesSource,
} from '../app/secret-profiles';
import BusyLabel from '../components/BusyLabel';
import HoldButton from '../components/HoldButton';
import MessageSlot from '../components/MessageSlot';
import RowChevron from '../components/RowChevron';
import {
  BoneControl,
  BoneLine,
  SkeletonRow,
  SkeletonSection,
} from '../components/SettingsSkeleton';
import Sheet from '../components/Sheet';
import StandingNotice from '../components/StandingNotice';
import { createSteel } from '../components/steel';
import { truncatedTooltip } from '../components/truncated';
import { useViewShown } from '../components/view-visibility';
import { ariaBool } from '../lib/aria';
import { rovingFocus } from '../lib/roving-focus';
import { createSubmission, DONE, refused } from '../lib/submission';
import { day, poolsText } from './BillingSettings';
import {
  area,
  type Box,
  type Cell,
  inRackOrder,
  laidOut,
  narrowedToQuarters,
  type Placed,
  POOL_COLUMNS,
  roomFor,
} from './box-rack';
import ConnectionsSettings from './ConnectionsSettings';
import SecretSettings, {
  ADD_ERROR,
  ASSIGN_ERROR,
  BOX_ERRORS,
  OUTCOME_ERROR,
  STATUS_LABEL,
} from './SecretSettings';
import SnapshotSettings, {
  allowanceText,
  SAVE_ERRORS,
  saveAnswer,
  snapshotNameNow,
} from './SnapshotSettings';

const SHEET_TITLE: Readonly<Record<BoxesSheet, string>> = {
  subscriptions: 'Subscriptions',
  profiles: 'Secret profiles',
  snapshots: 'Snapshots',
};

const SIZE_LABEL: Readonly<Record<BoxSize, string>> = {
  mini: 'Mini',
  small: 'Small',
  standard: 'Standard',
  large: 'Large',
};

function specOf(size: BoxSize): string {
  const spec = BOX_SIZE_SPECS[size];
  return `${spec.vcpus} vCPU · ${spec.memoryGiB} GB · ${spec.diskGiB} GB`;
}

/**
 * Where a box stands, as its plate and panel say it: the device's presence,
 * unless this browser has something in flight for it, which is the newer fact.
 */
type BoxState = 'running' | 'down' | 'stopped' | 'starting' | 'failed' | 'connecting' | 'removing';

const STATE_WORD: Readonly<Record<BoxState, string>> = {
  running: 'Running',
  down: 'Down',
  stopped: 'Stopped',
  starting: 'Starting…',
  failed: "Didn't start",
  connecting: 'Connecting…',
  removing: 'Deleting…',
};

/** The lamp a state lights on its plate, in the steel's lamp colours; a stopped box's is dark. */
const LAMP: Readonly<Record<BoxState, 'ok' | 'warn' | 'acc' | null>> = {
  running: 'ok',
  down: 'warn',
  stopped: null,
  starting: 'warn',
  failed: 'warn',
  connecting: 'acc',
  removing: 'warn',
};

/** The rack's places, plates and the New box slot, walked by the arrow keys. */
const ITEM = '[data-roving-item]';

/** How much of the account's pools a box of each size holds. */
const POOL_SHARE: Readonly<Record<BoxSize, string>> = {
  mini: 'A quarter pool',
  small: 'Half a pool',
  standard: 'One pool',
  large: 'Two pools',
};

/**
 * What the free place takes: a size, any size (an operator account), a pool
 * more, or, once Pro's Mini box is made, the room Ultra adds.
 */
type Room = BoxSize | 'any' | 'pool' | 'ultra';

interface RackLayout {
  readonly trays: readonly (Cell & { readonly added: boolean })[];
  readonly plates: readonly Placed<Box>[];
  readonly free: Cell & { readonly room: Room };
  /** On Pro, the rest of the row beside a free Mini place: the room Ultra adds. */
  readonly ultra: Cell | null;
}

/**
 * The rack and the first free place in it for a new box, which takes the rest
 * of its row that is the plan's own. A full rack shows the row a new box would
 * add, ringed in the accent, or on Pro, which buys no pools, the rest of the
 * row beside its Mini, which Ultra adds (beside a free Mini place too, as a
 * way to Ultra); an operator account's rack ends at its free place: the rest
 * of a part row, else a row.
 */
function rackLayout(pools: number | null, boxes: readonly Box[], buysPools: boolean): RackLayout {
  const quarters = pools === null ? null : Math.round(POOL_COLUMNS * pools);
  const capacityFor = (filled: number): number =>
    quarters === null ? Math.floor(filled / POOL_COLUMNS) + 1 : Math.ceil(quarters / POOL_COLUMNS);
  const { plates, trays, filled } = laidOut(inRackOrder(boxes), capacityFor);
  const capacity = capacityFor(filled);
  const recesses = narrowedToQuarters(trays, quarters).map((tray) => ({ ...tray, added: false }));
  const free = (quarters ?? POOL_COLUMNS * capacity) - filled;
  const col = filled % POOL_COLUMNS;
  const rest = POOL_COLUMNS - col;
  const next = { row: Math.floor(filled / POOL_COLUMNS), col, rows: 1 };
  if (free > 0) {
    const cols = Math.min(rest, free);
    const ultra =
      !buysPools && quarters !== null && cols < rest
        ? { ...next, col: col + cols, cols: rest - cols }
        : null;
    return {
      trays: ultra === null ? recesses : [...recesses, { ...ultra, added: true }],
      plates,
      free: { ...next, cols, room: quarters === null ? 'any' : roomFor(free) },
      ultra,
    };
  }
  if (!buysPools && col > 0) {
    const beside = { ...next, cols: rest };
    return {
      trays: [...recesses, { ...beside, added: true }],
      plates,
      free: { ...beside, room: 'ultra' },
      ultra: null,
    };
  }
  const row = Math.max(capacity, Math.ceil(filled / POOL_COLUMNS));
  const added = { row, col: 0, rows: 1, cols: POOL_COLUMNS };
  return {
    trays: [...recesses, { ...added, added: true }],
    plates,
    free: { ...added, room: buysPools ? 'pool' : 'ultra' },
    ultra: null,
  };
}

interface Props {
  readonly billing: BillingSource;
  readonly snapshots: BoxSnapshotsSource;
  readonly secrets: SecretProfilesSource;
  readonly connections: ConnectionsSource;
  /** The account's boxes, live from the device stream. */
  readonly boxes: readonly Box[];
  /** The box this browser is connecting to, if any. */
  readonly connectingId: string | null;
  /** The box this browser is deleting, if any. */
  readonly removingId: string | null;
  /** A sheet another screen asked for, until this tab has opened it. */
  readonly requested: BoxesSheet | null;
  onRequestHandled(): void;
  onOpenBilling(): void;
  onCreateBox(): void;
  /** Opens New box starting from a snapshot. */
  onCreateBoxFrom(snapshot: SnapshotStart): void;
  onConnect(box: Box): void;
  onStart(boxId: string): Promise<boolean>;
  onRemove(box: Box): Promise<void>;
}

/**
 * Settings → Boxes: the account's boxes as plates in a rack of its pools, the
 * chosen box's panel under it, and what every box shares, each a row that
 * opens its sheet. An account without pools sees the rack Ultra would give it.
 */
const BoxesSettings: Component<Props> = (props) => {
  const billing = createBilling(() => props.billing);
  const shown = useViewShown();
  createEffect(shown, (now, before) => {
    if (now && before === false) billing.refresh();
  });

  // The sheet is the tab's, so a request is taken before the plan is known.
  const [sheetOpen, setSheetOpen] = createSignal(false);
  const [sheetKind, setSheetKind] = createSignal<BoxesSheet>('subscriptions');
  const openSheet = (kind: BoxesSheet): void => {
    setSheetKind(kind);
    setSheetOpen(true);
  };
  createEffect(
    () => props.requested,
    (requested) => {
      if (requested === null) return;
      openSheet(requested);
      props.onRequestHandled();
    },
  );

  return (
    <Show when={billing.view()} fallback={<BoxesPending boxes={props.boxes} />}>
      {(view) => (
        <Switch>
          <Match when={view().pools.total !== 0}>
            <BoxesView
              view={view()}
              sources={props}
              sheetOpen={sheetOpen()}
              sheetKind={sheetKind()}
              onOpenSheet={openSheet}
              onCloseSheet={() => setSheetOpen(false)}
            />
          </Match>
          <Match when={view().available}>
            <Teaser onOpenBilling={props.onOpenBilling} />
          </Match>
          <Match when={true}>
            <p class="px-[2px] text-[12.5px] leading-[1.55] text-meta frame:text-[13px]">
              This server offers no boxes.
            </p>
          </Match>
        </Switch>
      )}
    </Show>
  );
};

/**
 * The tab while the plan is read. The device stream has already named the
 * boxes, so the rack is laid out as it will be, a recess where each box's
 * plate goes and the free place after them: the plan's pools only say how
 * much of it is the account's, and the rack is that height whatever they say.
 * An account with boxes has a plan that holds them, so the rows every box
 * shares come too; one without may be on Free, whose rack has nothing under it.
 */
const BoxesPending: Component<{ readonly boxes: readonly Box[] }> = (props) => {
  const layout = createMemo(() => rackLayout(null, props.boxes, true));
  return (
    <>
      <SkeletonSection label="Loading boxes">
        <span class="eyebrow px-[2px]">Boxes</span>
        <div class="rounded-[16px] bg-white/[0.035] px-[10px] pt-[9px] pb-[10px]">
          <div class="flex items-baseline justify-between px-[6px] pb-[8px] font-mono text-[11px] tabular-nums">
            <span class="bone-text-sub">1.5 of 2 pools</span>
            <span class="bone-text-sub">2 of 3 running</span>
          </div>
          <div class="grid grid-cols-4 gap-x-[6px] gap-y-[8px] [grid-auto-rows:62px]">
            <For each={layout().plates}>
              {(plate) => <i class="m-[5px] block rounded-[9px] bg-white/5" style={area(plate)} />}
            </For>
            <i
              class="m-[5px] block rounded-[9px] border border-dashed border-white/10"
              style={area(layout().free)}
            />
          </div>
        </div>
      </SkeletonSection>
      <Show when={props.boxes.length > 0}>
        <SkeletonSection>
          <span class="eyebrow px-[2px]">Shared by every box</span>
          <div class="pref-group">
            <SkeletonRow name="Subscriptions" chevron="bare" />
            <SkeletonRow name="Secret profiles" chevron="bare" />
            <SkeletonRow name="Snapshots" mono chevron="bare" />
          </div>
        </SkeletonSection>
      </Show>
    </>
  );
};

const BoxesView: Component<{
  readonly view: BillingResponse;
  readonly sources: Props;
  readonly sheetOpen: boolean;
  readonly sheetKind: BoxesSheet;
  onOpenSheet(kind: BoxesSheet): void;
  onCloseSheet(): void;
}> = (props) => {
  const snapshots = createBoxSnapshots(() => props.sources.snapshots);
  const secrets = createSecretProfiles(() => props.sources.secrets);
  const connections = createConnections(() => props.sources.connections);
  const shown = useViewShown();
  createEffect(shown, (now, before) => {
    if (!now || before !== false) return;
    snapshots.refresh();
    secrets.refresh();
    connections.refresh();
  });

  const ordered = createMemo(() => inRackOrder(props.sources.boxes));
  /** The box whose sheet is up. */
  const [openId, setOpenId] = createSignal<string | null>(null);
  /** The box the sheet shows, kept while it slides away so it leaves with what it showed. */
  const [shownId, setShownId] = createSignal<string | null>(null);
  const openBox = (boxId: string): void => {
    setShownId(boxId);
    setOpenId(boxId);
  };
  // A box deleted, here or in another browser, takes its sheet with it.
  createEffect(
    () => openId() !== null && !ordered().some((box) => box.id === openId()),
    (gone) => {
      if (gone) setOpenId(null);
    },
  );
  /**
   * Starts asked for from this browser: `starting` until the device stream
   * shows the box up, which is when its daemon has reconnected; `failed` when
   * the server refused, until the next try.
   */
  const [starts, setStarts] = createSignal<ReadonlyMap<string, 'starting' | 'failed'>>(new Map());
  const settle = (boxId: string, outcome: 'starting' | 'failed'): void => {
    setStarts((current) => new Map(current).set(boxId, outcome));
  };
  createEffect(
    () => props.sources.boxes,
    (boxes) => {
      setStarts((current) => {
        if (current.size === 0) return current;
        const next = new Map(current);
        for (const id of current.keys()) {
          const box = boxes.find((candidate) => candidate.id === id);
          if (box === undefined || box.status !== 'offline') next.delete(id);
        }
        return next.size === current.size ? current : next;
      });
    },
  );
  const held = () => props.view.status === 'past_due';

  function stateOf(box: Box): BoxState {
    if (props.sources.removingId === box.id) return 'removing';
    if (props.sources.connectingId === box.id) return 'connecting';
    if (box.status === 'online') return 'running';
    if (box.status === 'degraded') return 'down';
    return starts().get(box.id) ?? 'stopped';
  }

  async function start(box: Box): Promise<void> {
    if (held() || starts().get(box.id) === 'starting') return;
    settle(box.id, 'starting');
    if (!(await props.sources.onStart(box.id))) settle(box.id, 'failed');
  }

  /**
   * The sheet's box as a list of one, keyed by id: another box gets a sheet
   * body of its own, so a save or an error stays with the box it was for,
   * while a change to the same box updates it in place.
   */
  const sheetBox = () => {
    const box = ordered().find((candidate) => candidate.id === shownId());
    return box === undefined ? [] : [box];
  };

  return (
    <>
      <Standing view={props.view} onOpenBilling={props.sources.onOpenBilling} />
      <section class="flex flex-col gap-[10px]">
        <h2 class="eyebrow px-[2px]">Boxes</h2>
        <Rack
          pools={props.view.pools}
          buysPools={props.view.plan === 'ultra'}
          currency={props.view.currency}
          ends={props.view.cancelAt}
          boxes={ordered()}
          openId={openId()}
          held={held()}
          stateOf={stateOf}
          onOpen={openBox}
          onCreate={props.sources.onCreateBox}
          onOpenBilling={props.sources.onOpenBilling}
        />
      </section>
      <section class="flex flex-col gap-[10px]">
        <h2 class="eyebrow px-[2px]">Shared by every box</h2>
        <div class="pref-group">
          <SharedRow title="Subscriptions" onOpen={() => props.onOpenSheet('subscriptions')}>
            <Subscriptions connections={connections} />
          </SharedRow>
          <SharedRow title="Secret profiles" onOpen={() => props.onOpenSheet('profiles')}>
            <Profiles secrets={secrets} />
          </SharedRow>
          <SharedRow title="Snapshots" onOpen={() => props.onOpenSheet('snapshots')}>
            <Pending mono>
              <span class="font-mono text-[11.5px] tabular-nums">
                {allowanceText(snapshots.list().allowance)}
              </span>
            </Pending>
          </SharedRow>
        </div>
      </section>
      <Sheet
        open={props.sheetOpen}
        title={SHEET_TITLE[props.sheetKind]}
        onDismiss={() => props.onCloseSheet()}
      >
        <Switch>
          <Match when={props.sheetKind === 'subscriptions'}>
            <ConnectionsSettings connections={connections} />
          </Match>
          <Match when={props.sheetKind === 'profiles'}>
            <SecretSettings secrets={secrets} />
          </Match>
          <Match when={props.sheetKind === 'snapshots'}>
            <SnapshotSettings snapshots={snapshots} onNewBox={props.sources.onCreateBoxFrom} />
          </Match>
        </Switch>
      </Sheet>
      <Sheet
        open={openId() !== null}
        title={sheetBox()[0]?.name ?? ''}
        onDismiss={() => setOpenId(null)}
      >
        <For each={sheetBox()} keyed={(box) => box.id}>
          {(box) => (
            <BoxSheet
              box={box()}
              state={stateOf(box())}
              held={held()}
              snapshots={snapshots}
              secrets={secrets}
              onConnect={() => props.sources.onConnect(box())}
              onStart={() => void start(box())}
              onRemove={() => {
                // The sheet goes first, so focus is back on the plate, which
                // says Deleting… until the box is gone from the rack.
                setOpenId(null);
                void props.sources.onRemove(box());
              }}
            />
          )}
        </For>
      </Sheet>
    </>
  );
};

/**
 * Boxes held until a payment lands. An end date is not a notice here: the
 * rack carries it, under the boxes it takes.
 */
const Standing: Component<{ readonly view: BillingResponse; onOpenBilling(): void }> = (props) => (
  <Show when={props.view.status === 'past_due'}>
    <StandingNotice
      tone="warn"
      announce
      action={{ label: 'Open Billing', onPress: () => props.onOpenBilling() }}
    >
      <b class="font-medium text-warnink">Your boxes are stopped.</b> Paddle couldn't take the last
      payment; they start again once it does.
    </StandingNotice>
  </Show>
);

/**
 * The pools as a titanium rack, the screen's one display moment. Each box is
 * a plate that opens the box in a sheet, lit while its sheet is up; the rack
 * is one Tab stop, and the arrows walk its plates as they lie.
 */
const Rack: Component<{
  readonly pools: BillingResponse['pools'];
  /** The plan buys pools beyond its own: Ultra. */
  readonly buysPools: boolean;
  /** The currency the subscription is billed in, which an added pool is priced in. */
  readonly currency: string | null;
  /** When the plan ends, taking the boxes and their snapshots with it. */
  readonly ends: number | null;
  readonly boxes: readonly Box[];
  readonly openId: string | null;
  readonly held: boolean;
  stateOf(box: Box): BoxState;
  onOpen(boxId: string): void;
  onCreate(): void;
  /** Opens Billing, from the room beside Pro's free Mini place. */
  onOpenBilling(): void;
}> = (props) => {
  const steel = createSteel(() => ({ material: 'titanium', radius: 16 }));
  const layout = createMemo(() => rackLayout(props.pools.total, props.boxes, props.buysPools));
  const running = () => props.boxes.filter((box) => box.status === 'online').length;
  const roving = rovingFocus({ axis: 'grid', items: ITEM });
  let grid: HTMLDivElement | undefined;
  /**
   * A plate that leaves the rack while it has focus, its box deleted, hands
   * focus to whatever now stands in its place, the New box slot at the last.
   */
  const handOff = (index: number): void => {
    queueMicrotask(() => {
      const items = grid?.querySelectorAll<HTMLElement>(ITEM);
      if (items === undefined || items.length === 0) return;
      items[Math.min(index, items.length - 1)]?.focus();
    });
  };
  return (
    <div ref={steel.host} class="steel steel-titanium rounded-[16px] px-[10px] pt-[9px] pb-[10px]">
      <canvas ref={steel.canvas} class="steel-canvas" />
      <div class="flex items-baseline justify-between px-[6px] pb-[8px] font-mono text-[11px] tabular-nums steel-meta">
        <span>
          <Show when={props.pools.total} keyed fallback="No pool limit">
            {(total) => poolsText(props.pools.used, total)}
          </Show>
        </span>
        <span>
          {props.boxes.length === 0
            ? 'No boxes yet'
            : `${running()} of ${props.boxes.length} running`}
        </span>
      </div>
      <div
        ref={(element) => {
          grid = element;
          roving(element);
        }}
        class="grid grid-cols-4 gap-x-[6px] gap-y-[8px] [grid-auto-rows:62px]"
      >
        <For each={layout().trays} keyed={false}>
          {(tray) => (
            <i
              aria-hidden="true"
              data-sk="well"
              data-c={tray().added ? 'acc' : undefined}
              class="block rounded-[12px]"
              style={area(tray())}
            />
          )}
        </For>
        <For each={layout().plates} keyed={(plate) => plate.item.id}>
          {(plate) => (
            <Plate
              cell={plate()}
              box={plate().item}
              state={props.stateOf(plate().item)}
              open={props.openId === plate().item.id}
              onOpen={() => props.onOpen(plate().item.id)}
              onLeaveFocused={(element) => {
                const items = Array.from(grid?.querySelectorAll(ITEM) ?? []);
                handOff(Math.max(0, items.indexOf(element)));
              }}
            />
          )}
        </For>
        <FreeSlot
          cell={layout().free}
          held={props.held}
          currency={props.currency}
          onCreate={props.onCreate}
        />
        <Show when={layout().ultra}>
          {(cell) => (
            <UltraSlot
              cell={cell()}
              currency={props.currency}
              onOpenBilling={props.onOpenBilling}
            />
          )}
        </Show>
      </div>
      <Show when={props.ends}>
        {(ends) => (
          <p class="flex items-start gap-[7px] px-[6px] pt-[9px] text-[12px] leading-[18px] steel-meta frame:(text-[13px] leading-[20px])">
            {/* On the first line's middle, however the sentence wraps. */}
            <i
              aria-hidden="true"
              data-sk="lit"
              data-c="warn"
              class="mt-[6px] block h-[6px] w-[6px] shrink-0 rounded-full frame:mt-[7px]"
            />
            <span class="text-pretty">
              Boxes and snapshots are erased <span class="steel-ink">{day(ends())}</span>, when
              Ultra ends.
            </span>
          </p>
        )}
      </Show>
    </div>
  );
};

/**
 * A box on the rack. The shader draws the plate; the button over it only
 * lightens under a pointer or a press, since a plate that scaled would leave
 * its drawn edge behind.
 */
const Plate: Component<{
  readonly cell: Cell;
  readonly box: Box;
  readonly state: BoxState;
  readonly open: boolean;
  onOpen(): void;
  /** The plate is leaving the rack with focus on it. */
  onLeaveFocused(element: HTMLElement): void;
}> = (props) => {
  /** A plate one quarter wide (a Mini) has room for its state alone; the label carries its size. */
  const narrow = () => props.cell.cols === 1;
  const caption = () =>
    narrow()
      ? STATE_WORD[props.state]
      : `${STATE_WORD[props.state]} · ${SIZE_LABEL[props.box.box]}`;
  let button: HTMLButtonElement | undefined;
  onCleanup(() => {
    if (button !== undefined && button === document.activeElement) props.onLeaveFocused(button);
  });
  return (
    <button
      ref={button}
      type="button"
      data-sk="plate"
      data-roving-item
      data-on={props.open ? '' : undefined}
      aria-haspopup="dialog"
      aria-label={`${props.box.name}, ${STATE_WORD[props.state]}, ${SIZE_LABEL[props.box.box]}`}
      class={[
        'm-[5px] flex min-w-0 cursor-pointer select-none flex-col items-stretch justify-center gap-[3px] rounded-[9px] border-0 bg-transparent text-left tap-transparent outline-none transition-[background-color] duration-tint hover-gated:bg-[rgba(255,255,255,0.045)] active:bg-[rgba(255,255,255,0.08)] focus-visible:(outline outline-2 outline-offset-2 outline-color-ring) motion-reduce:transition-none',
        narrow() ? 'px-[8px]' : 'px-[11px]',
      ]}
      style={area(props.cell)}
      onClick={() => props.onOpen()}
    >
      <span class="flex min-w-0 items-center gap-[7px]">
        <Lamp state={props.state} />
        <span
          ref={truncatedTooltip(() => props.box.name)}
          class="truncate text-[13.5px] font-medium steel-ink"
        >
          {props.box.name}
        </span>
      </span>
      <span
        ref={truncatedTooltip(caption)}
        class={['truncate text-[11.5px] steel-meta', narrow() ? 'pl-0' : 'pl-[14px]']}
      >
        {caption()}
      </span>
    </button>
  );
};

/** A box's lamp: lit in its state's colour by the steel, or a dark socket for a stopped box. */
const Lamp: Component<{ readonly state: BoxState }> = (props) => (
  <Show
    when={LAMP[props.state]}
    fallback={
      <i
        aria-hidden="true"
        class="block h-[7px] w-[7px] shrink-0 rounded-full bg-[rgba(0,0,0,0.5)] shadow-[inset_0_1px_1px_rgba(0,0,0,0.6),0_1px_0_rgba(255,255,255,0.08)]"
      />
    }
  >
    {(colour) => (
      <i
        aria-hidden="true"
        data-sk="lit"
        data-c={colour()}
        class="block h-[7px] w-[7px] shrink-0 rounded-full"
      />
    )}
  </Show>
);

const PLUS_PATH = 'M8 3.5v9M3.5 8h9';

/** The first free place in the rack, or the pool a new box would add: either starts a new box. */
const FreeSlot: Component<{
  readonly cell: Cell & { readonly room: Room };
  readonly held: boolean;
  readonly currency: string | null;
  onCreate(): void;
}> = (props) => {
  const narrow = () => props.cell.cols === 1;
  const caption = (): string => {
    if (props.held) return 'Once Paddle is paid';
    switch (props.cell.room) {
      case 'any':
        return 'Any size';
      case 'pool':
        return `Adds a pool · ${price(MONTHLY_PRICE.pool, props.currency)} a month`;
      case 'ultra':
        return 'More room on Ultra';
      case 'large':
        return 'Fits any size';
      case 'standard':
        return 'Fits a Standard or two Small';
      case 'small':
        return 'Fits a Small';
      case 'mini':
        return 'Fits a Mini';
    }
  };
  return (
    <button
      type="button"
      data-roving-item
      class={[
        'm-[5px] flex min-w-0 rounded-[9px] border border-dashed border-[rgba(255,255,255,0.22)] bg-transparent tap-transparent hover-gated:border-[rgba(255,255,255,0.4)] aria-disabled:opacity-60',
        narrow()
          ? 'flex-col items-center justify-center gap-[5px] px-[6px] text-center'
          : 'items-center gap-[10px] px-[11px] text-left',
      ]}
      style={area(props.cell)}
      aria-disabled={ariaBool(props.held)}
      onClick={() => {
        if (!props.held) props.onCreate();
      }}
    >
      <span
        aria-hidden="true"
        class="grid h-[26px] w-[26px] shrink-0 place-items-center rounded-full border border-solid border-[rgba(255,255,255,0.3)] steel-ink"
      >
        <svg
          aria-hidden="true"
          viewBox="0 0 16 16"
          class="h-[13px] w-[13px]"
          fill="none"
          stroke="currentColor"
          stroke-width="1.7"
          stroke-linecap="round"
        >
          <path d={PLUS_PATH} />
        </svg>
      </span>
      <span class="flex min-w-0 flex-col gap-px">
        <span class="whitespace-nowrap text-[13.5px] font-medium steel-ink">New box</span>
        {/* A place one quarter wide has room for the name alone; the rack's
            line above it already says what fits. */}
        <span
          ref={truncatedTooltip(caption)}
          class={narrow() ? 'sr-only' : 'truncate text-[11.5px] steel-meta'}
        >
          {caption()}
        </span>
      </span>
    </button>
  );
};

const ARROW_PATH = 'M5.5 10.5 10.5 5.5M6.5 5.5h4v4';

/** Beside Pro's free Mini place, the rest of the row: the room Ultra adds, a press from Billing. */
const UltraSlot: Component<{
  readonly cell: Cell;
  readonly currency: string | null;
  onOpenBilling(): void;
}> = (props) => {
  const caption = () => `4× the room · ${price(MONTHLY_PRICE.ultra, props.currency)} a month`;
  return (
    <button
      type="button"
      data-roving-item
      class="m-[5px] flex min-w-0 items-center gap-[10px] rounded-[9px] border border-solid border-transparent bg-transparent px-[11px] text-left tap-transparent transition-[background-color] duration-tint hover-gated:bg-[rgba(255,255,255,0.045)] active:bg-[rgba(255,255,255,0.08)] motion-reduce:transition-none"
      style={area(props.cell)}
      aria-label={`More room on Ultra, ${caption()}: open Billing`}
      onClick={() => props.onOpenBilling()}
    >
      <span
        aria-hidden="true"
        class="grid h-[26px] w-[26px] shrink-0 place-items-center rounded-full border border-solid border-accentline text-accentink"
      >
        <svg
          aria-hidden="true"
          viewBox="0 0 16 16"
          class="h-[13px] w-[13px]"
          fill="none"
          stroke="currentColor"
          stroke-width="1.7"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d={ARROW_PATH} />
        </svg>
      </span>
      <span class="flex min-w-0 flex-col gap-px">
        <span
          ref={truncatedTooltip(() => 'More room on Ultra')}
          class="truncate text-[13.5px] font-medium steel-ink"
        >
          More room on Ultra
        </span>
        <span ref={truncatedTooltip(caption)} class="truncate text-[11.5px] steel-meta">
          {caption()}
        </span>
      </span>
    </button>
  );
};

/**
 * One box, opened from its plate: a plate of its own with what it is and its
 * one main action, then what it receives and saving its disk, and apart from
 * them, deleting it.
 */
const BoxSheet: Component<{
  readonly box: Box;
  readonly state: BoxState;
  readonly held: boolean;
  readonly snapshots: BoxSnapshots;
  readonly secrets: SecretProfiles;
  onConnect(): void;
  onStart(): void;
  onRemove(): void;
}> = (props) => (
  <div class="flex flex-col gap-4">
    <BoxHead
      box={props.box}
      state={props.state}
      held={props.held}
      onConnect={props.onConnect}
      onStart={props.onStart}
    />
    <div class="pref-group">
      <Errored fallback={<RowNote title="Secrets" note="Unavailable right now." />}>
        <Loading
          fallback={
            <RowPending title="Secrets" reserve={BOX_ERRORS}>
              <BoneControl class="field w-[40%] max-w-[176px] shrink-0 skeleton-late">
                No secrets
              </BoneControl>
            </RowPending>
          }
        >
          <BoxSecrets box={props.box} secrets={props.secrets} />
        </Loading>
      </Errored>
      <Errored fallback={<RowNote title="Snapshots" note="Unavailable right now." />}>
        <Loading
          fallback={
            <RowPending title="Snapshots" reserve={SAVE_ERRORS}>
              <BoneControl class="btn-ghost btn-sm shrink-0 skeleton-late">
                <BusyLabel busy={false} idle="Save now" pending="Saving…" spinnerClass="h-3 w-3" />
              </BoneControl>
            </RowPending>
          }
        >
          <BoxSnapshot box={props.box} snapshots={props.snapshots} />
        </Loading>
      </Errored>
    </div>
    <div class="pref-group">
      <div class="pref-row">
        <div class="min-w-0 flex-1">
          <p class="pref-name">Delete box</p>
          <p id={`box-delete-${props.box.id}`} class="pref-sub">
            Erases its disk. Its snapshots stay.
          </p>
        </div>
        <HoldButton
          class="btn-danger btn-sm shrink-0"
          label={`Hold to delete ${props.box.name}`}
          describedBy={`box-delete-${props.box.id}`}
          busy={props.state === 'removing'}
          onConfirm={() => props.onRemove()}
        >
          Hold to delete
        </HoldButton>
      </div>
    </div>
  </div>
);

const BoxHead: Component<{
  readonly box: Box;
  readonly state: BoxState;
  readonly held: boolean;
  onConnect(): void;
  onStart(): void;
}> = (props) => {
  const steel = createSteel(() => ({ material: 'titanium', radius: 14 }));
  const reasonId = () => `box-start-${props.box.id}`;
  const stopped = () =>
    props.state === 'stopped' || props.state === 'starting' || props.state === 'failed';
  return (
    <div
      ref={steel.host}
      class="steel steel-titanium flex flex-col gap-[18px] rounded-[14px] px-4 pt-[14px] pb-4"
    >
      <canvas ref={steel.canvas} class="steel-canvas" />
      <div class="flex items-center justify-between gap-3">
        {/* Read out as it changes: a start that lands, or one the server refused. */}
        <span
          class="flex min-w-0 items-center gap-[7px] text-[12.5px] steel-ink frame:text-[13px]"
          aria-live="polite"
        >
          <Lamp state={props.state} />
          {STATE_WORD[props.state]}
        </span>
        <span class="shrink-0 font-mono text-[11px] tabular-nums steel-meta">
          {POOL_SHARE[props.box.box]}
        </span>
      </div>
      <div class="flex items-end justify-between gap-3">
        <div class="min-w-0">
          <p class="font-display text-[30px] font-normal leading-none tracking-[-0.01em] steel-ink">
            {SIZE_LABEL[props.box.box]}
          </p>
          <p class="mt-[7px] font-mono text-[11.5px] tabular-nums steel-meta">
            {specOf(props.box.box)}
          </p>
          <Show when={props.held && stopped()}>
            <p id={reasonId()} class="mt-[6px] text-[12px] steel-meta frame:text-[13px]">
              Starts once Paddle takes the payment.
            </p>
          </Show>
        </div>
        <Show
          when={stopped()}
          fallback={
            <button
              type="button"
              class="btn-primary shrink-0"
              aria-busy={ariaBool(props.state === 'connecting')}
              aria-disabled={ariaBool(props.state !== 'running' && props.state !== 'down')}
              onClick={() => {
                if (props.state === 'running' || props.state === 'down') props.onConnect();
              }}
            >
              <BusyLabel
                busy={props.state === 'connecting'}
                idle="Connect"
                pending="Connecting…"
                spinnerClass="h-3 w-3"
                onFill
              />
            </button>
          }
        >
          <button
            type="button"
            class="btn-primary shrink-0"
            aria-busy={ariaBool(props.state === 'starting')}
            aria-disabled={ariaBool(props.held || props.state === 'starting')}
            aria-describedby={props.held ? reasonId() : undefined}
            onClick={() => {
              if (!props.held && props.state !== 'starting') props.onStart();
            }}
          >
            <BusyLabel
              busy={props.state === 'starting'}
              idle="Start"
              pending="Starting…"
              spinnerClass="h-3 w-3"
              onFill
            />
          </button>
        </Show>
      </div>
    </div>
  );
};

/**
 * A sheet row whose status or refusal runs the row's full width under its
 * name and control, so the slot that reserves the longest refusal reserves
 * one line where the name's column would have needed two.
 */
const WRAPPED_ROW = 'pref-row flex-wrap gap-y-[3px]';
const ROW_NOTE = 'basis-full text-[12px] text-meta frame:text-[14px]';

/**
 * A sheet row whose facts are on their way: its name, its control's footprint
 * (the children), and a bar where its status goes, in a slot that reserves the
 * row's longest refusal as the loaded row's does.
 */
const RowPending: Component<{
  readonly title: string;
  readonly reserve: readonly string[];
  readonly children: Element;
}> = (props) => (
  <div class={WRAPPED_ROW}>
    <p class="pref-name min-w-0 flex-1">{props.title}</p>
    {props.children}
    <MessageSlot error="" reserve={props.reserve} class={ROW_NOTE}>
      <BoneLine width="58%" sub class="skeleton-late" />
    </MessageSlot>
  </div>
);

/** A sheet row whose facts could not be read. */
const RowNote: Component<{ readonly title: string; readonly note: string }> = (props) => (
  <div class="pref-row">
    <div class="min-w-0 flex-1">
      <p class="pref-name">{props.title}</p>
      <p class="pref-sub">{props.note}</p>
    </div>
  </div>
);

/** The profile this box receives, chosen here; a box the secrets index does not know is added first. */
const BoxSecrets: Component<{ readonly box: Box; readonly secrets: SecretProfiles }> = (props) => {
  const view = () => props.secrets.view();
  const entry = () => view().boxes.find((box) => box.deviceId === props.box.id) ?? null;
  const addable = () => view().addable.some((box) => box.deviceId === props.box.id);
  const ids = () => ({
    select: `box-secrets-${props.box.id}`,
    description: `box-secrets-${props.box.id}-description`,
    error: `box-secrets-${props.box.id}-error`,
  });
  const change = createSubmission(async (run: () => Promise<string>) => {
    const failure = await run();
    return failure === '' ? DONE : refused(failure);
  });

  const assign = (profileId: string | null) =>
    change.submit(async () => {
      const outcome = await props.secrets.assign(props.box.id, profileId);
      if (outcome === 'saved') return '';
      return outcome === 'stale' || outcome === 'unverified'
        ? OUTCOME_ERROR[outcome]
        : ASSIGN_ERROR;
    });
  const add = () =>
    change.submit(async () => {
      const outcome = await props.secrets.addBox(props.box.id);
      if (outcome === 'saved') return '';
      return outcome === 'untrusted' || outcome === 'locked' ? OUTCOME_ERROR[outcome] : ADD_ERROR;
    });

  const status = (): string => {
    if (view().locked) return OUTCOME_ERROR.locked;
    const current = entry();
    if (current !== null) return change.pending() ? 'Sealing…' : STATUS_LABEL[current.status];
    if (addable()) return 'Gets no secrets until you add it. Add it only if it is yours.';
    return STATUS_LABEL['waiting-for-box'];
  };

  return (
    <div class={WRAPPED_ROW}>
      <label for={ids().select} class="pref-name min-w-0 flex-1">
        Secrets
      </label>
      <Switch>
        <Match when={!view().locked && entry()}>
          {(current) => (
            <select
              id={ids().select}
              class="field w-[40%] max-w-[176px] shrink-0"
              aria-disabled={ariaBool(change.pending())}
              aria-busy={ariaBool(change.pending())}
              value={current().profileId ?? ''}
              onChange={(event) => {
                const element = event.currentTarget;
                const choice = element.value === '' ? null : element.value;
                element.value = current().profileId ?? '';
                if (!change.pending()) void assign(choice);
              }}
            >
              <option value="">No secrets</option>
              <For each={view().profiles}>
                {(profile) => <option value={profile.id}>{profile.name}</option>}
              </For>
            </select>
          )}
        </Match>
        <Match when={!view().locked && addable()}>
          <button
            id={ids().select}
            type="button"
            class="btn-ghost btn-sm shrink-0"
            aria-label={`Add ${props.box.name} to receive secrets`}
            aria-describedby={ids().description}
            aria-disabled={ariaBool(change.pending())}
            aria-busy={ariaBool(change.pending())}
            onClick={() => {
              if (!change.pending()) void add();
            }}
          >
            <BusyLabel
              busy={change.pending()}
              idle="Add"
              pending="Adding…"
              spinnerClass="h-3 w-3"
              onFill
            />
          </button>
        </Match>
      </Switch>
      <MessageSlot
        id={ids().description}
        errorId={ids().error}
        attempt={change.attempt()}
        error={change.failure() ?? ''}
        reserve={BOX_ERRORS}
        class={ROW_NOTE}
      >
        <span aria-live="polite">{status()}</span>
      </MessageSlot>
    </div>
  );
};

/** What is saved of this box, and saving its disk now under the box's name and the minute. */
const BoxSnapshot: Component<{ readonly box: Box; readonly snapshots: BoxSnapshots }> = (props) => {
  const list = () => props.snapshots.list();
  const boxId = () =>
    list().boxes.find((source) => source.deviceId === props.box.id)?.boxId ?? null;
  const mine = () => list().snapshots.filter((snapshot) => snapshot.sourceBox === boxId());
  const save = createSubmission(async () =>
    saveAnswer(await props.snapshots.save(props.box.id, snapshotNameNow(props.box.name))),
  );
  const summary = (): string => {
    if (save.pending()) return 'Saving…';
    const own = mine();
    if (own.some((snapshot) => !snapshot.stored)) return 'Copying off the host…';
    const last = own.reduce((latest, snapshot) => Math.max(latest, snapshot.createdAt), 0);
    if (last === 0) return 'None saved yet';
    const when = new Date(last).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
    return `${own.length} saved · last ${when}`;
  };
  const ids = () => ({
    description: `box-snapshot-${props.box.id}-description`,
    error: `box-snapshot-${props.box.id}-error`,
  });
  return (
    <div class={WRAPPED_ROW}>
      <p class="pref-name min-w-0 flex-1">Snapshots</p>
      <button
        type="button"
        class="btn-ghost btn-sm shrink-0"
        aria-describedby={ids().description}
        aria-disabled={ariaBool(save.pending())}
        aria-busy={ariaBool(save.pending())}
        onClick={() => {
          if (!save.pending()) void save.submit();
        }}
      >
        <BusyLabel busy={save.pending()} idle="Save now" pending="Saving…" spinnerClass="h-3 w-3" />
      </button>
      <MessageSlot
        id={ids().description}
        errorId={ids().error}
        attempt={save.attempt()}
        error={save.failure() ?? ''}
        reserve={SAVE_ERRORS}
        class={ROW_NOTE}
      >
        <span aria-live="polite">{summary()}</span>
      </MessageSlot>
    </div>
  );
};

/** A row of what every box shares: its state in a line, and its sheet a press away. */
const SharedRow: Component<{
  readonly title: string;
  onOpen(): void;
  readonly children: Element;
}> = (props) => (
  <button
    type="button"
    class="pref-row pref-press"
    aria-haspopup="dialog"
    onClick={() => props.onOpen()}
  >
    <span class="min-w-0 flex-1">
      <span class="pref-name">{props.title}</span>
      <span class="pref-sub flex min-w-0 flex-wrap items-center gap-x-3 gap-y-px">
        {props.children}
      </span>
    </span>
    <RowChevron />
  </button>
);

/**
 * A shared row's line while its read is on its way, as a bar in the line's
 * own type (`mono` for a line of figures), or why it could not be read.
 */
const Pending: Component<{ readonly mono?: boolean; readonly children: Element }> = (props) => (
  <Errored fallback={<span>Unavailable right now</span>}>
    <Loading
      fallback={
        <BoneLine
          width="100%"
          sub
          class={
            props.mono === true
              ? 'skeleton-late w-[52%] font-mono text-[11.5px]'
              : 'skeleton-late w-[52%]'
          }
        />
      }
    >
      {props.children}
    </Loading>
  </Errored>
);

const Subscriptions: Component<{ readonly connections: Connections }> = (props) => (
  <Pending>
    <Switch>
      <Match when={props.connections.view().locked}>
        <span>Locked in this browser</span>
      </Match>
      <Match when={true}>
        <For each={CONNECTION_PROVIDERS}>
          {(provider) => {
            const on = () => props.connections.view().connections[provider] !== null;
            return (
              <span class="inline-flex items-center gap-[6px]">
                <i
                  aria-hidden="true"
                  class={[
                    'block h-[7px] w-[7px] rounded-full',
                    on() ? 'bg-okink' : 'border border-solid border-edge',
                  ]}
                />
                {PROVIDER_NAME[provider]}
                <span class="sr-only">{on() ? ' connected' : ' not connected'}</span>
              </span>
            );
          }}
        </For>
      </Match>
    </Switch>
  </Pending>
);

const Profiles: Component<{ readonly secrets: SecretProfiles }> = (props) => {
  const names = () =>
    props.secrets
      .view()
      .profiles.map((profile) => profile.name)
      .join(', ');
  return (
    <Pending>
      <Show when={!props.secrets.view().locked} fallback={<span>Locked in this browser</span>}>
        <span ref={truncatedTooltip(names)} class="min-w-0 truncate">
          {names() === '' ? 'None yet' : names()}
        </span>
      </Show>
    </Pending>
  );
};

/** An account without pools: the rack one pool of Ultra gives, and the way to it. */
const Teaser: Component<{ onOpenBilling(): void }> = (props) => {
  const steel = createSteel(() => ({ material: 'graphite', radius: 16, dim: 0.9 }));
  return (
    <section class="flex flex-col gap-[10px]">
      <h2 class="eyebrow px-[2px]">Boxes</h2>
      <div
        ref={steel.host}
        class="steel steel-graphite rounded-[16px] px-[10px] pt-[9px] pb-[10px]"
        aria-hidden="true"
      >
        <canvas ref={steel.canvas} class="steel-canvas" />
        <div class="flex items-baseline justify-between px-[6px] pb-[8px] font-mono text-[11px] tabular-nums steel-meta">
          <span>1 pool</span>
          <span>{specOf('standard')}</span>
        </div>
        <div class="grid grid-cols-2 gap-x-[6px] [grid-auto-rows:62px]">
          <i
            data-sk="well"
            class="block rounded-[12px]"
            style={area({ row: 0, col: 0, rows: 1, cols: 2 })}
          />
          <p
            class="m-0 grid place-items-center text-[12.5px] steel-meta"
            style={area({ row: 0, col: 0, rows: 1, cols: 2 })}
          >
            A Mini box on Pro, all of it on Ultra
          </p>
        </div>
      </div>
      <div class="pref-group">
        <div class="pref-row">
          <div class="min-w-0 flex-1">
            <p class="pref-name">
              Boxes come with Pro and Ultra{' '}
              <span class="inline-block font-mono text-[12px] font-normal tabular-nums text-meta">
                from {price(MONTHLY_PRICE.pro, null)} a month
              </span>
            </p>
            <p class="pref-sub">
              Sandboxes of ours that join your machines and run Claude Code and Codex on your own
              plans. Pro holds one Mini box, enough to run an agent, and links {PLAN_MACHINES.pro}{' '}
              machines; Ultra holds a Standard box or two Small ones, enough to build, and links{' '}
              {PLAN_MACHINES.ultra}.
            </p>
          </div>
          <button
            type="button"
            class="btn-secondary shrink-0"
            onClick={() => props.onOpenBilling()}
          >
            See plans
          </button>
        </div>
      </div>
    </section>
  );
};

export default BoxesSettings;
