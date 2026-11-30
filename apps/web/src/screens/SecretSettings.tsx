import { SECRET_KEY_PATTERN, type SecretEntry } from '@merkur/shared/secret-entries';
import {
  type Accessor,
  type Component,
  createEffect,
  createSignal,
  Errored,
  For,
  flush,
  Loading,
  onCleanup,
  type Setter,
  Show,
} from 'solid-js';

import {
  type AddableBox,
  createSecretProfiles,
  importEntries,
  SECRET_PROFILE_NAME_MAX,
  type SecretBoxStatus,
  type SecretBoxView,
  type SecretProfile,
  type SecretProfiles,
  type SecretProfilesSource,
  type SecretWriteOutcome,
} from '../app/secret-profiles';
import BusyLabel from '../components/BusyLabel';
import HoldButton from '../components/HoldButton';
import MessageSlot from '../components/MessageSlot';
import RowChevron from '../components/RowChevron';
import { SkeletonSection } from '../components/SettingsSkeleton';
import { truncatedTooltip } from '../components/truncated';
import { useViewShown } from '../components/view-visibility';
import { ariaBool } from '../lib/aria';
import { createSubmission, DONE, refused } from '../lib/submission';

/**
 * Every refusal fits one line of its slot on a phone: a slot is as tall as its
 * longest message, and that height stands above the list whether or not
 * anything went wrong.
 */
const OUTCOME_ERROR: Readonly<Record<Exclude<SecretWriteOutcome, 'saved'>, string>> = {
  stale: 'Changed in another browser. Try again.',
  unverified: 'A box did not prove its key. Nothing was sent.',
  untrusted: 'The server sent an outdated copy. Nothing changed.',
  limit: 'Profile limit reached. Delete one first.',
  locked: 'Sign out and back in to open your secrets.',
  too_many: 'A profile holds at most 100 variables.',
  invalid_key: 'Use letters, digits and _, not starting with a digit.',
  duplicate_key: 'Each name appears once.',
  invalid_value: 'A value cannot contain a NUL character.',
  reserved_key: 'CLAUDE_CODE_OAUTH_TOKEN comes from Connections.',
  too_large: 'Over 8 KB. Remove or shorten some values.',
  failed: 'Unable to save. Try again.',
};
const NAME_ERROR = `Name the profile, in at most ${SECRET_PROFILE_NAME_MAX} characters.`;
const ROW_ERROR = 'Unable to change what that box receives.';
const ADD_ERROR = 'Unable to add that box.';
const BOX_ERRORS = [
  ROW_ERROR,
  ADD_ERROR,
  OUTCOME_ERROR.stale,
  OUTCOME_ERROR.unverified,
  OUTCOME_ERROR.untrusted,
  OUTCOME_ERROR.locked,
];

const BOXES_DESCRIPTION = 'Each box gets one profile as environment variables.';

const STATUS_LABEL: Readonly<Record<SecretBoxStatus, string>> = {
  none: 'No secrets',
  'waiting-for-box': 'Waiting for the box',
  sending: 'Sending…',
  synced: 'Up to date',
};

