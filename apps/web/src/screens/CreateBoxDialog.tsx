import {
  type BillingResponse,
  BOX_SIZE_ORDER,
  BOX_SIZE_QUARTER_POOLS,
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
  For,
  Loading,
  Match,
  onSettled,
  Show,
  Switch,
} from 'solid-js';

import { type Billing, type BillingSource, createBilling, poolsToAdd, price } from '../app/billing';
import { type BoxSnapshotsSource, createBoxSnapshots } from '../app/box-snapshots';
import {
  type ConnectionsSource,
  createConnectedProviders,
  PROVIDER_NAME,
} from '../app/connections';
import type { SnapshotStart } from '../app/navigation';
import { createSecretProfiles, type SecretProfilesSource } from '../app/secret-profiles';
import BusyLabel from '../components/BusyLabel';
import ChoiceTile from '../components/ChoiceTile';
import MessageSlot from '../components/MessageSlot';
import { OVERLAY_AUTOFOCUS_ATTRIBUTE, type OverlayControls } from '../components/overlay-controls';
import { createSteel } from '../components/steel';
import { tooltip } from '../components/tooltip';
import { truncatedTooltip } from '../components/truncated';
import { ariaBool } from '../lib/aria';
import { createSubmission, DONE, refused } from '../lib/submission';
import { area, type Box, inRackOrder, laidOut, narrowedToQuarters, POOL_COLUMNS } from './box-rack';

/**
 * Creates a box, which becomes its own machine in the device list.
 *
 * A box takes room in the account's pools: Pro holds one Mini box, Ultra's
 * pool more, and only Ultra buys pools beyond its own. On Free, or on a Pro
 * whose Mini box is made, the dialog says so and points at the
 * plans instead of the form; on Pro the sizes it has no room for say they
 * need Ultra. The
 * plan is null while its answer is on its way; the form is up from the first
 * frame, read-only and saying it is checking, rather than a smaller notice the
 * form then replaced at a different size. Under the sizes a small titanium rack
 * shows the account's boxes and where the new one goes; a box bigger than the
 * room left adds the pools it needs, ringed in the rack and priced on the
 * button that buys them.
 *
 * The password is required because a box runs its own Merkur daemon, and a
 * daemon can only be authorized by the user root key — which is derived from
 * the password and never cached. This is the same reason linking any machine
 * asks for it.
 */

interface Props {
  /** The snapshot chosen before the dialog opened, or null for the clean image. */
  readonly from: SnapshotStart | null;
  /** The account's boxes, which the rack lays out beside the new one. */
  readonly boxes: readonly Box[];
  billing: BillingSource;
  controls: OverlayControls;
  onCreate(
    boxId: string,
    size: BoxSize,
    snapshotId: string | null,
    secretProfileId: string | null,
    password: string,
  ): Promise<boolean>;
  /** Leaves the dialog for Settings → Billing. */
  onOpenBilling(): void;
  /** Leaves the dialog for Settings → Boxes, whose subscriptions lead it. */
  onOpenConnections(): void;
  snapshots: BoxSnapshotsSource;
  secrets: SecretProfilesSource;
  connections: ConnectionsSource;
}

const BOX_SIZE_LABEL: Readonly<Record<BoxSize, string>> = {
  mini: 'Mini',
  small: 'Small',
  standard: 'Standard',
  large: 'Large',
};

/** Matches the server route and Incus instance naming. */
const BOX_NAME_PATTERN = /^[a-z][a-z0-9-]{0,62}$/;

const DESCRIPTION_ID = 'create-box-description';
const NAME_ID = 'create-box-name';
const ERROR_ID = 'create-box-error';

const FORM_DESCRIPTION =
  'A sandbox that joins your machines. It runs its own Merkur, so linking it needs your password.';
