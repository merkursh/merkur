import type { Device } from '@merkur/shared';
import {
  type BillingResponse,
  BOX_SIZE_HALF_POOLS,
  BOX_SIZE_SPECS,
  type BoxSize,
  MONTHLY_USD,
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
  Show,
  Switch,
} from 'solid-js';

import { type BillingSource, createBilling } from '../app/billing';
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
import type { BoxesSheet } from '../app/navigation';
import {
  createSecretProfiles,
  type SecretProfiles,
  type SecretProfilesSource,
} from '../app/secret-profiles';
import BusyLabel from '../components/BusyLabel';
import HoldButton from '../components/HoldButton';
import MessageSlot from '../components/MessageSlot';
import RowChevron from '../components/RowChevron';
import Sheet from '../components/Sheet';
import StandingNotice from '../components/StandingNotice';
import { createSteel } from '../components/steel';
import { truncatedTooltip } from '../components/truncated';
import { useViewShown } from '../components/view-visibility';
import { ariaBool } from '../lib/aria';
import { createSubmission, DONE, refused } from '../lib/submission';
import { day } from './BillingSettings';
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
  small: 'Small',
  standard: 'Standard',
  large: 'Large',
};

function specOf(size: BoxSize): string {
  const spec = BOX_SIZE_SPECS[size];
  return `${spec.vcpus} vCPU · ${spec.memoryGiB} GB · ${spec.diskGiB} GB`;
}

/** A device that is one of the account's boxes. */
export type Box = Device & { readonly box: BoxSize };

