import {
  type BillingResponse,
  BOX_SIZE_ORDER,
  BOX_SIZE_QUARTER_POOLS,
  BOX_SIZE_SPECS,
  type BoxSize,
  MONTHLY_PRICE,
} from '@merkur/shared/api-schema';
import {
  type Component,
  createEffect,
  createMemo,
  createSignal,
  type Element,
  Errored,
  For,
  Match,
  onSettled,
  Reveal,
  Show,
  Switch,
} from 'solid-js';

import type { BoxCreateOutcome } from '../api';
import {
  type Billing,
  type BillingSource,
  boxSoldOut,
  buysExtras,
  createBilling,
  defaultBoxSize,
  MINI_BOX,
  price,
  quartersText,
  quartersToAdd,
  SOLD_OUT,
  soldOutText,
} from '../app/billing';
import { type BoxSnapshotsSource, createBoxSnapshots } from '../app/box-snapshots';
import {
  type ConnectionsSource,
  createConnectedProviders,
  PROVIDER_NAME,
} from '../app/connections';
import type { SnapshotStart } from '../app/navigation';
import { createSecretProfiles, type SecretProfilesSource } from '../app/secret-profiles';
import { SkeletonLoading } from '../components/Arrival';
import BusyLabel from '../components/BusyLabel';
import ChoiceTile from '../components/ChoiceTile';
import MessageSlot from '../components/MessageSlot';
import { OVERLAY_AUTOFOCUS_ATTRIBUTE, type OverlayControls } from '../components/overlay-controls';
import { createSteel } from '../components/steel';
import { tooltip } from '../components/tooltip';
import { truncatedTooltip } from '../components/truncated';
import WaitlistButton from '../components/WaitlistButton';
import { ariaBool } from '../lib/aria';
import { createSubmission, DONE, refused } from '../lib/submission';
import { area, type Box, inRackOrder, laidOut, narrowedToQuarters, POOL_COLUMNS } from './box-rack';

/**
 * Creates a box, which becomes its own machine in the device list.
 *
 * A box takes room in the account's pools, which Pro and Ultra buy a quarter
 * pool at a time (Ultra comes with one pool). In the trial or without a plan
 * the dialog says so and points at the plans instead of the form. The plan is
 * null while its answer is on its way; the form is up from the first frame,
 * read-only and saying it is checking, rather than a smaller notice the form
 * then replaced at a different size. Under the sizes a small titanium rack
 * shows the account's boxes and where the new one goes; a box bigger than the
 * room left adds the quarter pools it needs, ringed in the rack and priced on
 * the button that buys them. A size the hosts have no room for cannot be
 * chosen, and while they have none for even a Mini box the dialog says that,
 * and offers the waitlist, in place of the form.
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
  ): Promise<BoxCreateOutcome>;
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
const NAME_ERROR_ID = 'create-box-name-error';
const ERROR_ID = 'create-box-error';
const COST_ID = 'create-box-cost';

const FORM_DESCRIPTION = 'A sandbox that joins your machines.';
const CHECKING_DESCRIPTION = 'Checking your plan…';
// Each is one line on a phone: the slot is as tall as its longest.
const BOX_NAME_ERROR = 'Up to 63 of a-z, 0-9 and -, starting with a letter.';
const PASSWORD_REQUIRED_ERROR = 'Enter your Merkur password.';
const CREATE_FAILED_ERROR = 'Not created. Check the name and password, or try later.';
const POOLS_REFUSED_ERROR = 'The payment did not go through, so no box was made.';
const POOLS_FAILED_ERROR = 'Room not added, nothing charged. Try again.';
const POOLS_SOLD_OUT_ERROR = 'That room just sold out, so nothing was charged.';
const NO_ROOM_ERROR = 'The box hosts are full, so no box was made.';
const HOSTS_FULL = 'The box hosts are full for now.';
const WAITLIST_ERROR = 'That did not go through. Try again.';

const FITS = 'Fits your plan.';
const NO_LIMIT = 'No pool limit.';
const BILLED_NOW = 'a month, tax included, charged now for the rest of this period.';
/** The cost line's longest sentences, whose height it keeps whichever one it says. */
const COST_RESERVE = [
  ...[3, 8].map(
    (count) =>
      `Needs ${moreRoom(count)}: ${price(MONTHLY_PRICE.quarter * count, null)} ${BILLED_NOW}`,
  ),
];

function moreRoom(quarters: number): string {
  return `${quartersText(quarters)} more`;
}

const rank = (size: BoxSize): number => BOX_SIZE_ORDER.indexOf(size);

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

/** Whether the account may buy the room a box needs: Pro, Ultra, an operator, or not known yet. */
function buysPools(view: BillingResponse | null): boolean {
  return view === null || view.unlimited || buysExtras(view);
}