const CHECKING_DESCRIPTION = 'Checking whether this account can create boxes…';
const BOX_NAME_ERROR = 'Use 1-63 characters of a-z, 0-9 or -, starting with a letter.';
const PASSWORD_REQUIRED_ERROR = 'Enter your Merkur password.';
const CREATE_FAILED_ERROR =
  'Could not create the box. The name may be taken, the host at capacity, or the password wrong.';
const POOLS_REFUSED_ERROR = 'The payment for the pools did not go through, so no box was made.';
const POOLS_FAILED_ERROR = 'Could not add the pools. Nothing was charged; try again.';
const NEEDS_ULTRA_ERROR = 'Pro holds one Mini box. This snapshot needs the room of Ultra.';

const FITS = 'Fits in the room your plan has.';
const NO_LIMIT = 'This account has no pool limit.';
const BILLED_NOW = 'a month incl. VAT, charged now for what is left of this billing period.';
/** The cost line's longest sentences, whose height it keeps whichever one it says. */
const COST_RESERVE = [
  ...[1, 2].map(
    (count) =>
      `Needs ${morePools(count)}: ${price(MONTHLY_PRICE.pool * count, null)} ${BILLED_NOW}`,
  ),
  NEEDS_ULTRA_ERROR,
];

function morePools(count: number): string {
  return count === 1 ? 'one more pool' : `${count} more pools`;
}

const rank = (size: BoxSize): number => BOX_SIZE_ORDER.indexOf(size);

/**
 * The size the dialog offers first: Standard, the size most boxes are, unless
 * the start needs a Large, or the room left holds a smaller size the start
 * fits and not a Standard (Pro's Mini). It never starts on a size that costs a
 * pool when one that does not is there to choose.
 */
function defaultSize(view: BillingResponse | null, smallest: BoxSize): BoxSize {
  if (rank(smallest) >= rank('standard')) return smallest;
  if (poolsToAdd(view, 'standard') === 0) return 'standard';
  const fitting = BOX_SIZE_ORDER.filter(
    (size) => rank(size) >= rank(smallest) && rank(size) < rank('standard'),
  ).findLast((size) => poolsToAdd(view, size) === 0);
  return fitting ?? 'standard';
}

const ADJECTIVES = [
  'amber',
  'brisk',
  'calm',
  'clever',
  'copper',
  'eager',
  'gentle',
  'hazel',
  'lucid',
  'mellow',
  'nimble',
  'olive',
  'quiet',
  'rapid',
  'silver',
  'vivid',
] as const;

const NOUNS = [
  'anchor',
  'beacon',
  'canyon',
  'delta',
  'ember',
  'harbor',
  'island',
  'kernel',
  'lagoon',
  'meadow',
  'orchard',
  'ridge',
  'summit',
  'thicket',
  'valley',
  'willow',
] as const;

/** Every pair is lowercase ASCII, so any suggestion is a valid box name. */
function suggestBoxName(): string {
  const pick = <T,>(items: readonly T[]): T =>
    items[Math.min(items.length - 1, Math.floor(Math.random() * items.length))] as T;
  return `${pick(ADJECTIVES)}-${pick(NOUNS)}`;
}

/**
 * Focuses a branch's own control when it replaces the branch that held focus.
 *
 * The overlay host focuses the nominated control once, when the dialog opens.
 * The plan's answer arriving (an account without pools) swaps the content
 * later and unmounts the control focus was on, which leaves focus on the page
 * behind a modal. At open, focus is still on whatever opened the dialog, and
 * the host's own autofocus follows, so this leaves it alone.
 */
function claimFocus(target: HTMLElement): void {
  const active = document.activeElement;
  const dialog = target.closest('[aria-modal="true"]');
  if (active === null || active === document.body || active === dialog) target.focus();
}

/** Whether the account may buy the pools a box needs: Ultra, an operator, or not known yet. */
function buysPools(view: BillingResponse | null): boolean {
  return view === null || view.unlimited || view.plan === 'ultra';
}

/** Whether the form opens: the plan buys pools, or Pro still has room for its Mini box. */
function opensForm(view: BillingResponse | null): boolean {
  return buysPools(view) || (view?.plan === 'pro' && poolsToAdd(view, 'mini') === 0);
}