function outcomeAnswer(outcome: SecretWriteOutcome) {
  return outcome === 'saved' ? DONE : refused(OUTCOME_ERROR[outcome]);
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

interface Props {
  readonly source: SecretProfilesSource;
}

/**
 * Settings → Boxes, its secrets half: which profile each box receives, and the
 * account's profiles. Values are sealed in this browser before they leave it;
 * the server keeps only ciphertext. Read when the tab first opens and on every
 * change.
 */
const SecretSettings: Component<Props> = (props) => {
  const secrets = createSecretProfiles(() => props.source);
  const shown = useViewShown();
  createEffect(shown, (now, before) => {
    if (now && before === false) secrets.refresh();
  });

  return (
    <Errored
      fallback={
        <p class="text-[12.5px] leading-[1.55] text-meta">
          Secrets are unavailable. Merkur will show them when the connection returns.
        </p>
      }
    >
      <Loading
        fallback={
          <>
            <SkeletonSection
              title="Boxes"
              description={BOXES_DESCRIPTION}
              rows={2}
              control="w-[40%] max-w-[176px] !h-8"
              label="Loading boxes"
            />
            <SkeletonSection title="Secret profiles" rows={1} />
          </>
        }
      >
        <Show
          when={!secrets.view().locked}
          fallback={<p class="text-[12.5px] leading-[1.55] text-meta">{OUTCOME_ERROR.locked}</p>}
        >
          <Show when={!secrets.view().intact}>
            <p class="text-[12.5px] leading-[1.55] text-badink" role="status">
              {OUTCOME_ERROR.untrusted} Nothing will be sealed from this copy.
            </p>
          </Show>
          <Show when={secrets.view().boxes.length + secrets.view().addable.length > 0}>
            <BoxList secrets={secrets} />
          </Show>
          <ProfileList secrets={secrets} />
        </Show>
      </Loading>
    </Errored>
  );
};

/**
 * Every box of the account: the ones on the secrets index with the profile
 * each receives, then any it does not know yet, each added only when the user
 * says it is theirs.
 */
const BoxList: Component<{ readonly secrets: SecretProfiles }> = (props) => {
  const [error, setError] = createSignal('');
  return (
    <section class="flex flex-col gap-[10px]">
      <h2 class="eyebrow">Boxes</h2>
      <MessageSlot
        id="secret-boxes-description"
        errorId="secret-boxes-error"
        attempt={0}
        error={error()}
        reserve={BOX_ERRORS}
        class="text-[12.5px] leading-[1.55] text-meta"
      >
        {BOXES_DESCRIPTION}
      </MessageSlot>
      <div class="pref-group">
        <For each={props.secrets.view().boxes}>
          {(box) => (
            <BoxProfileRow
              box={box}
              profiles={props.secrets.view().profiles}
              onAssign={async (profileId) => {
                setError('');
                const outcome = await props.secrets.assign(box.deviceId, profileId);
                if (outcome === 'stale' || outcome === 'unverified') {
                  setError(OUTCOME_ERROR[outcome]);
                } else if (outcome !== 'saved') {
                  setError(ROW_ERROR);
                }
              }}
            />
          )}
        </For>
        <For each={props.secrets.view().addable}>
          {(box) => (
            <AddableBoxRow
              box={box}
              onAdd={async () => {
                setError('');
                const outcome = await props.secrets.addBox(box.deviceId);
                if (outcome === 'untrusted' || outcome === 'locked') {
                  setError(OUTCOME_ERROR[outcome]);
                } else if (outcome !== 'saved') {
                  setError(ADD_ERROR);
                }
              }}
            />
          )}
        </For>
      </div>
    </section>
  );
};

const BoxProfileRow: Component<{
  readonly box: SecretBoxView;
  readonly profiles: readonly SecretProfile[];
  onAssign(profileId: string | null): Promise<void>;
}> = (props) => {
  const [pending, setPending] = createSignal(false);
  const selectId = `secret-box-${props.box.deviceId}`;
  return (
    <div class="pref-row">
      <div class="min-w-0 flex-1">
        <label
          for={selectId}
          ref={truncatedTooltip(() => props.box.name)}
          class="pref-name truncate"
        >
          {props.box.name}
        </label>
        <p class="pref-sub" aria-live="polite">
          {pending() ? 'Sealing…' : STATUS_LABEL[props.box.status]}
        </p>
      </div>
      <select
        id={selectId}
        class="field w-[40%] max-w-[176px] shrink-0"
        aria-disabled={ariaBool(pending())}
        aria-busy={ariaBool(pending())}
        value={props.box.profileId ?? ''}
        onChange={(event) => {
          const element = event.currentTarget;
          const chosen = element.value === '' ? null : element.value;
          if (pending()) {
            element.value = props.box.profileId ?? '';
            return;
          }
          setPending(true);
          void props.onAssign(chosen).finally(() => {
            setPending(false);
            element.value = props.box.profileId ?? '';
          });
        }}
      >
        <option value="">No secrets</option>
        <For each={props.profiles}>
          {(profile) => <option value={profile.id}>{profile.name}</option>}
        </For>
      </select>
    </div>
  );
};

const AddableBoxRow: Component<{
  readonly box: AddableBox;
  onAdd(): Promise<void>;
}> = (props) => {
  const [pending, setPending] = createSignal(false);
  const reasonId = `secret-add-${props.box.deviceId}-reason`;
  // Whether the button holds focus: a removed node fires no blur in Chromium.
  let focused = false;
  let group: HTMLElement | null = null;
  onCleanup(() => {
    if (!focused) return;
    // Added, the row leaves this list: focus goes to the box's profile choice,
    // its next step. A row rebuilt by a refresh hands focus to its own new
    // button, never to another box's, where Enter would add the wrong box.
    const deviceId = props.box.deviceId;
    const next = group;
    queueMicrotask(() => {
      const target =
        document.getElementById(`secret-box-${deviceId}`) ??
        document.getElementById(`secret-add-${deviceId}`) ??
        next?.querySelector<HTMLButtonElement>('button');
      target?.focus();
    });
  });
  return (
    <div ref={(element) => (group = element.parentElement)} class="pref-row">
      <div class="min-w-0 flex-1">
        <p ref={truncatedTooltip(() => props.box.name)} class="pref-name truncate">
          {props.box.name}
        </p>
        <p id={reasonId} class="pref-sub">
          Not receiving secrets<span class="sr-only">. Add it only if it is yours.</span>
        </p>
      </div>
      <button
        id={`secret-add-${props.box.deviceId}`}
        type="button"
        class="btn-ghost btn-sm shrink-0"
        onFocus={() => (focused = true)}
        onBlur={() => (focused = false)}
        aria-label={`Add ${props.box.name} to receive secrets`}
        aria-describedby={reasonId}
        aria-disabled={ariaBool(pending())}
        aria-busy={ariaBool(pending())}
        onClick={() => {
          if (pending()) return;
          setPending(true);
          void props.onAdd().finally(() => setPending(false));
        }}
      >
        <BusyLabel busy={pending()} idle="Add" pending="Adding…" spinnerClass="h-3 w-3" onFill />
      </button>
    </div>
  );
};

/** The account's profiles; a row opens its editor in place. */
const ProfileList: Component<{ readonly secrets: SecretProfiles }> = (props) => {
  /** The profile being edited: its id, `new`, or nothing. */
  const [editing, setEditing] = createSignal<string | null>(null);
  let newButton: HTMLButtonElement | undefined;
  /**
   * The editor replaced the row that opened it, so closing it hands focus
   * back: to that profile's row, or to New profile when there is no row (a
   * new profile, or one just deleted).
   */
  function closeEditor(profileId: string | null): void {
    setEditing(null);
    flush();
    const row =
      profileId === null
        ? null
        : document.querySelector<HTMLElement>(`[data-profile-row="${CSS.escape(profileId)}"]`);
    (row ?? newButton)?.focus();
  }
  return (
    <section class="flex flex-col gap-[10px]">
      <div class="flex items-center justify-between gap-2">
        <h2 class="eyebrow">Secret profiles</h2>
        <button
          ref={newButton}
          type="button"
          class="btn-ghost btn-sm"
          aria-disabled={ariaBool(editing() !== null)}
          onClick={() => {
            if (editing() === null) setEditing('new');
          }}
        >
          New profile
        </button>
      </div>
      <Show when={props.secrets.view().unreadable > 0}>
        <p class="text-[12.5px] leading-[1.55] text-meta">
          {plural(props.secrets.view().unreadable, 'profile')} could not be opened in this browser.
        </p>
      </Show>
      <Show when={editing() === 'new'}>
        <div class="pref-group px-4 py-[14px]">
          <ProfileEditor
            profiles={props.secrets.view().profiles}
            onCancel={() => closeEditor(null)}
            onSave={async (name, entries) => {
              const outcome = await props.secrets.create(name, entries);
              if (outcome === 'saved') closeEditor(null);
              return outcome;
            }}
          />
        </div>
      </Show>
      <Show
        when={props.secrets.view().profiles.length > 0}
        fallback={
          <Show when={editing() !== 'new'}>
            <p class="text-[12.5px] leading-[1.55] text-meta">
              A profile holds the API keys and variables your boxes need.
            </p>
          </Show>
        }
      >
        <div class="pref-group">
          <For each={props.secrets.view().profiles}>
            {(profile) => (
              <Show
                when={editing() === profile.id}
                fallback={
                  <ProfileRow
                    profile={profile}
                    boxes={props.secrets.view().boxes}
                    onEdit={() => {
                      if (editing() === null) setEditing(profile.id);
                    }}
                  />
                }
              >
                <div class="px-4 py-[14px]">
                  <ProfileEditor
                    profile={profile}
                    profiles={props.secrets.view().profiles}
                    onCancel={() => closeEditor(profile.id)}
                    onSave={async (name, entries) => {
                      const outcome = await props.secrets.save(profile.id, name, entries);
                      if (outcome === 'saved') closeEditor(profile.id);
                      return outcome;
                    }}
                    onRemove={async () => {
                      const outcome = await props.secrets.remove(profile.id);
                      if (outcome === 'saved') closeEditor(null);
                      return outcome;
                    }}
                  />
                </div>
              </Show>
            )}
          </For>
        </div>
      </Show>
    </section>
  );
};

const ProfileRow: Component<{
  readonly profile: SecretProfile;
  readonly boxes: readonly SecretBoxView[];
  onEdit(): void;
}> = (props) => {
  const users = (): readonly string[] =>
    props.boxes.filter((box) => box.profileId === props.profile.id).map((box) => box.name);
  const caption = (): string => {
    const count = plural(props.profile.entries.length, 'variable');
    const boxes = users();
    if (boxes.length === 0) return count;
    return `${count} · ${boxes[0] !== undefined && boxes.length === 1 ? boxes[0] : plural(boxes.length, 'box', 'boxes')}`;
  };
  return (
    <button
      type="button"
      class="pref-row pref-press"
      data-profile-row={props.profile.id}
      aria-label={`Edit ${props.profile.name}`}
      onClick={() => props.onEdit()}
    >
      <span class="min-w-0 flex-1">
        <span ref={truncatedTooltip(() => props.profile.name)} class="pref-name truncate">
          {props.profile.name}
        </span>
        <span
          ref={truncatedTooltip(caption)}
          class="pref-sub truncate font-mono text-[11.5px] tabular-nums"
        >
          {caption()}
        </span>
      </span>
      <RowChevron />
    </button>
  );
};

/** One variable as the editor holds it: its own signals, so typing never re-renders the list. */
interface EditorRow {
  readonly id: number;
  /** What the inputs open with; they own their text after that. */
  readonly initialKey: string;
  readonly initialValue: string;
  readonly key: Accessor<string>;
  readonly setKey: Setter<string>;
  readonly value: Accessor<string>;
  readonly setValue: Setter<string>;
}

let nextRowId = 0;

function editorRow(key: string, value: string): EditorRow {
  const [currentKey, setKey] = createSignal(key);
  const [currentValue, setValue] = createSignal(value);
  nextRowId += 1;
  return {
    id: nextRowId,
    initialKey: key,
    initialValue: value,
    key: currentKey,
    setKey,
    value: currentValue,
    setValue,
  };
}

const ProfileEditor: Component<{
  readonly profile?: SecretProfile;
  readonly profiles: readonly SecretProfile[];
  onCancel(): void;
  onSave(name: string, entries: readonly SecretEntry[]): Promise<SecretWriteOutcome>;
  /** Deletes the profile being edited; absent while creating one. */
  onRemove?(): Promise<SecretWriteOutcome>;
}> = (props) => {
  const [rows, setRows] = createSignal<readonly EditorRow[]>(
    (props.profile?.entries ?? []).map(([key, value]) => editorRow(key, value)),
  );
  const [replaced, setReplaced] = createSignal<readonly string[]>([]);
  let nameEl!: HTMLInputElement;
  const others = (): readonly SecretProfile[] =>
    props.profiles.filter((profile) => profile.id !== props.profile?.id);

  const save = createSubmission(async (name: string, entries: readonly SecretEntry[]) =>
    outcomeAnswer(await props.onSave(name, entries)),
  );
  const removal = createSubmission(async () =>
    props.onRemove === undefined ? DONE : outcomeAnswer(await props.onRemove()),
  );
  const pending = (): boolean => save.pending() || removal.pending();
  const error = (): string => save.failure() ?? removal.failure() ?? '';
  const prefix = props.profile === undefined ? 'secret-new' : `secret-${props.profile.id}`;

  /** Adds another profile's variables; one this profile already holds takes the imported value. */
  function importFrom(profileId: string): void {
    const source = others().find((profile) => profile.id === profileId);
    if (source === undefined) return;
    const current: readonly SecretEntry[] = rows().map((row) => [row.key(), row.value()]);
    const merged = importEntries([{ entries: current }, source]);
    setRows(merged.entries.map(([key, value]) => editorRow(key, value)));
    setReplaced(merged.overridden);
  }

  function submit(event: SubmitEvent): void {
    event.preventDefault();
    if (pending()) return;
    const name = nameEl.value.trim();
    if (name.length === 0 || name.length > SECRET_PROFILE_NAME_MAX) {
      save.refuse(NAME_ERROR);
      nameEl.focus();
      return;
    }
    const entries: SecretEntry[] = rows()
      .map((row): SecretEntry => [row.key().trim(), row.value()])
      .filter(([key, value]) => key !== '' || value !== '');
    void save.submit(name, entries);
  }

  return (
    <form
      class="flex flex-col gap-3"
      onSubmit={submit}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || pending()) return;
        event.stopPropagation();
        props.onCancel();
      }}
    >
      <MessageSlot
        id={`${prefix}-description`}
        errorId={`${prefix}-error`}
        attempt={save.attempt() + removal.attempt()}
        error={error()}
        reserve={[NAME_ERROR, ...Object.values(OUTCOME_ERROR)]}
        class="text-[12.5px] leading-[1.55] text-meta"
      >
        <span>
          Sealed here; open shells reload with{' '}
          <code class="font-mono text-ink">eval "$(merkur env)"</code>
        </span>
      </MessageSlot>
      <label class="field-label">
        <span class="field-cap">Name</span>
        <input
          ref={(element) => {
            nameEl = element;
            element.value = props.profile?.name ?? '';
            // The row or button that opened the editor is gone: focus starts here.
            queueMicrotask(() => element.focus());
          }}
          readonly={pending()}
          aria-disabled={ariaBool(pending())}
          aria-invalid={error() === NAME_ERROR ? 'true' : undefined}
          aria-describedby={error() === NAME_ERROR ? `${prefix}-error` : undefined}
          autocomplete="off"
          class="field"
          maxlength={SECRET_PROFILE_NAME_MAX}
          placeholder="Work"
        />
      </label>

      <div class="flex flex-col gap-2">
        <span class="field-cap">Variables</span>
        <For each={rows()}>
          {(row) => (
            <VariableRow
              row={row}
              disabled={pending()}
              onRemove={() => setRows((current) => current.filter((other) => other !== row))}
            />
          )}
        </For>
        <div class="flex flex-wrap items-center gap-2">
          <button
            type="button"
            class="btn-ghost btn-sm"
            aria-disabled={ariaBool(pending())}
            onClick={() => {
              if (!pending()) setRows((current) => [...current, editorRow('', '')]);
            }}
          >
            Add variable
          </button>
          <Show when={others().length > 0}>
            {/* Choosing a profile imports it, and the choice returns to the
                prompt, so the same profile can be imported again. */}
            <select
              class="field ml-auto !w-auto min-w-0 max-w-[55%]"
              aria-label="Import variables from another profile"
              aria-disabled={ariaBool(pending())}
              onChange={(event) => {
                const element = event.currentTarget;
                if (!pending()) importFrom(element.value);
                element.value = '';
              }}
            >
              <option value="">Import from…</option>
              <For each={others()}>
                {(profile) => <option value={profile.id}>{profile.name}</option>}
              </For>
            </select>
          </Show>
        </div>
        <Show when={replaced().length > 0}>
          <p class="text-[11.5px] leading-[1.5] text-meta" aria-live="polite">
            Replaced by the imported values: {replaced().join(', ')}
          </p>
        </Show>
      </div>

      <div class="flex items-center gap-2 pt-1">
        <Show when={props.profile !== undefined && props.onRemove !== undefined}>
          <HoldButton
            class="btn-danger btn-sm"
            label={`Hold to delete ${props.profile?.name ?? 'this profile'}`}
            busy={removal.pending()}
            disabled={save.pending()}
            onConfirm={() => void removal.submit()}
          >
            Hold to delete
          </HoldButton>
        </Show>
        <span class="flex-1" />
        <button
          type="button"
          class="btn-ghost btn-sm"
          aria-disabled={ariaBool(pending())}
          onClick={() => {
            if (!pending()) props.onCancel();
          }}
        >
          Cancel
        </button>
        <button
          type="submit"
          class="btn-primary btn-sm"
          aria-disabled={ariaBool(pending())}
          aria-busy={ariaBool(save.pending())}
        >
          <BusyLabel
            busy={save.pending()}
            idle={props.profile === undefined ? 'Create' : 'Save'}
            pending="Sealing…"
            spinnerClass="h-3 w-3"
            onFill
          />
        </button>
      </div>
    </form>
  );
};

