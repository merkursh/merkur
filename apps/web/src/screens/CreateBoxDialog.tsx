import {
  type BillingResponse,
  BOX_SIZE_ORDER,
  BOX_SIZE_SPECS,
  type BoxSize,
  MONTHLY_USD,
  PLAN_MACHINES,
} from '@merkur/shared/api-schema';
import {
  type Component,
  createEffect,
  createSignal,
  For,
  Loading,
  Match,
  onSettled,
  Show,
  Switch,
} from 'solid-js';

import { type Billing, type BillingSource, createBilling, poolsToAdd } from '../app/billing';
import { type BoxSnapshotsSource, createBoxSnapshots } from '../app/box-snapshots';
import {
  type ConnectionsSource,
  createConnectedProviders,
  PROVIDER_NAME,
} from '../app/connections';
import { createSecretProfiles, type SecretProfilesSource } from '../app/secret-profiles';
import BusyLabel from '../components/BusyLabel';
import ChoiceTile from '../components/ChoiceTile';
import MessageSlot from '../components/MessageSlot';
import { OVERLAY_AUTOFOCUS_ATTRIBUTE, type OverlayControls } from '../components/overlay-controls';
import { ariaBool } from '../lib/aria';
import { createSubmission, DONE, refused } from '../lib/submission';

/**
 * Creates a box, which becomes its own machine in the device list.
 *
 * A box takes room in the account's pools, which come with Ultra: on another
 * plan the dialog says so and points at the plans instead of the form. The
 * plan is null while its answer is on its way; the form is up from the first
 * frame, read-only and saying it is checking, rather than a smaller notice the
 * form then replaced at a different size. A box bigger than the room left is
 * offered with the pools it needs, priced on the button that buys them.
 *
 * The password is required because a box runs its own Merkur daemon, and a
 * daemon can only be authorized by the user root key — which is derived from
 * the password and never cached. This is the same reason linking any machine
 * asks for it.
 */

interface Props {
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
  small: 'Small',
  standard: 'Standard',
  large: 'Large',
};

/** Matches the server route and Incus instance naming. */
const BOX_NAME_PATTERN = /^[a-z][a-z0-9-]{0,62}$/;

const DESCRIPTION_ID = 'create-box-description';
const SIZE_REASON_ID = 'create-box-size-reason';
const POOL_ROOM_ID = 'create-box-pool-room';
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

/** Whether a plan holds pools at all: Ultra, an operator, or not known yet. */
function holdsPools(view: BillingResponse | null): boolean {
  return view === null || view.unlimited || view.plan === 'ultra';
}

const CreateBoxDialog: Component<Props> = (props) => {
  const billing = createBilling(() => props.billing);
  return (
    <Switch>
      {/* One branch for checking and Ultra, so the answer arriving keeps the
          form, its fields and its focus exactly where they are. */}
      <Match when={holdsPools(billing.view())}>
        <CreateBoxForm
          checking={billing.view() === null}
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
          <UltraNotice
            available={view().available}
            controls={props.controls}
            onOpenBilling={props.onOpenBilling}
          />
        )}
      </Match>
    </Switch>
  );
};