const CreateBoxDialog: Component<Props> = (props) => {
  const billing = createBilling(() => props.billing);
  return (
    <Switch>
      {/* One branch for checking and a plan with room, so the answer arriving
          keeps the form, its fields and its focus exactly where they are. */}
      <Match when={opensForm(billing.view())}>
        <CreateBoxForm
          checking={billing.view() === null}
          from={props.from}
          boxes={props.boxes}
          billing={billing}
          controls={props.controls}
          onCreate={props.onCreate}
          snapshots={props.snapshots}
          secrets={props.secrets}
          connections={props.connections}
          onOpenConnections={props.onOpenConnections}
        />
      </Match>
      <Match when={billing.view()}>
        {(view) => (
          <PlansNotice
            available={view().available}
            full={view().plan === 'pro'}
            currency={view().currency}
            controls={props.controls}
            onOpenBilling={props.onOpenBilling}
          />
        )}
      </Match>
    </Switch>
  );
};

/**
 * What an account without room sees: on Free, what the plans hold; on Pro,
 * whose Mini box is made, what Ultra adds; and the way to them.
 */
const PlansNotice: Component<{
  readonly available: boolean;
  /** Pro, with its Mini box made. */
  readonly full: boolean;
  /** The subscription's currency; `null` without one shows dollars. */
  readonly currency: string | null;
  readonly controls: OverlayControls;
  onOpenBilling(): void;
}> = (props) => {
  let actionEl!: HTMLButtonElement;
  onSettled(() => claimFocus(actionEl));

  return (
    <div class="dialog">
      <div class="flex flex-col gap-[5px]">
        <h2
          id="create-box-title"
          class="text-[16px] font-semibold leading-[1.35] tracking-[-0.018em] text-ink"
        >
          {props.full ? 'Your box fills Pro' : 'Boxes come with Pro and Ultra'}
        </h2>
        <p id={DESCRIPTION_ID} class="text-[12.5px] leading-[1.55] text-meta">
          {props.full
            ? 'Pro holds one Mini box, which runs an agent. '
            : `Pro is ${price(MONTHLY_PRICE.pro, props.currency)} a month incl. VAT: ${PLAN_MACHINES.pro} of your own machines and one Mini box, which runs an agent. `}
          Ultra is {price(MONTHLY_PRICE.ultra, props.currency)} a month incl. VAT:{' '}
          {PLAN_MACHINES.ultra} of your own machines and a whole pool, room to build in a Standard
          box or two Small ones. More pools are {price(MONTHLY_PRICE.pool, props.currency)} a month
          each.
          {props.available ? '' : ' Plans are not on sale on this server.'}
        </p>
      </div>
      <div class="flex justify-end gap-2">
        <Show
          when={props.available}
          fallback={
            <button
              ref={actionEl}
              type="button"
              onClick={() => props.controls.dismiss()}
              class="btn-quiet"
              {...{ [OVERLAY_AUTOFOCUS_ATTRIBUTE]: '' }}
            >
              Close
            </button>
          }
        >
          <button type="button" onClick={() => props.controls.dismiss()} class="btn-quiet">
            Cancel
          </button>
          <button
            ref={actionEl}
            type="button"
            onClick={() => props.onOpenBilling()}
            class="btn-primary"
            {...{ [OVERLAY_AUTOFOCUS_ATTRIBUTE]: '' }}
          >
            See plans
          </button>
        </Show>
      </div>
    </div>
  );
};