const VariableRow: Component<{
  readonly row: EditorRow;
  readonly disabled: boolean;
  onRemove(): void;
}> = (props) => {
  const [revealed, setRevealed] = createSignal(false);
  const keyInvalid = (): boolean =>
    props.row.key().trim() !== '' && !SECRET_KEY_PATTERN.test(props.row.key().trim());
  const errorId = `secret-variable-${props.row.id}-error`;
  return (
    <div class="flex flex-col gap-1">
      <div class="flex items-center gap-[6px]">
        <input
          ref={(element) => {
            element.value = props.row.initialKey;
          }}
          aria-label="Variable name"
          aria-invalid={keyInvalid() ? 'true' : undefined}
          aria-describedby={keyInvalid() ? errorId : undefined}
          readonly={props.disabled}
          autocomplete="off"
          autocapitalize="characters"
          spellcheck={false}
          class="field w-[40%] min-w-0 font-mono"
          maxlength={128}
          placeholder="NAME"
          onInput={(event) => props.row.setKey(event.currentTarget.value)}
        />
        <input
          ref={(element) => {
            element.value = props.row.initialValue;
          }}
          type={revealed() ? 'text' : 'password'}
          aria-label={`Value of ${props.row.key() || 'this variable'}`}
          readonly={props.disabled}
          autocomplete="off"
          spellcheck={false}
          class="field min-w-0 flex-1 font-mono"
          placeholder="value"
          onInput={(event) => props.row.setValue(event.currentTarget.value)}
        />
        <button
          type="button"
          class="btn-icon h-8 w-8 shrink-0"
          aria-pressed={revealed() ? 'true' : 'false'}
          aria-label={revealed() ? 'Hide value' : 'Show value'}
          onClick={() => setRevealed((now) => !now)}
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 16 16"
            class="h-[14px] w-[14px]"
            fill="none"
            stroke="currentColor"
            stroke-width="1.4"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8z" />
            <circle cx="8" cy="8" r="1.9" />
            <Show when={revealed()}>
              <path d="M2.5 13.5 13.5 2.5" />
            </Show>
          </svg>
        </button>
        <button
          type="button"
          class="btn-icon h-8 w-8 shrink-0"
          aria-label={`Remove ${props.row.key() || 'this variable'}`}
          aria-disabled={ariaBool(props.disabled)}
          onClick={() => {
            if (!props.disabled) props.onRemove();
          }}
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 16 16"
            class="h-[14px] w-[14px]"
            fill="none"
            stroke="currentColor"
            stroke-width="1.6"
            stroke-linecap="round"
          >
            <path d="M4 4l8 8M12 4l-8 8" />
          </svg>
        </button>
      </div>
      <Show when={keyInvalid()}>
        <p id={errorId} class="text-[11.5px] leading-[1.5] text-badink">
          {OUTCOME_ERROR.invalid_key}
        </p>
      </Show>
    </div>
  );
};

export default SecretSettings;