/** What an account without pools sees: what Ultra is, and the way to it. */
const UltraNotice: Component<{
  readonly available: boolean;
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
          Boxes come with Ultra
        </h2>
        <p id={DESCRIPTION_ID} class="text-[12.5px] leading-[1.55] text-meta">
          Ultra is ${MONTHLY_USD.ultra} a month incl. VAT: {PLAN_MACHINES.ultra} of your own
          machines and one pool, room for a Standard box or two Small ones. More pools are $
          {MONTHLY_USD.pool} a month each.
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
  // Standard is one pool, the size most boxes are.
  const [size, setSize] = createSignal<BoxSize>('standard');
  const snapshots = createBoxSnapshots(() => props.snapshots);
  /** The snapshot to start from, or null for the clean image. */
  const [startFrom, setStartFrom] = createSignal<string | null>(null);
  const secrets = createSecretProfiles(() => props.secrets);
  /** The secret profile the box receives once it links, or null for none. */
  const [secretProfile, setSecretProfile] = createSignal<string | null>(null);
  /** The smallest size the chosen start allows: a snapshot needs its own size or larger. */
  const smallest = (): BoxSize => {
    const chosen = startFrom();
    if (chosen === null) return 'small';
    return snapshots.list().snapshots.find((snapshot) => snapshot.id === chosen)?.size ?? 'small';
  };
  const tooSmall = (choice: BoxSize): boolean =>
    BOX_SIZE_ORDER.indexOf(choice) < BOX_SIZE_ORDER.indexOf(smallest());
  const poolsNeeded = (): number => poolsToAdd(props.billing.view(), size());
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

  onSettled(() => {
    // Prefilled so creating a box is one field plus the password.
    nameInputEl.value = suggestBoxName();
    claimFocus(passwordInputEl);
  });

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
    const boxId = nameInputEl.value.trim();
    const password = passwordInputEl.value;
    if (!BOX_NAME_PATTERN.test(boxId)) {
      refuse(BOX_NAME_ERROR, nameInputEl);
      return;
    }
    if (password.length === 0) {
      refuse(PASSWORD_REQUIRED_ERROR, passwordInputEl);
      return;
    }
    // Clear the password from the DOM before the request; the approval workflow
    // wipes the derived root bytes on every exit.
    passwordInputEl.value = '';
    void create
      .submit(boxId, size(), startFrom(), secretProfile(), password, poolsNeeded())
      .then((answer) => {
        if (answer.kind === 'done') props.controls.dismiss();
        else passwordInputEl.focus();
      });
  }

  return (
    <form class="dialog" aria-busy={ariaBool(props.checking)} onSubmit={submit}>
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
          ]}
          class="text-[12.5px] leading-[1.55] text-meta"
        >
          {props.checking ? CHECKING_DESCRIPTION : FORM_DESCRIPTION}
        </MessageSlot>
      </div>

      <label class="field-label">
        <span class="field-cap">Name</span>
        <input
          ref={nameInputEl}
          readonly={locked()}
          aria-disabled={ariaBool(pending())}
          aria-invalid={nameInvalid() ? 'true' : undefined}
          aria-describedby={nameInvalid() ? ERROR_ID : undefined}
          autocomplete="off"
          autocapitalize="off"
          spellcheck={false}
          class="field font-mono"
          placeholder="quiet-harbor"
        />
      </label>
      <Loading fallback={null}>
        <Show when={snapshots.list().snapshots.length > 0}>
          <OptionalChoice
            label="Start from"
            none="Clean image"
            busy={pending()}
            options={snapshots.list().snapshots.map((snapshot) => ({
              value: snapshot.id,
              label: `${snapshot.name} (${BOX_SIZE_LABEL[snapshot.size]})`,
            }))}
            onChoose={(value) => {
              if (locked()) return;
              setStartFrom(value);
              // A snapshot restores only into its own size or a larger one.
              // Read from the pick itself: Solid 2 batches the write above.
              const needed = snapshots
                .list()
                .snapshots.find((snapshot) => snapshot.id === value)?.size;
              if (
                needed !== undefined &&
                BOX_SIZE_ORDER.indexOf(size()) < BOX_SIZE_ORDER.indexOf(needed)
              ) {
                setSize(needed);
              }
            }}
          />
        </Show>
      </Loading>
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

      <fieldset class="m-0 flex min-w-0 flex-col gap-[6px] border-0 p-0">
        <legend id="create-box-size" class="field-cap p-0">
          Size
        </legend>
        {/* ui-allow composite: native radios sharing a name rove by themselves. */}
        <div role="radiogroup" aria-labelledby="create-box-size" class="grid grid-cols-3 gap-2">
          <For each={BOX_SIZE_ORDER}>
            {(choice) => (
              <ChoiceTile
                name="create-box-size"
                selected={size() === choice}
                unavailable={tooSmall(choice)}
                describedBy={tooSmall(choice) ? SIZE_REASON_ID : undefined}
                onSelect={() => {
                  if (!locked() && !tooSmall(choice)) setSize(choice);
                }}
                padded
              >
                <span
                  class={[
                    'block text-[13px] font-medium leading-5',
                    { 'text-ink': size() === choice, 'text-meta': size() !== choice },
                  ]}
                >
                  {BOX_SIZE_LABEL[choice]}
                </span>
                <span class="block pt-[2px] font-mono text-[11px] tabular-nums text-meta">
                  {BOX_SIZE_SPECS[choice].vcpus} vCPU · {BOX_SIZE_SPECS[choice].memoryGiB} GB
                </span>
              </ChoiceTile>
            )}
          </For>
        </div>
        <Show when={smallest() !== 'small'}>
          <p id={SIZE_REASON_ID} class="text-[11.5px] leading-[1.5] text-meta">
            This snapshot was taken from a {BOX_SIZE_LABEL[smallest()]} box, so it starts a{' '}
            {BOX_SIZE_LABEL[smallest()]} box or larger.
          </p>
        </Show>
        <PoolRoom view={props.billing.view()} size={size()} needed={poolsNeeded()} />
      </fieldset>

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
            idle={poolsNeeded() > 0 ? `Add ${pools(poolsNeeded())} and create` : 'Create box'}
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

function pools(count: number): string {
  return count === 1 ? '1 pool' : `${count} pools`;
}

/**
 * The room the account's pools have, under the sizes: how much is used, or
 * what a size that does not fit adds to the bill. Nothing for an operator, or
 * before the plan's answer lands.
 */
const PoolRoom: Component<{
  readonly view: BillingResponse | null;
  readonly size: BoxSize;
  readonly needed: number;
}> = (props) => (
  <Show when={props.view !== null && props.view.pools.total !== null ? props.view : undefined}>
    {(view) => (
      <p id={POOL_ROOM_ID} class="text-[11.5px] leading-[1.5] text-meta">
        <Show
          when={props.needed > 0}
          fallback={
            <>
              {view().pools.used} of {view().pools.total}{' '}
              {view().pools.total === 1 ? 'pool' : 'pools'} in use.
            </>
          }
        >
          A {BOX_SIZE_LABEL[props.size]} box needs{' '}
          {props.needed === 1 ? 'one more pool' : `${props.needed} more pools`}: $
          {MONTHLY_USD.pool * props.needed} a month incl. VAT, charged now for what is left of this
          billing period.
        </Show>
      </p>
    )}
  </Show>
);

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