const CreateBoxForm: Component<{
  /** The plan's answer is still on its way: read-only, and the description says so. */
  readonly checking: boolean;
  readonly from: SnapshotStart | null;
  readonly boxes: readonly Box[];
  readonly billing: Billing;
  readonly controls: OverlayControls;
  onCreate(
    boxId: string,
    size: BoxSize,
    snapshotId: string | null,
    secretProfileId: string | null,
    password: string,
  ): Promise<boolean>;
  readonly snapshots: BoxSnapshotsSource;
  readonly secrets: SecretProfilesSource;
  readonly connections: ConnectionsSource;
  onOpenConnections(): void;
}> = (props) => {
  let nameInputEl!: HTMLInputElement;
  let passwordInputEl!: HTMLInputElement;
  /** Prefilled so creating a box is one field plus the password. */
  const [name, setName] = createSignal(suggestBoxName());
  const snapshots = createBoxSnapshots(() => props.snapshots);
  /** Only a snapshot copied off its host can start a box. */
  const stored = () => snapshots.list().snapshots.filter((snapshot) => snapshot.stored);
  /** The snapshot to start from, or null for the clean image. */
  const [startFrom, setStartFrom] = createSignal<SnapshotStart | null>(() => props.from);
  const secrets = createSecretProfiles(() => props.secrets);
  /** The secret profile the box receives once it links, or null for none. */
  const [secretProfile, setSecretProfile] = createSignal<string | null>(null);
  /** The size picked, or null until one is: the offered size follows the room until then. */
  const [picked, setPicked] = createSignal<BoxSize | null>(null);
  /** A snapshot restores only into its own size or a larger one. */
  const smallest = (): BoxSize => startFrom()?.size ?? 'mini';
  const tooSmall = (choice: BoxSize): boolean => rank(choice) < rank(smallest());
  const size = (): BoxSize => {
    const choice = picked();
    return choice !== null && !tooSmall(choice)
      ? choice
      : defaultSize(props.billing.view(), smallest());
  };
  /** A size the plan has no room for and cannot buy room for: Pro's, past its Mini. */
  const beyondPlan = (choice: BoxSize): boolean =>
    !buysPools(props.billing.view()) && poolsToAdd(props.billing.view(), choice) > 0;
  /** The pools the create buys first; a plan that buys none (Pro) adds none. */
  const poolsNeeded = (): number =>
    buysPools(props.billing.view()) ? poolsToAdd(props.billing.view(), size()) : 0;
  const unavailable = (choice: BoxSize): boolean => tooSmall(choice) || beyondPlan(choice);
  const create = createSubmission(
    async (
      boxId: string,
      chosen: BoxSize,
      snapshotId: string | null,
      secretProfileId: string | null,
      password: string,
      addPools: number,
    ) => {
      // The pools are bought first: the server places the box only where the
      // account's pools have room for it.
      const view = props.billing.view();
      if (addPools > 0 && view !== null) {
        const added = await props.billing.setExtraPools(view.extraPools + addPools);
        if (added.kind === 'refused') return refused(POOLS_REFUSED_ERROR);
        if (added.kind === 'failed') return refused(POOLS_FAILED_ERROR);
      }
      return (await props.onCreate(boxId, chosen, snapshotId, secretProfileId, password))
        ? DONE
        : refused(CREATE_FAILED_ERROR);
    },
  );
  const pending = create.pending;
  const error = (): string => create.failure() ?? '';
  const locked = (): boolean => pending() || props.checking;
  const nameInvalid = (): boolean => error() === BOX_NAME_ERROR;
  const passwordInvalid = (): boolean => error() === PASSWORD_REQUIRED_ERROR;

  onSettled(() => claimFocus(passwordInputEl));

  // A dialog busy with its request holds off being dismissed.
  createEffect(pending, (busy) => {
    props.controls.setBusy(busy);
  });

  function refuse(message: string, field: HTMLInputElement): void {
    create.refuse(message);
    field.focus();
  }

  function submit(event: SubmitEvent): void {
    event.preventDefault();
    if (locked()) return;
    const boxId = name().trim();
    const password = passwordInputEl.value;
    if (!BOX_NAME_PATTERN.test(boxId)) {
      refuse(BOX_NAME_ERROR, nameInputEl);
      return;
    }
    if (password.length === 0) {
      refuse(PASSWORD_REQUIRED_ERROR, passwordInputEl);
      return;
    }
    if (beyondPlan(size())) {
      refuse(NEEDS_ULTRA_ERROR, passwordInputEl);
      return;
    }
    // Clear the password from the DOM before the request; the approval workflow
    // wipes the derived root bytes on every exit.
    passwordInputEl.value = '';
    void create
      .submit(boxId, size(), startFrom()?.id ?? null, secretProfile(), password, poolsNeeded())
      .then((answer) => {
        if (answer.kind === 'done') props.controls.dismiss();
        else passwordInputEl.focus();
      });
  }

  return (
    <form class="dialog gap-4" aria-busy={ariaBool(props.checking)} onSubmit={submit}>
      <div class="flex flex-col gap-[5px]">
        <h2
          id="create-box-title"
          class="text-[16px] font-semibold leading-[1.35] tracking-[-0.018em] text-ink"
        >
          New box
        </h2>
        <MessageSlot
          id={DESCRIPTION_ID}
          errorId={ERROR_ID}
          attempt={create.attempt()}
          error={error()}
          reserve={[
            FORM_DESCRIPTION,
            CHECKING_DESCRIPTION,
            BOX_NAME_ERROR,
            PASSWORD_REQUIRED_ERROR,
            CREATE_FAILED_ERROR,
            POOLS_REFUSED_ERROR,
            POOLS_FAILED_ERROR,
            NEEDS_ULTRA_ERROR,
          ]}
          class="text-[12.5px] leading-[1.55] text-meta"
        >
          {props.checking ? CHECKING_DESCRIPTION : FORM_DESCRIPTION}
        </MessageSlot>
      </div>

      <div class="field-label">
        <label for={NAME_ID} class="field-cap">
          Name
        </label>
        <span class="relative block">
          <input
            ref={nameInputEl}
            id={NAME_ID}
            value={name()}
            onInput={(event) => setName(event.currentTarget.value)}
            readonly={locked()}
            aria-disabled={ariaBool(pending())}
            aria-invalid={nameInvalid() ? 'true' : undefined}
            aria-describedby={nameInvalid() ? ERROR_ID : undefined}
            autocomplete="off"
            autocapitalize="off"
            spellcheck={false}
            maxlength={63}
            class="field pr-10 font-mono"
          />
          <span class="absolute inset-y-0 right-0 grid w-9 place-items-center">
            <button
              ref={tooltip(() => 'Suggest another name')}
              type="button"
              class="btn-icon h-7 w-7 border-transparent"
              aria-label="Suggest another name"
              aria-disabled={ariaBool(locked())}
              onClick={() => {
                if (!locked()) setName(suggestBoxName());
              }}
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 16 16"
                class="h-[15px] w-[15px]"
                fill="none"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path d="M13 8a5 5 0 1 1-1.5-3.6M13 2.5v3h-3" />
              </svg>
            </button>
          </span>
        </span>
      </div>

      <Loading fallback={null}>
        <Show when={stored().length > 0}>
          <fieldset class="m-0 flex min-w-0 flex-col gap-[6px] border-0 p-0">
            <legend id="create-box-from" class="field-cap p-0 pb-[6px]">
              Start from
            </legend>
            {/* ui-allow composite: native radios sharing a name rove by themselves. */}
            <div
              role="radiogroup"
              aria-labelledby="create-box-from"
              class="flex flex-wrap gap-x-[6px] gap-y-2"
            >
              <ChoiceTile
                name="create-box-from"
                layout="chip"
                selected={startFrom() === null}
                onSelect={() => {
                  if (!locked()) setStartFrom(null);
                }}
              >
                <span class={startFrom() === null ? 'text-ink' : 'text-body'}>Clean image</span>
              </ChoiceTile>
              <For each={stored()}>
                {(snapshot) => (
                  <ChoiceTile
                    name="create-box-from"
                    layout="chip"
                    selected={startFrom()?.id === snapshot.id}
                    onSelect={() => {
                      if (!locked()) setStartFrom({ id: snapshot.id, size: snapshot.size });
                    }}
                  >
                    <span
                      ref={truncatedTooltip(() => snapshot.name)}
                      class={[
                        'max-w-[168px] truncate',
                        startFrom()?.id === snapshot.id ? 'text-ink' : 'text-body',
                      ]}
                    >
                      {snapshot.name}
                    </span>
                    <span class="font-mono text-[11px] text-meta">
                      {BOX_SIZE_LABEL[snapshot.size]}
                    </span>
                  </ChoiceTile>
                )}
              </For>
            </div>
          </fieldset>
        </Show>
      </Loading>

      <fieldset class="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
        <legend id="create-box-size" class="field-cap p-0 pb-[6px]">
          Size
        </legend>
        {/* ui-allow composite: native radios sharing a name rove by themselves. */}
        <div role="radiogroup" aria-labelledby="create-box-size" class="grid grid-cols-2 gap-2">
          <For each={BOX_SIZE_ORDER}>
            {(choice) => (
              <ChoiceTile
                name="create-box-size"
                layout="padded"
                selected={size() === choice}
                unavailable={unavailable(choice)}
                describedBy={unavailable(choice) ? `create-box-size-${choice}-reason` : undefined}
                onSelect={() => {
                  if (!locked() && !unavailable(choice)) setPicked(choice);
                }}
              >
                <Footprint quarters={BOX_SIZE_QUARTER_POOLS[choice]} lit={size() === choice} />
                <span
                  class={[
                    'block pt-[9px] text-[13px] font-medium leading-5',
                    { 'text-ink': size() === choice, 'text-meta': size() !== choice },
                  ]}
                >
                  {BOX_SIZE_LABEL[choice]}
                </span>
                {/* A size too small for the snapshot, or past Pro's room, says so where its spec was. */}
                <span class="swap pt-[2px] text-[11px] leading-[1.45] text-meta">
                  <span data-on={!unavailable(choice)} class="font-mono tabular-nums">
                    {BOX_SIZE_SPECS[choice].vcpus} vCPU
                    <br />
                    {BOX_SIZE_SPECS[choice].memoryGiB} GB
                  </span>
                  <span id={`create-box-size-${choice}-reason`} data-on={unavailable(choice)}>
                    {tooSmall(choice) ? 'Too small for' : 'Needs the room'}
                    <br />
                    {tooSmall(choice) ? 'the snapshot' : 'of Ultra'}
                  </span>
                </span>
              </ChoiceTile>
            )}
          </For>
        </div>
        <RoomPreview
          pools={props.billing.view()?.pools.total ?? null}
          adding={poolsNeeded()}
          boxes={props.boxes}
          size={size()}
          name={name().trim()}
        />
        <CostLine
          view={props.billing.view()}
          needed={poolsNeeded()}
          beyondPlan={beyondPlan(size())}
        />
      </fieldset>

      <Loading fallback={null}>
        <Show when={secrets.view().profiles.length > 0}>
          <OptionalChoice
            label="Secrets"
            none="None"
            busy={pending()}
            options={secrets.view().profiles.map((profile) => ({
              value: profile.id,
              label: profile.name,
            }))}
            onChoose={(value) => {
              if (!locked()) setSecretProfile(value);
            }}
          />
        </Show>
      </Loading>
      <Loading fallback={null}>
        <ConnectedLine
          source={props.connections}
          busy={pending()}
          onManage={() => {
            if (!pending()) props.onOpenConnections();
          }}
        />
      </Loading>

      <label class="field-label">
        <span class="field-cap">Merkur password</span>
        <input
          ref={passwordInputEl}
          type="password"
          readonly={locked()}
          aria-disabled={ariaBool(pending())}
          aria-invalid={passwordInvalid() ? 'true' : undefined}
          aria-describedby={passwordInvalid() ? ERROR_ID : undefined}
          autocomplete="current-password"
          class="field"
          {...{ [OVERLAY_AUTOFOCUS_ATTRIBUTE]: '' }}
        />
      </label>

      <div class="flex justify-end gap-2">
        <button
          type="button"
          // Refused while the box is being made (`dismiss` holds off a busy
          // dialog); unavailable rather than disabled.
          aria-disabled={ariaBool(pending())}
          onClick={() => props.controls.dismiss()}
          class="btn-quiet"
        >
          Cancel
        </button>
        {/* Until the access answer lands it is unavailable, and says why: the
            description is the checking sentence. */}
        <button
          type="submit"
          aria-busy={ariaBool(pending())}
          aria-disabled={ariaBool(locked())}
          aria-describedby={props.checking ? DESCRIPTION_ID : undefined}
          class="btn-primary"
        >
          <BusyLabel
            busy={pending()}
            idle={createLabel(poolsNeeded())}
            pending="Creating…"
            spinnerClass="h-3 w-3"
            onFill
          />
        </button>
      </div>
    </form>
  );
};