export function isBox(device: Device): device is Box {
  return device.box !== null;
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

/** A place in the rack's grid: a row is one pool, and each of its two columns half of one. */
interface Cell {
  readonly row: number;
  readonly col: number;
  readonly rows: number;
  readonly cols: number;
}

/** What the free place takes: a size, any size (an operator account), or a pool more. */
type Room = BoxSize | 'any' | 'pool';

interface RackLayout {
  readonly trays: readonly (Cell & { readonly added: boolean })[];
  readonly plates: readonly (Cell & { readonly box: Box })[];
  readonly free: Cell & { readonly room: Room };
}

const halvesOf = (box: Box): number => BOX_SIZE_HALF_POOLS[box.box];

/** Largest first, then by name: a Large or a Standard starts a row, and the Smalls pair up after. */
function inRackOrder(boxes: readonly Box[]): readonly Box[] {
  return [...boxes].sort(
    (a, b) => halvesOf(b) - halvesOf(a) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  );
}

function roomFor(halves: number): BoxSize {
  if (halves >= BOX_SIZE_HALF_POOLS.large) return 'large';
  return halves >= BOX_SIZE_HALF_POOLS.standard ? 'standard' : 'small';
}

/**
 * The rack: one pool per row, a recess per pool, the boxes laid in it largest
 * first, and the first free place for a new one. A full rack shows the row a
 * new box would add, ringed in the accent; an operator account's rack always
 * has a free row.
 */
function rackLayout(pools: number | null, boxes: readonly Box[]): RackLayout {
  const plates: (Cell & { readonly box: Box })[] = [];
  /** Rows where a box over one pool starts, and how many pools it takes: one recess holds it. */
  const spans = new Map<number, number>();
  let at = 0;
  for (const box of boxes) {
    const halves = halvesOf(box);
    const row = Math.floor(at / 2);
    if (halves > 2) spans.set(row, halves / 2);
    plates.push(
      halves >= 2
        ? { box, row, col: 0, rows: halves / 2, cols: 2 }
        : { box, row, col: at % 2, rows: 1, cols: 1 },
    );
    at += halves;
  }
  const reached = Math.ceil(at / 2);
  const capacity = pools ?? reached + 1;
  const trays: (Cell & { readonly added: boolean })[] = [];
  for (let row = 0; row < capacity; ) {
    const rows = Math.min(spans.get(row) ?? 1, capacity - row);
    trays.push({ row, col: 0, rows, cols: 2, added: false });
    row += rows;
  }
  const free = 2 * capacity - at;
  if (free > 0) {
    const col = at % 2;
    return {
      trays,
      plates,
      free: {
        row: Math.floor(at / 2),
        col,
        rows: 1,
        cols: col === 1 ? 1 : 2,
        room: pools === null ? 'any' : roomFor(free),
      },
    };
  }
  const row = Math.max(capacity, reached);
  return {
    trays: [...trays, { row, col: 0, rows: 1, cols: 2, added: true }],
    plates,
    free: { row, col: 0, rows: 1, cols: 2, room: 'pool' },
  };
}

/** Where a cell sits in the rack's grid, as its inline style. */
function area(cell: Cell) {
  return {
    'grid-row': `${cell.row + 1} / span ${cell.rows}`,
    'grid-column': `${cell.col + 1} / span ${cell.cols}`,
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
    <Show when={billing.view()} fallback={<RackPending />}>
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

/** The rack's place while the plan is read, in the rack's own metal and height. */
const RackPending: Component = () => (
  <section class="flex flex-col gap-[10px]" aria-busy="true">
    <h2 class="eyebrow px-[2px]">Boxes</h2>
    <div class="steel steel-titanium h-[124px] rounded-[16px]" />
  </section>
);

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
  const [chosenId, setChosenId] = createSignal<string | null>(null);
  /** The chosen box, or the first while none is: a box deleted hands the panel to the next. */
  const chosen = createMemo(
    () => ordered().find((box) => box.id === chosenId()) ?? ordered()[0] ?? null,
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
   * The chosen box as a list of one, keyed by id: another box gets a panel of
   * its own, so a save or an error stays with the box it was for, while a
   * change to the same box updates its panel in place.
   */
  const panel = () => {
    const box = chosen();
    return box === null ? [] : [box];
  };

  return (
    <>
      <Standing view={props.view} onOpenBilling={props.sources.onOpenBilling} />
      <section class="flex flex-col gap-[10px]">
        <h2 class="eyebrow px-[2px]">Boxes</h2>
        <Rack
          pools={props.view.pools.total}
          boxes={ordered()}
          chosenId={chosen()?.id ?? null}
          held={held()}
          stateOf={stateOf}
          onChoose={setChosenId}
          onCreate={props.sources.onCreateBox}
        />
        <For each={panel()} keyed={(box) => box.id}>
          {(box) => (
            <BoxPanel
              box={box()}
              state={stateOf(box())}
              held={held()}
              snapshots={snapshots}
              secrets={secrets}
              onConnect={() => props.sources.onConnect(box())}
              onStart={() => void start(box())}
              onRemove={() => void props.sources.onRemove(box())}
            />
          )}
        </For>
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
            <Pending>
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
            <SnapshotSettings snapshots={snapshots} />
          </Match>
        </Switch>
      </Sheet>
    </>
  );
};

/** What the plan's standing does to the boxes: held until a payment lands, or ending. */
const Standing: Component<{ readonly view: BillingResponse; onOpenBilling(): void }> = (props) => (
  <Switch>
    <Match when={props.view.status === 'past_due'}>
      <StandingNotice
        tone="warn"
        announce
        action={{ label: 'Open Billing', onPress: () => props.onOpenBilling() }}
      >
        <b class="font-medium text-warnink">Your boxes are stopped.</b> Paddle couldn't take the
        last payment; they start again once it does.
      </StandingNotice>
    </Match>
    <Match when={props.view.cancelAt}>
      {(ends) => (
        <StandingNotice tone="plain">
          <b class="font-medium text-ink">Ultra ends on {day(ends())}.</b> Your boxes and snapshots
          are deleted then and can't be brought back.
        </StandingNotice>
      )}
    </Match>
  </Switch>
);

/**
 * The pools as a titanium rack. Each box is a plate, chosen like a radio: the
 * arrows walk the plates and the panel under the rack follows the choice.
 */
const Rack: Component<{
  readonly pools: number | null;
  readonly boxes: readonly Box[];
  readonly chosenId: string | null;
  readonly held: boolean;
  stateOf(box: Box): BoxState;
  onChoose(boxId: string): void;
  onCreate(): void;
}> = (props) => {
  const steel = createSteel(() => ({ material: 'titanium', radius: 16 }));
  const layout = createMemo(() => rackLayout(props.pools, props.boxes));
  const running = () => props.boxes.filter((box) => box.status === 'online').length;
  return (
    <div ref={steel.host} class="steel steel-titanium rounded-[16px] px-[10px] pt-[9px] pb-[10px]">
      <canvas ref={steel.canvas} class="steel-canvas" />
      <div class="flex items-baseline justify-between px-[6px] pb-[8px] font-mono text-[11px] tabular-nums steel-meta">
        <span>
          {props.pools === null
            ? 'No pool limit'
            : `${props.pools} ${props.pools === 1 ? 'pool' : 'pools'}`}
        </span>
        <span>
          {props.boxes.length === 0
            ? 'No boxes yet'
            : `${running()} of ${props.boxes.length} running`}
        </span>
      </div>
      <div class="grid grid-cols-2 gap-x-[6px] gap-y-[8px] [grid-auto-rows:62px]">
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
        <For each={layout().plates} keyed={(plate) => plate.box.id}>
          {(plate) => (
            <Plate
              cell={plate()}
              box={plate().box}
              state={props.stateOf(plate().box)}
              chosen={props.chosenId === plate().box.id}
              onChoose={() => props.onChoose(plate().box.id)}
            />
          )}
        </For>
        <FreeSlot cell={layout().free} held={props.held} onCreate={props.onCreate} />
      </div>
    </div>
  );
};

const Plate: Component<{
  readonly cell: Cell;
  readonly box: Box;
  readonly state: BoxState;
  readonly chosen: boolean;
  onChoose(): void;
}> = (props) => {
  const caption = () => `${STATE_WORD[props.state]} · ${SIZE_LABEL[props.box.box]}`;
  return (
    <label
      data-sk="plate"
      data-on={props.chosen ? '' : undefined}
      class="m-[5px] flex min-w-0 cursor-pointer select-none flex-col justify-center gap-[3px] rounded-[9px] px-[11px] tap-transparent has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-color-ring"
      style={area(props.cell)}
    >
      <input
        type="radio"
        name="rack-box"
        class="sr-only"
        checked={props.chosen}
        aria-label={`${props.box.name}, ${STATE_WORD[props.state]}, ${SIZE_LABEL[props.box.box]}`}
        onChange={() => props.onChoose()}
      />
      <span class="flex min-w-0 items-center gap-[7px]">
        <Lamp state={props.state} />
        <span
          ref={truncatedTooltip(() => props.box.name)}
          class="truncate text-[13.5px] font-medium steel-ink"
        >
          {props.box.name}
        </span>
      </span>
      <span ref={truncatedTooltip(caption)} class="truncate pl-[14px] text-[11.5px] steel-meta">
        {caption()}
      </span>
    </label>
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
  onCreate(): void;
}> = (props) => {
  const caption = (): string => {
    if (props.held) return 'Once Paddle is paid';
    switch (props.cell.room) {
      case 'any':
        return 'Any size';
      case 'pool':
        return `Adds a pool · $${MONTHLY_USD.pool} a month`;
      case 'large':
        return 'Fits any size';
      case 'standard':
        return 'Fits a Standard or two Small';
      case 'small':
        return 'Fits a Small';
    }
  };
  return (
    <button
      type="button"
      class="m-[5px] flex min-w-0 items-center gap-[10px] rounded-[9px] border border-dashed border-[rgba(255,255,255,0.22)] bg-transparent px-[11px] text-left tap-transparent hover-gated:border-[rgba(255,255,255,0.4)] aria-disabled:opacity-60"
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
        <span class="text-[13.5px] font-medium steel-ink">New box</span>
        <span ref={truncatedTooltip(caption)} class="truncate text-[11.5px] steel-meta">
          {caption()}
        </span>
      </span>
    </button>
  );
};

/**
 * The chosen box: what it is and its one main action, then what it receives,
 * saving its disk, and deleting it.
 */
const BoxPanel: Component<{
  readonly box: Box;
  readonly state: BoxState;
  readonly held: boolean;
  readonly snapshots: BoxSnapshots;
  readonly secrets: SecretProfiles;
  onConnect(): void;
  onStart(): void;
  onRemove(): void;
}> = (props) => (
  <section class="pref-group" aria-label={props.box.name}>
    <BoxHead
      box={props.box}
      state={props.state}
      held={props.held}
      onConnect={props.onConnect}
      onStart={props.onStart}
    />
    <Errored fallback={<RowNote title="Secrets" note="Unavailable right now." />}>
      <Loading fallback={<RowNote title="Secrets" note="Checking…" />}>
        <BoxSecrets box={props.box} secrets={props.secrets} />
      </Loading>
    </Errored>
    <Errored fallback={<RowNote title="Snapshots" note="Unavailable right now." />}>
      <Loading fallback={<RowNote title="Snapshots" note="Checking…" />}>
        <BoxSnapshot box={props.box} snapshots={props.snapshots} />
      </Loading>
    </Errored>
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
  </section>
);

const BoxHead: Component<{
  readonly box: Box;
  readonly state: BoxState;
  readonly held: boolean;
  onConnect(): void;
  onStart(): void;
}> = (props) => {
  const reasonId = () => `box-start-${props.box.id}`;
  const stopped = () =>
    props.state === 'stopped' || props.state === 'starting' || props.state === 'failed';
  return (
    <div class="pref-row">
      <div class="min-w-0 flex-1">
        <p
          ref={truncatedTooltip(() => props.box.name)}
          class="truncate text-[16px] font-medium leading-[1.3] text-ink"
        >
          {props.box.name}
        </p>
        <p class="mt-[2px] flex flex-wrap items-baseline gap-x-[10px] gap-y-px text-[12.5px] text-meta frame:text-[13px]">
          {/* Read out as it changes: a start that lands, or one the server refused. */}
          <span class="text-body" aria-live="polite">
            {STATE_WORD[props.state]}
          </span>
          <span class="font-mono text-[11.5px] tabular-nums">
            {SIZE_LABEL[props.box.box]} · {specOf(props.box.box)}
          </span>
        </p>
        <Show when={props.held && stopped()}>
          <p id={reasonId()} class="pref-sub">
            Starts once Paddle takes the payment.
          </p>
        </Show>
      </div>
      <Show
        when={stopped()}
        fallback={
          <button
            type="button"
            class="btn-primary btn-sm shrink-0"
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
          class="btn-primary btn-sm shrink-0"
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
  );
};

/** A panel row whose facts are not here yet, or could not be read. */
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
    <div class="pref-row">
      <div class="min-w-0 flex-1">
        <label for={ids().select} class="pref-name">
          Secrets
        </label>
        <MessageSlot
          id={ids().description}
          errorId={ids().error}
          attempt={change.attempt()}
          error={change.failure() ?? ''}
          reserve={BOX_ERRORS}
          class="mt-px text-[12px] text-meta frame:text-[14px]"
        >
          <span aria-live="polite">{status()}</span>
        </MessageSlot>
      </div>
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
    <div class="pref-row">
      <div class="min-w-0 flex-1">
        <p class="pref-name">Snapshots</p>
        <MessageSlot
          id={ids().description}
          errorId={ids().error}
          attempt={save.attempt()}
          error={save.failure() ?? ''}
          reserve={SAVE_ERRORS}
          class="mt-px text-[12px] text-meta frame:text-[14px]"
        >
          <span aria-live="polite">{summary()}</span>
        </MessageSlot>
      </div>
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

/** A shared row's line while its read is on its way, or when it failed. */
const Pending: Component<{ readonly children: Element }> = (props) => (
  <Errored fallback={<span>Unavailable right now</span>}>
    <Loading fallback={<span>Checking…</span>}>{props.children}</Loading>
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
            Room for a Standard box or two Small ones
          </p>
        </div>
      </div>
      <div class="pref-group">
        <div class="pref-row">
          <div class="min-w-0 flex-1">
            <p class="pref-name">
              Boxes come with Ultra
              <span class="ml-[6px] font-mono text-[12px] font-normal tabular-nums text-meta">
                ${MONTHLY_USD.ultra} a month
              </span>
            </p>
            <p class="pref-sub">
              Sandboxes of ours that join your machines and run Claude Code and Codex on your own
              plans. Ultra also links {PLAN_MACHINES.ultra} machines.
            </p>
          </div>
          <button
            type="button"
            class="btn-secondary shrink-0"
            onClick={() => props.onOpenBilling()}
          >
            See Ultra
          </button>
        </div>
      </div>
    </section>
  );
};

export default BoxesSettings;
