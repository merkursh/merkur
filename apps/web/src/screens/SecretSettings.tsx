import { SECRET_KEY_PATTERN, type SecretEntry } from '@merkur/shared/secret-entries';
import {
  type Accessor,
  type Component,
  createEffect,
  createSignal,
  Errored,
  For,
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
import { truncatedTooltip } from '../components/truncated';
import { useViewShown } from '../components/view-visibility';
import { ariaBool } from '../lib/aria';
import { createSubmission, DONE, refused } from '../lib/submission';

const OUTCOME_ERROR: Readonly<Record<Exclude<SecretWriteOutcome, 'saved'>, string>> = {
  stale: 'Changed in another browser. The latest is shown; make your change again.',
  unverified: 'A box that receives this did not prove its key. Nothing was sent.',
  untrusted: 'The server sent an older or incomplete copy of your secrets, so nothing was changed.',
  limit: 'You keep as many profiles as Merkur allows. Delete one first.',
  locked: 'Sign out and back in on this browser to open your secrets.',
  too_many: 'A profile holds at most 100 variables.',
  invalid_key: 'Names start with a letter or _, then letters, digits or _.',
  duplicate_key: 'Each name appears once.',
  invalid_value: 'A value cannot contain a NUL character.',
  reserved_key: 'CLAUDE_CODE_OAUTH_TOKEN is set by the Claude Code connection.',
  too_large: 'This profile is larger than 8 KB. Remove or shorten some values.',
  failed: 'Unable to save. Check your connection and try again.',
};
const NAME_ERROR = `Name the profile, in at most ${SECRET_PROFILE_NAME_MAX} characters.`;
const ROW_ERROR = 'Unable to change what that box receives.';

const STATUS_LABEL: Readonly<Record<SecretBoxStatus, string>> = {
  none: 'No secrets',
  'waiting-for-box': 'Waiting for the box',
  sending: 'Sending…',
  synced: 'Up to date',
};

function outcomeAnswer(outcome: SecretWriteOutcome) {
  return outcome === 'saved' ? DONE : refused(OUTCOME_ERROR[outcome]);
}

interface Props {
  readonly source: SecretProfilesSource;
}

/**
 * Settings → Secrets: the account's secret profiles, and which one each box
 * receives. Values are sealed in this browser before they leave it; the server
 * keeps only ciphertext. Read when the tab first opens and on every change.
 */
const SecretSettings: Component<Props> = (props) => {
  const secrets = createSecretProfiles(() => props.source);
  const shown = useViewShown();
  createEffect(shown, (now, before) => {
    if (now && before === false) secrets.refresh();
  });
  /** The profile being edited: its id, `new`, or nothing. */
  const [editing, setEditing] = createSignal<string | null>(null);
  const [rowError, setRowError] = createSignal('');

  return (
    <Errored
      fallback={
        <p class="text-[12.5px] leading-[1.55] text-meta">
          Secrets are unavailable. Merkur will show them when the connection returns.
        </p>
      }
    >
      <Loading fallback={<div class="pref-group h-[148px]" aria-hidden="true" />}>
        <Show
          when={!secrets.view().locked}
          fallback={<p class="text-[12.5px] leading-[1.55] text-meta">{OUTCOME_ERROR.locked}</p>}
        >
          <section class="flex flex-col gap-[10px]">
            <div class="flex items-baseline justify-between gap-2">
              <h2 class="eyebrow">Secret profiles</h2>
              <Show when={editing() === null}>
                <button type="button" class="btn-ghost btn-sm" onClick={() => setEditing('new')}>
                  New profile
                </button>
              </Show>
            </div>
            <MessageSlot
              id="secret-profiles-description"
              errorId="secret-profiles-error"
              attempt={0}
              error={rowError()}
              reserve={Object.values(OUTCOME_ERROR)}
              class="text-[12.5px] leading-[1.55] text-meta"
            >
              <span>
                A box receives one profile as environment variables. Values are sealed in this
                browser; Merkur stores only ciphertext. New terminals get changes; in an open one,
                run <code class="font-mono text-ink">eval "$(merkur env)"</code>.
              </span>
            </MessageSlot>
            <Show when={!secrets.view().intact}>
              <p class="text-[12.5px] leading-[1.55] text-badink" role="status">
                {OUTCOME_ERROR.untrusted} Nothing will be sealed from this copy.
              </p>
            </Show>
            <Show when={secrets.view().unreadable > 0}>
              <p class="text-[12.5px] leading-[1.55] text-meta">
                {secrets.view().unreadable} profile
                {secrets.view().unreadable === 1 ? '' : 's'} could not be opened in this browser.
              </p>
            </Show>
            <Show when={editing() === 'new'}>
              <div class="pref-group px-4 py-[14px]">
                <ProfileEditor
                  profiles={secrets.view().profiles}
                  onCancel={() => setEditing(null)}
                  onSave={async (name, entries) => {
                    const outcome = await secrets.create(name, entries);
                    if (outcome === 'saved') setEditing(null);
                    return outcome;
                  }}
                />
              </div>
            </Show>
            <Show
              when={secrets.view().profiles.length > 0}
              fallback={
                <Show when={editing() !== 'new'}>
                  <p class="text-[12.5px] leading-[1.55] text-meta">
                    No profiles yet. A profile holds API keys and other variables your boxes need.
                  </p>
                </Show>
              }
            >
              <div class="pref-group">
                <For each={secrets.view().profiles}>
                  {(profile) => (
                    <Show
                      when={editing() === profile.id}
                      fallback={
                        <ProfileRow
                          profile={profile}
                          boxes={secrets.view().boxes}
                          onEdit={() => setEditing(profile.id)}
                          onRemove={async () => {
                            setRowError('');
                            const outcome = await secrets.remove(profile.id);
                            if (outcome !== 'saved') setRowError(OUTCOME_ERROR[outcome]);
                          }}
                        />
                      }
                    >
                      <div class="px-4 py-[14px]">
                        <ProfileEditor
                          profile={profile}
                          profiles={secrets.view().profiles}
                          onCancel={() => setEditing(null)}
                          onSave={async (name, entries) => {
                            const outcome = await secrets.save(profile.id, name, entries);
                            if (outcome === 'saved') setEditing(null);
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

          <Show when={secrets.view().boxes.length > 0}>
            <BoxProfiles secrets={secrets} />
          </Show>
          <Show when={secrets.view().addable.length > 0}>
            <AddableBoxes secrets={secrets} />
          </Show>
        </Show>
      </Loading>
    </Errored>
  );
};

const ProfileRow: Component<{
  readonly profile: SecretProfile;
  readonly boxes: readonly SecretBoxView[];
  onEdit(): void;
  onRemove(): void;
}> = (props) => {
  const users = (): string =>
    props.boxes
      .filter((box) => box.profileId === props.profile.id)
      .map((box) => box.name)
      .join(', ');
  const count = (): string =>
    `${props.profile.entries.length} variable${props.profile.entries.length === 1 ? '' : 's'}`;
  return (
    <div class="pref-row items-start">
      <div class="min-w-0 flex-1">
        <p
          ref={truncatedTooltip(() => props.profile.name)}
          class="truncate text-[14px] font-medium leading-5 text-ink"
        >
          {props.profile.name}
        </p>
        <p
          ref={truncatedTooltip(() => (users() === '' ? count() : `${count()} · ${users()}`))}
          class="truncate pt-[2px] font-mono text-[11.5px] tabular-nums text-meta"
        >
          {users() === '' ? count() : `${count()} · ${users()}`}
        </p>
      </div>
      <div class="flex shrink-0 items-center gap-2">
        <button type="button" class="btn-ghost btn-sm" onClick={() => props.onEdit()}>
          Edit
        </button>
        <HoldButton
          class="btn-danger btn-sm"
          label={`Hold to delete ${props.profile.name}`}
          onConfirm={() => props.onRemove()}
        >
          Hold to delete
        </HoldButton>
      </div>
    </div>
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
}> = (props) => {
  const [rows, setRows] = createSignal<readonly EditorRow[]>(
    (props.profile?.entries ?? []).map(([key, value]) => editorRow(key, value)),
  );
  const [replaced, setReplaced] = createSignal<readonly string[]>([]);
  let nameEl!: HTMLInputElement;
  let importEl: HTMLSelectElement | undefined;
  const others = (): readonly SecretProfile[] =>
    props.profiles.filter((profile) => profile.id !== props.profile?.id);

  const save = createSubmission(async (name: string, entries: readonly SecretEntry[]) =>
    outcomeAnswer(await props.onSave(name, entries)),
  );
  const pending = save.pending;
  const error = (): string => save.failure() ?? '';
  const prefix = props.profile === undefined ? 'secret-new' : `secret-${props.profile.id}`;

  /** Adds another profile's variables; one this profile already holds takes the imported value. */
  function importFrom(): void {
    const source = others().find((profile) => profile.id === importEl?.value);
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
    <form class="flex flex-col gap-3" onSubmit={submit}>
      <MessageSlot
        id={`${prefix}-description`}
        errorId={`${prefix}-error`}
        attempt={save.attempt()}
        error={error()}
        reserve={[NAME_ERROR, ...Object.values(OUTCOME_ERROR)]}
        class="text-[12.5px] leading-[1.55] text-meta"
      >
        {props.profile === undefined
          ? 'Variables are sealed in this browser before they are saved.'
          : 'Saving sends the new values to every box that receives this profile.'}
      </MessageSlot>
      <label class="field-label">
        <span class="field-cap">Profile name</span>
        <input
          ref={(element) => {
            nameEl = element;
            element.value = props.profile?.name ?? '';
            if (props.profile === undefined) queueMicrotask(() => element.focus());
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

      <Show when={others().length > 0}>
        <div class="flex items-end gap-2">
          <label class="field-label min-w-0 flex-1">
            <span class="field-cap">Import from</span>
            <select ref={importEl} class="field" aria-disabled={ariaBool(pending())}>
              <For each={others()}>
                {(profile) => <option value={profile.id}>{profile.name}</option>}
              </For>
            </select>
          </label>
          <button
            type="button"
            class="btn-ghost btn-sm"
            aria-disabled={ariaBool(pending())}
            onClick={() => {
              if (!pending()) importFrom();
            }}
          >
            Import
          </button>
        </div>
        <Show when={replaced().length > 0}>
          <p class="text-[11.5px] leading-[1.5] text-meta" aria-live="polite">
            Replaced by the imported values: {replaced().join(', ')}
          </p>
        </Show>
      </Show>

      <div class="flex flex-col gap-2">
        <For each={rows()}>
          {(row) => (
            <VariableRow
              row={row}
              disabled={pending()}
              onRemove={() => setRows((current) => current.filter((other) => other !== row))}
            />
          )}
        </For>
        <div>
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
        </div>
      </div>

      <div class="flex justify-end gap-2">
        <button
          type="button"
          class="btn-ghost"
          aria-disabled={ariaBool(pending())}
          onClick={() => {
            if (!pending()) props.onCancel();
          }}
        >
          Cancel
        </button>
        <button
          type="submit"
          class="btn-primary"
          aria-disabled={ariaBool(pending())}
          aria-busy={ariaBool(pending())}
        >
          <BusyLabel
            busy={pending()}
            idle={props.profile === undefined ? 'Create profile' : 'Save'}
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
      <div class="flex items-center gap-2">
        <input
          ref={(element) => {
            element.value = props.row.initialKey;
          }}
          aria-label="Variable name"
          aria-invalid={keyInvalid() ? 'true' : undefined}
          aria-describedby={keyInvalid() ? errorId : undefined}
          readonly={props.disabled}
          autocomplete="off"
          spellcheck={false}
          class="field w-[38%] min-w-0 font-mono"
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
          class="btn-ghost btn-sm"
          aria-pressed={revealed() ? 'true' : 'false'}
          aria-label={revealed() ? 'Hide value' : 'Show value'}
          onClick={() => setRevealed((now) => !now)}
        >
          {revealed() ? 'Hide' : 'Show'}
        </button>
        <button
          type="button"
          class="btn-ghost btn-sm"
          aria-label={`Remove ${props.row.key() || 'this variable'}`}
          aria-disabled={ariaBool(props.disabled)}
          onClick={() => {
            if (!props.disabled) props.onRemove();
          }}
        >
          Remove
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

const BoxProfiles: Component<{ readonly secrets: SecretProfiles }> = (props) => {
  const [error, setError] = createSignal('');
  return (
    <section class="flex flex-col gap-[10px]">
      <h2 class="eyebrow">Boxes</h2>
      <MessageSlot
        id="secret-boxes-description"
        errorId="secret-boxes-error"
        attempt={0}
        error={error()}
        reserve={[ROW_ERROR, OUTCOME_ERROR.stale, OUTCOME_ERROR.unverified]}
        class="text-[12.5px] leading-[1.55] text-meta"
      >
        Choose what each box receives. A box gets its secrets once it is running.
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
    <div class="pref-row items-center">
      <div class="min-w-0 flex-1">
        <label
          for={selectId}
          ref={truncatedTooltip(() => props.box.name)}
          class="block truncate text-[14px] font-medium leading-5 text-ink"
        >
          {props.box.name}
        </label>
        <p class="pt-[2px] text-[11.5px] leading-[1.5] text-meta" aria-live="polite">
          {pending() ? 'Sealing…' : STATUS_LABEL[props.box.status]}
        </p>
      </div>
      <select
        id={selectId}
        class="field w-[44%] shrink-0"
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
        <option value="">None</option>
        <For each={props.profiles}>
          {(profile) => <option value={profile.id}>{profile.name}</option>}
        </For>
      </select>
    </div>
  );
};

const ADD_ERROR = 'Unable to add that box.';

/**
 * Boxes of the account that receive no secrets yet: ones made before this
 * browser kept the account's index, or whose place on it was lost. Each is
 * added only when the user says it is theirs.
 */
const AddableBoxes: Component<{ readonly secrets: SecretProfiles }> = (props) => {
  const [error, setError] = createSignal('');
  return (
    <section class="flex flex-col gap-[10px]">
      <h2 class="eyebrow">Not receiving secrets</h2>
      <MessageSlot
        id="secret-addable-description"
        errorId="secret-addable-error"
        attempt={0}
        error={error()}
        reserve={[ADD_ERROR, OUTCOME_ERROR.untrusted, OUTCOME_ERROR.locked]}
        class="text-[12.5px] leading-[1.55] text-meta"
      >
        Add a box only if you recognise it as one of yours. Once added, it can receive profiles and
        connections.
      </MessageSlot>
      <div class="pref-group">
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

const AddableBoxRow: Component<{
  readonly box: AddableBox;
  onAdd(): Promise<void>;
}> = (props) => {
  const [pending, setPending] = createSignal(false);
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
    <div ref={(element) => (group = element.parentElement)} class="pref-row items-center">
      <p
        ref={truncatedTooltip(() => props.box.name)}
        class="min-w-0 flex-1 truncate text-[14px] font-medium leading-5 text-ink"
      >
        {props.box.name}
      </p>
      <button
        id={`secret-add-${props.box.deviceId}`}
        type="button"
        class="btn-ghost btn-sm"
        onFocus={() => (focused = true)}
        onBlur={() => (focused = false)}
        aria-label={`Add ${props.box.name} to receive secrets`}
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

export default SecretSettings;