export default CreateBoxDialog;

function createLabel(poolsNeeded: number): string {
  if (poolsNeeded === 0) return 'Create box';
  return poolsNeeded === 1 ? 'Add a pool and create' : `Add ${poolsNeeded} pools and create`;
}

/** A size's footprint: one pip per quarter pool it takes, lit in the accent when chosen. */
const Footprint: Component<{ readonly quarters: number; readonly lit: boolean }> = (props) => (
  <span aria-hidden="true" class="flex gap-[2px]">
    <For each={Array.from({ length: props.quarters }, (_, index) => index)}>
      {() => (
        <i
          class={[
            'block h-[6px] w-[5px] rounded-[1.5px] transition-[background-color] duration-tint motion-reduce:transition-none',
            props.lit ? 'bg-ringaccent' : 'bg-line3',
          ]}
        />
      )}
    </For>
  </span>
);

/** The id the new box carries in the rack, which no box has. */
const NEW_BOX_ID = '';

/**
 * The rack once the new box is in it: the account's boxes dimmed where
 * Settings → Boxes lays them, the new one a ghost after them wearing the
 * typed name, in the room left or the pool it adds. An added pool is ringed
 * in the accent: the whole recess of a Large box that reaches into one,
 * since a seam through the box would read as two. An operator account's rack
 * is as long as its boxes.
 */