const CreateBoxDialog: Component<Props> = (props) => {
  const billing = createBilling(() => props.billing);
  /**
   * Once the form is up for a plan with room it stays: the box being made takes
   * the last of the room itself, which must not take the form from under it.
   */
  const stage = createMemo<'checking' | 'form' | 'sold-out' | 'plans'>((previous) => {
    const view = billing.view();
    if (view === null) return 'checking';
    if (!buysPools(view)) return 'plans';
    return previous !== 'form' && boxSoldOut(view, 'mini') ? 'sold-out' : 'form';
  });
  return (
    <Switch>
      {/* One branch for checking and a plan with room, so the answer arriving
          keeps the form, its fields and its focus exactly where they are. */}
      <Match when={stage() === 'checking' || stage() === 'form'}>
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
      <Match when={stage() === 'sold-out' && billing.view()}>
        {(view) => <SoldOutNotice view={view()} billing={billing} controls={props.controls} />}
      </Match>
      <Match when={billing.view()}>
        {(view) => (
          <PlansNotice
            available={view().available}
            soldOut={boxSoldOut(view(), 'mini')}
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
 * What an account that may place boxes sees while the hosts have no room for
 * one: that, and the waitlist for a Mini box. An operator account buys no room
 * for the waitlist to hold, so it is only told.
 */
const SoldOutNotice: Component<{
  readonly view: BillingResponse;
  readonly billing: Billing;
  readonly controls: OverlayControls;
}> = (props) => {
  let closeEl!: HTMLButtonElement;
  onSettled(() => claimFocus(closeEl));
  const waitlist = createSubmission(async (join: boolean) => {
    const result = await (join
      ? props.billing.joinWaitlist(MINI_BOX)
      : props.billing.leaveWaitlist());
    return result.kind === 'done' ? DONE : refused(WAITLIST_ERROR);
  });
  const offered = () => !props.view.unlimited && props.view.waitlist !== null;
  const reason = () => (offered() ? soldOutText(props.view, MINI_BOX) : HOSTS_FULL);

  return (
    <div class="dialog">
      <div class="flex flex-col gap-[5px]">
        <h2
          id="create-box-title"
          class="text-[16px] font-semibold leading-[1.35] tracking-[-0.018em] text-ink"
        >
          No room for a new box
        </h2>
        <MessageSlot
          id={DESCRIPTION_ID}
          errorId={ERROR_ID}
          attempt={waitlist.attempt()}
          error={waitlist.failure() ?? ''}
          reserve={
            offered()
              ? [
                  soldOutText({ ...props.view, waitlist: 0 }, MINI_BOX),
                  soldOutText({ ...props.view, waitlist: MINI_BOX }, MINI_BOX),
                  WAITLIST_ERROR,
                ]
              : []
          }
          class="text-[12.5px] leading-[1.55] text-meta"
        >
          {reason()}
        </MessageSlot>
      </div>
      <div class="flex justify-end gap-2">
        <button
          ref={closeEl}
          type="button"
          onClick={() => props.controls.dismiss()}
          class="btn-quiet"
          {...{ [OVERLAY_AUTOFOCUS_ATTRIBUTE]: '' }}
        >
          Close
        </button>
        <Show when={offered()}>
          <WaitlistButton
            view={props.view}
            quarters={MINI_BOX}
            controls={{
              busy: waitlist.pending(),
              joinWaitlist: () => void waitlist.submit(true),
              leaveWaitlist: () => void waitlist.submit(false),
            }}
            describedBy={DESCRIPTION_ID}
            class={props.view.waitlist === MINI_BOX ? 'btn-secondary' : 'btn-primary'}
            onFill={props.view.waitlist !== MINI_BOX}
          />
        </Show>
      </div>
    </div>
  );
};

/** What an account without a paid plan sees: what boxes cost on Pro and Ultra, and the way to them. */
const PlansNotice: Component<{
  readonly available: boolean;
  /** The hosts have no room for a box now, whichever plan is bought. */
  readonly soldOut: boolean;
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
          Boxes come with Pro and Ultra
        </h2>
        <p id={DESCRIPTION_ID} class="text-[12.5px] leading-[1.55] text-meta">
          A Mini box is {price(MONTHLY_PRICE.quarter, props.currency)} a month on either. Ultra,{' '}
          {price(MONTHLY_PRICE.ultra, props.currency)} a month, has room for a Standard box, two
          Small or four Mini. Tax included.
          {props.available
            ? props.soldOut
              ? ' Boxes are sold out for now.'
              : ''
            : ' Plans are not on sale on this server.'}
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
  ): Promise<BoxCreateOutcome>;
  readonly snapshots: BoxSnapshotsSource;
  readonly secrets: SecretProfilesSource;
  readonly connections: ConnectionsSource;
  onOpenConnections(): void;
}> = (props) => {
  let headerEl!: HTMLDivElement;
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
  /**
   * The plan the size, the room and the price are drawn from: until this
   * dialog's own answer lands, the last one known, so the size offered and the
   * rack under it stand still when it does. The form is read-only until then.
   */
  const plan = (): BillingResponse | null => props.billing.view() ?? props.billing.lastKnown;
  /** Once the create is on its way its own box takes the room, so nothing is judged then. */
  const soldOut = (choice: BoxSize): boolean => !create.pending() && boxSoldOut(plan(), choice);
  const size = (): BoxSize => {
    const choice = picked();
    return choice !== null && !tooSmall(choice) ? choice : defaultBoxSize(plan(), smallest());
  };
  /** The quarter pools the create buys first; none for a size that cannot be bought. */
  const poolsNeeded = (): number => (soldOut(size()) ? 0 : quartersToAdd(plan(), size()));
  const create = createSubmission(
    async (
      boxId: string,
      chosen: BoxSize,
      snapshotId: string | null,
      secretProfileId: string | null,
      password: string,
      addPools: number,
    ) => {
      // The room is bought first: the server places the box only where the
      // account's pools have room for it.
      const view = props.billing.view();
      if (addPools > 0 && view !== null) {
        const added = await props.billing.setExtraQuarters(view.extraQuarters + addPools);
        if (added.kind === 'refused') {
          if (added.code !== 'room_sold_out') return refused(POOLS_REFUSED_ERROR);
          // Sold since the plan was read: the sizes are judged by what is left.
          props.billing.refresh();
          return refused(POOLS_SOLD_OUT_ERROR);
        }
        if (added.kind === 'failed') return refused(POOLS_FAILED_ERROR);
      }
      switch (await props.onCreate(boxId, chosen, snapshotId, secretProfileId, password)) {
        case 'created':
          return DONE;
        case 'no_room':
          props.billing.refresh();
          return refused(NO_ROOM_ERROR);
        case 'failed':
          return refused(CREATE_FAILED_ERROR);
      }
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

  function submit(event: SubmitEvent): void {
    event.preventDefault();
    if (locked() || soldOut(size())) return;
    const boxId = name().trim();
    const password = passwordInputEl.value;
    if (!BOX_NAME_PATTERN.test(boxId)) {
      create.refuse(BOX_NAME_ERROR);
      nameInputEl.focus();
      // On a phone the sheet is scrolled down to its button, and the focus
      // brings back the field without the reason above it.
      headerEl.scrollIntoView({ block: 'nearest' });
      return;
    }
    if (password.length === 0) {
      create.refuse(PASSWORD_REQUIRED_ERROR);
      passwordInputEl.focus();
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
      <div ref={headerEl} class="flex flex-col gap-[5px]">
        <h2
          id="create-box-title"
          class="text-[16px] font-semibold leading-[1.35] tracking-[-0.018em] text-ink"
        >
          New box
        </h2>
        <MessageSlot
          id={DESCRIPTION_ID}
          errorId={NAME_ERROR_ID}
          attempt={create.attempt()}
          error={nameInvalid() ? BOX_NAME_ERROR : ''}
          reserve={[FORM_DESCRIPTION, CHECKING_DESCRIPTION, BOX_NAME_ERROR]}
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
            aria-describedby={nameInvalid() ? NAME_ERROR_ID : undefined}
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

      <Addition unavailable="Your snapshots can't be read right now.">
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
      </Addition>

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
                unavailable={tooSmall(choice) || soldOut(choice)}
                describedBy={
                  tooSmall(choice) || soldOut(choice)
                    ? `create-box-size-${choice}-reason`
                    : undefined
                }
                onSelect={() => {
                  if (!locked() && !tooSmall(choice) && !soldOut(choice)) setPicked(choice);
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
                {/* A size that cannot be chosen says why where its spec was. */}
                <span class="swap pt-[2px] text-[11px] leading-[1.45] text-meta">
                  <span
                    data-on={!tooSmall(choice) && !soldOut(choice)}
                    class="font-mono tabular-nums"
                  >
                    {BOX_SIZE_SPECS[choice].vcpus} vCPU
                    <br />
                    {BOX_SIZE_SPECS[choice].memoryGiB} GB
                  </span>
                  <span
                    id={`create-box-size-${choice}-reason`}
                    data-on={tooSmall(choice) || soldOut(choice)}
                  >
                    {tooSmall(choice) ? 'Too small for' : 'Sold out'}
                    <br />
                    {tooSmall(choice) ? 'the snapshot' : 'for now'}
                  </span>
                </span>
              </ChoiceTile>
            )}
          </For>
        </div>
        <RoomPreview
          pools={plan()?.pools.total ?? null}
          adding={poolsNeeded()}
          boxes={props.boxes}
          size={size()}
          name={name().trim()}
        />
        <CostLine view={plan()} needed={poolsNeeded()} soldOut={soldOut(size())} />
      </fieldset>

      {/* Both stand over the password field, so they come in one step: landing
          apart they would move it twice under the reader's hands. */}
      <Reveal order="together">
        <Addition unavailable="Your secrets can't be read right now.">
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
        </Addition>
        <Addition>
          <ConnectedLine
            source={props.connections}
            busy={pending()}
            onManage={() => {
              if (!pending()) props.onOpenConnections();
            }}
          />
        </Addition>
      </Reveal>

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

      {/* What the button was refused for stands beside it: the form is taller
          than a phone, and its top is out of sight from here. */}
      <MessageSlot
        errorId={ERROR_ID}
        attempt={create.attempt()}
        error={nameInvalid() ? '' : error()}
        reserve={[
          PASSWORD_REQUIRED_ERROR,
          CREATE_FAILED_ERROR,
          POOLS_REFUSED_ERROR,
          POOLS_FAILED_ERROR,
          POOLS_SOLD_OUT_ERROR,
          NO_ROOM_ERROR,
        ]}
        class="-mt-2 text-[12.5px] leading-[1.55]"
      >
        {null}
      </MessageSlot>

      <div class="-mt-2 flex justify-end gap-2">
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
            description is the checking sentence. A sold-out size's reason is
            the cost line. */}
        <button
          type="submit"
          aria-busy={ariaBool(pending())}
          aria-disabled={ariaBool(locked() || soldOut(size()))}
          aria-describedby={props.checking ? DESCRIPTION_ID : soldOut(size()) ? COST_ID : undefined}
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

function createLabel(quarters: number): string {
  if (quarters === 0) return 'Create box';
  return `Add ${quartersText(quarters)} and create`;
}

/**
 * A part of the form an account may not have, blank while it is read. A box
 * can be made without any of them, so one that cannot be read costs its own
 * place and nothing else.
 */
const Addition: Component<{
  /** Said where the part would be, for one whose absence would change what is made. */
  readonly unavailable?: string;
  readonly children: Element;
}> = (props) => (
  <SkeletonLoading fallback={null} bones=":scope > *">
    <Errored
      fallback={
        <Show when={props.unavailable}>
          {(sentence) => <p class="text-[11.5px] leading-[1.5] text-meta">{sentence()}</p>}
        </Show>
      }
    >
      {props.children}
    </Errored>
  </SkeletonLoading>
);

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
 * typed name, in the room left or the quarter pools it adds. A recess that
 * takes added room is ringed in the accent, the whole recess of a Large box
 * that reaches into it, since a seam through the box would read as two. An
 * operator account's rack is as long as its boxes.
 */
function roomLayout(pools: number | null, adding: number, boxes: readonly Box[], size: BoxSize) {
  const newBox = { id: NEW_BOX_ID, name: '', box: size };
  const quarters = pools === null ? null : Math.round(POOL_COLUMNS * pools);
  const after = quarters === null ? null : quarters + adding;
  const { plates, trays } = laidOut([...inRackOrder(boxes), newBox], (filled) =>
    Math.max(
      after === null ? 0 : Math.ceil(after / POOL_COLUMNS),
      Math.ceil(filled / POOL_COLUMNS),
    ),
  );
  return {
    plates,
    trays: narrowedToQuarters(trays, after).map((tray) => ({
      ...tray,
      added:
        quarters !== null &&
        adding > 0 &&
        (tray.row + tray.rows - 1) * POOL_COLUMNS + tray.col + tray.cols > quarters,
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
 * or the pools it adds and what they are billed, or that it is sold out. It keeps the height of its
 * longest sentence, so the fields under it never move.
 */
const CostLine: Component<{
  readonly view: BillingResponse | null;
  readonly needed: number;
  readonly soldOut: boolean;
}> = (props) => {
  const text = () => {
    if (props.view === null) return '';
    if (props.soldOut) return SOLD_OUT;
    if (props.view.pools.total === null) return NO_LIMIT;
    return props.needed === 0 ? FITS : null;
  };
  return (
    <div class="swap text-[12px] leading-[1.5] text-meta">
      <p id={COST_ID} data-on aria-live="polite">
        <Show when={text() === null} fallback={text()}>
          Needs <b class="font-medium text-accentink">{moreRoom(props.needed)}</b>:{' '}
          {price(MONTHLY_PRICE.quarter * props.needed, props.view?.currency ?? null)} {BILLED_NOW}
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
