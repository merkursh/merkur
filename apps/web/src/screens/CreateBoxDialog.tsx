import { BOX_SIZE_ORDER, BOX_SIZE_SPECS, type BoxSize } from '@merkur/shared/api-schema';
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

import type { BoxAccess } from '../api';
import { type BoxSnapshotsSource, createBoxSnapshots } from '../app/box-snapshots';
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
 * Boxes are gated per account: until an operator approves it, the dialog is
 * the waitlist instead of the form. `access` is null while the answer is on
 * its way. Most accounts that open this can create boxes, so the form is up
 * from the first frame, read-only and saying it is checking, rather than a
 * smaller notice the form then replaced at a different size.
 *
 * The password is required because a box runs its own Merkur daemon, and a
 * daemon can only be authorized by the user root key — which is derived from
 * the password and never cached. This is the same reason linking any machine
 * asks for it.
 */

interface Props {
  access: BoxAccess | null;
  controls: OverlayControls;
  onCreate(
    boxId: string,
    size: BoxSize,
    snapshotId: string | null,
    secretProfileId: string | null,
    password: string,
  ): Promise<boolean>;
  onJoinWaitlist(): Promise<boolean>;
  snapshots: BoxSnapshotsSource;
  secrets: SecretProfilesSource;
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
const ERROR_ID = 'create-box-error';

const FORM_DESCRIPTION =
  'A sandbox that joins your machines. It runs its own Merkur, so linking it needs your password.';
const CHECKING_DESCRIPTION = 'Checking whether this account can create boxes…';
const BOX_NAME_ERROR = 'Use 1-63 characters of a-z, 0-9 or -, starting with a letter.';
const PASSWORD_REQUIRED_ERROR = 'Enter your Merkur password.';
const CREATE_FAILED_ERROR =
  'Could not create the box. The name may be taken, the host at capacity, or the password wrong.';
const WAITLIST_FAILED_ERROR = 'Could not join the waitlist. Try again.';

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
 * The access answer arriving, or joining the waitlist, swaps the content
 * later and unmounts the control focus was on, which leaves focus on the page
 * behind a modal. At open, focus is still on whatever opened the dialog, and
 * the host's own autofocus follows, so this leaves it alone.
 */
function claimFocus(target: HTMLElement): void {
  const active = document.activeElement;
  const dialog = target.closest('[aria-modal="true"]');
  if (active === null || active === document.body || active === dialog) target.focus();
}

const CreateBoxDialog: Component<Props> = (props) => (
  <Switch>
    {/* One branch for checking and approved, so the answer arriving keeps
        the form, its fields and its focus exactly where they are. */}
    <Match when={props.access === null || props.access.status === 'approved'}>
      <CreateBoxForm
        checking={props.access === null}
        controls={props.controls}
        onCreate={props.onCreate}
        snapshots={props.snapshots}
        secrets={props.secrets}
      />
    </Match>
    <Match when={props.access?.status === 'waitlisted'}>
      <BoxAccessNotice
        title="You're on the waitlist"
        body="Boxes open for this account once an operator approves it. The waitlist records nothing beyond the account itself, so check back here."
        controls={props.controls}
      />
    </Match>
    <Match when={props.access?.status === 'none'}>
      <JoinWaitlist controls={props.controls} onJoin={props.onJoinWaitlist} />
    </Match>
  </Switch>
);

const BoxAccessNotice: Component<{
  readonly title: string;
  readonly body: string;
  readonly controls: OverlayControls;
}> = (props) => {
  let closeEl!: HTMLButtonElement;
  onSettled(() => claimFocus(closeEl));

  return (
    <div class="dialog">
      <div class="flex flex-col gap-[5px]">
        <h2
          id="create-box-title"
          class="text-[16px] font-semibold leading-[1.35] tracking-[-0.018em] text-ink"
        >
          {props.title}
        </h2>
        <p id={DESCRIPTION_ID} class="text-[12.5px] leading-[1.55] text-meta">
          {props.body}
        </p>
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
      </div>
    </div>
  );
};

const JoinWaitlist: Component<{
  readonly controls: OverlayControls;
  onJoin(): Promise<boolean>;
}> = (props) => {
  let joinEl!: HTMLButtonElement;
  // On success the account's standing changes and the dialog becomes the
  // waitlist notice by itself, which takes focus as it mounts; only a failure
  // needs saying here.
  const join = createSubmission(async () =>
    (await props.onJoin()) ? DONE : refused(WAITLIST_FAILED_ERROR),
  );
  const pending = join.pending;
  const error = (): string => join.failure() ?? '';
  // A dialog busy with its request holds off being dismissed.
  createEffect(pending, (busy) => {
    props.controls.setBusy(busy);
  });

  onSettled(() => claimFocus(joinEl));

  return (
    <div class="dialog">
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
          attempt={join.attempt()}
          error={error()}
          reserve={[WAITLIST_FAILED_ERROR]}
          class="text-[12.5px] leading-[1.55] text-meta"
        >
          Boxes are sandboxes hosted for you, and they open account by account. Join the waitlist
          and an operator approves this account; nothing beyond the account is recorded.
        </MessageSlot>
      </div>

      <div class="flex justify-end gap-2">
        <button
          type="button"
          // Refused while the request runs (`dismiss` holds off a busy
          // dialog); unavailable rather than disabled.
          aria-disabled={ariaBool(pending())}
          onClick={() => props.controls.dismiss()}
          class="btn-quiet"
        >
          Cancel
        </button>
        <button
          ref={joinEl}
          type="button"
          aria-busy={ariaBool(pending())}
          aria-disabled={ariaBool(pending())}
          onClick={() => {
            if (!pending()) void join.submit();
          }}
          class="btn-primary"
          {...{ [OVERLAY_AUTOFOCUS_ATTRIBUTE]: '' }}
        >
          <BusyLabel
            busy={pending()}
            idle="Join the waitlist"
            pending="Joining…"
            spinnerClass="h-3 w-3"
            onFill
          />
        </button>
      </div>
    </div>
  );
};

const CreateBoxForm: Component<{
  /** The access answer is still on its way: read-only, and the description says so. */
  readonly checking: boolean;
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
  const create = createSubmission(
    async (
      boxId: string,
      chosen: BoxSize,
      snapshotId: string | null,
      secretProfileId: string | null,
      password: string,
    ) =>
      (await props.onCreate(boxId, chosen, snapshotId, secretProfileId, password))
        ? DONE
        : refused(CREATE_FAILED_ERROR),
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
    void create.submit(boxId, size(), startFrom(), secretProfile(), password).then((answer) => {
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
            idle="Create box"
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