function roomLayout(pools: number | null, adding: number, boxes: readonly Box[], size: BoxSize) {
  const newBox = { id: NEW_BOX_ID, name: '', box: size };
  const quarters = pools === null ? null : Math.round(POOL_COLUMNS * pools);
  const owned = quarters === null ? 0 : Math.ceil(quarters / POOL_COLUMNS);
  const { plates, trays } = laidOut([...inRackOrder(boxes), newBox], (filled) =>
    Math.max(quarters === null ? 0 : owned + adding, Math.ceil(filled / POOL_COLUMNS)),
  );
  return {
    plates,
    trays: narrowedToQuarters(trays, adding === 0 ? quarters : null).map((tray) => ({
      ...tray,
      added: quarters !== null && tray.row + tray.rows > owned,
    })),
  };
}

/** Where the new box goes: decoration beside the cost line, which says the same in words. */
const RoomPreview: Component<{
  readonly pools: number | null;
  readonly adding: number;
  readonly boxes: readonly Box[];
  readonly size: BoxSize;
  readonly name: string;
}> = (props) => {
  const steel = createSteel(() => ({ material: 'titanium', radius: 12 }));
  const layout = createMemo(() => roomLayout(props.pools, props.adding, props.boxes, props.size));
  return (
    <div
      ref={steel.host}
      aria-hidden="true"
      class="steel steel-titanium mt-1 rounded-[12px] px-[10px] py-[10px]"
    >
      <canvas ref={steel.canvas} class="steel-canvas" />
      <div class="grid grid-cols-4 gap-[5px] [grid-auto-rows:34px]">
        <For each={layout().trays} keyed={false}>
          {(tray) => (
            <i
              data-sk="well"
              data-c={tray().added ? 'acc' : undefined}
              class="block rounded-[7px]"
              style={area(tray())}
            />
          )}
        </For>
        <For each={layout().plates} keyed={(plate) => plate.item.id}>
          {(plate) => {
            const isNew = () => plate().item.id === NEW_BOX_ID;
            const label = () => (isNew() ? props.name || 'new box' : plate().item.name);
            return (
              <span
                data-sk={isNew() ? 'ghost' : 'plate'}
                data-dim={isNew() ? undefined : ''}
                class="m-[3px] flex min-w-0 items-center rounded-[5px] px-2"
                style={area(plate())}
              >
                <span
                  ref={truncatedTooltip(label)}
                  class={[
                    'truncate font-mono text-[11px]',
                    isNew() ? 'text-accentink' : 'steel-meta',
                  ]}
                >
                  {label()}
                </span>
              </span>
            );
          }}
        </For>
      </div>
    </div>
  );
};

/**
 * What the chosen size costs: nothing when it fits the room the pools have,
 * the pools it adds and what they are billed, or on Pro, which buys none, that
 * it needs Ultra. It keeps the height of its longest sentence, so the fields
 * under it never move.
 */
const CostLine: Component<{
  readonly view: BillingResponse | null;
  readonly needed: number;
  readonly beyondPlan: boolean;
}> = (props) => {
  const text = () => {
    if (props.view === null) return '';
    if (props.view.pools.total === null) return NO_LIMIT;
    if (props.beyondPlan) return NEEDS_ULTRA_ERROR;
    return props.needed === 0 ? FITS : null;
  };
  return (
    <div class="swap text-[12px] leading-[1.5] text-meta">
      <p data-on aria-live="polite">
        <Show when={text() === null} fallback={text()}>
          Needs <b class="font-medium text-accentink">{morePools(props.needed)}</b>:{' '}
          {price(MONTHLY_PRICE.pool * props.needed, props.view?.currency ?? null)} {BILLED_NOW}
        </Show>
      </p>
      <For each={COST_RESERVE}>{(sentence) => <p aria-hidden="true">{sentence}</p>}</For>
    </div>
  );
};

/**
 * The AI subscriptions the new box runs on, once it links: one quiet line
 * naming the connected ones, or nothing.
 */
const ConnectedLine: Component<{
  readonly source: ConnectionsSource;
  readonly busy: boolean;
  onManage(): void;
}> = (props) => {
  const providers = createConnectedProviders(() => props.source);
  return (
    <Show when={providers().length > 0}>
      <div class="flex items-center justify-between gap-2">
        <p class="min-w-0 text-[11.5px] leading-[1.5] text-meta">
          {providers()
            .map((provider) => PROVIDER_NAME[provider])
            .join(' and ')}{' '}
          connected
        </p>
        <button
          type="button"
          class="btn-quiet btn-sm shrink-0"
          aria-disabled={ariaBool(props.busy)}
          aria-label="Manage connections"
          onClick={() => props.onManage()}
        >
          Manage
        </button>
      </div>
    </Show>
  );
};

/** A labelled select whose first option is no choice at all. */
const OptionalChoice: Component<{
  readonly label: string;
  /** The first option, which chooses nothing. */
  readonly none: string;
  readonly busy: boolean;
  readonly options: readonly { readonly value: string; readonly label: string }[];
  onChoose(value: string | null): void;
}> = (props) => (
  <label class="field-label">
    <span class="field-cap">{props.label}</span>
    <select
      class="field"
      aria-disabled={ariaBool(props.busy)}
      onChange={(event) => {
        const value = event.currentTarget.value;
        props.onChoose(value === '' ? null : value);
      }}
    >
      <option value="">{props.none}</option>
      <For each={props.options}>
        {(option) => <option value={option.value}>{option.label}</option>}
      </For>
    </select>
  </label>
);
