import type { BoxSize, BoxSnapshot } from '@merkur/shared/api-schema';
import { type Component, createEffect, createSignal, Errored, For, Loading, Show } from 'solid-js';

import { type BoxSnapshotsSource, createBoxSnapshots } from '../app/box-snapshots';
import BusyLabel from '../components/BusyLabel';
import HoldButton from '../components/HoldButton';
import MessageSlot from '../components/MessageSlot';
import { truncatedTooltip } from '../components/truncated';
import { useViewShown } from '../components/view-visibility';
import { ariaBool } from '../lib/aria';
import { createSubmission, DONE, refused } from '../lib/submission';

/** The name rule the server enforces: letters, digits, spaces, `.`, `_`, `-`; no edge spaces. */
const SNAPSHOT_NAME = /^[A-Za-z0-9._-](?:[A-Za-z0-9 ._-]{0,46}[A-Za-z0-9._-])?$/;

const SIZE_LABEL: Readonly<Record<BoxSize, string>> = {
  small: 'Small',
  standard: 'Standard',
  large: 'Large',
};

const NAME_ERROR = 'Use 1 to 48 letters, digits, spaces, dots, dashes or underscores.';
const NAME_TAKEN_ERROR = 'A snapshot already has that name.';
const LIMIT_ERROR = 'You keep as many snapshots as your plan includes. Delete one first.';
const SAVE_FAILED_ERROR = 'Unable to save the snapshot.';
const RENAME_FAILED_ERROR = 'Unable to rename that snapshot.';
const DELETE_FAILED_ERROR = 'Unable to delete that snapshot.';

/** Decimal gigabytes, as storage is sold: one decimal under 100, none above. */
export function formatGigabytes(bytes: number): string {
  const gigabytes = bytes / 1e9;
  const whole = Number.isInteger(gigabytes) || gigabytes >= 100;
  return `${whole ? Math.round(gigabytes) : gigabytes.toFixed(1)} GB`;
}

function tooLargeError(bytes: number, allowedBytes: number): string {
  return `This snapshot needs ${formatGigabytes(bytes)}; ${formatGigabytes(allowedBytes)} is left. Delete a snapshot to make room.`;
}

function todayName(box: string): string {
  const day = new Date().toISOString().slice(0, 10);
  return `${box}-${day}`.slice(0, 48);
}

interface Props {
  readonly source: BoxSnapshotsSource;
}

/**
 * Snapshots of the account's boxes: what the plan includes, saving one, and
 * the ones kept. Read when the tab first opens and on every return to Settings.
 */
const BoxSettings: Component<Props> = (props) => {
  const snapshots = createBoxSnapshots(() => props.source);
  const shown = useViewShown();
  createEffect(shown, (now, before) => {
    if (now && before === false) snapshots.refresh();
  });
  const [rowError, setRowError] = createSignal('');

  return (
    <Errored
      fallback={
        <p class="text-[12.5px] leading-[1.55] text-meta">
          Snapshots are unavailable. Merkur will show them when the connection returns.
        </p>
      }
    >
      <Loading fallback={<div class="pref-group h-[148px]" aria-hidden="true" />}>
        <section class="flex flex-col gap-[10px]">
          <div class="flex items-baseline justify-between gap-2">
            <h2 class="eyebrow">Snapshots</h2>
            <span class="font-mono text-[12px] tabular-nums text-meta">
              <Allowance allowance={snapshots.list().allowance} />
            </span>
          </div>
          <SaveSnapshotForm
            boxes={snapshots.list().boxes}
            onSave={(deviceId, name) => snapshots.save(deviceId, name)}
          />
        </section>

        <section class="flex flex-col gap-[10px]">
          <Show
            when={snapshots.list().snapshots.length > 0}
            fallback={
              <p class="text-[12.5px] leading-[1.55] text-meta">
                No snapshots yet. A snapshot keeps a box's disk as it is, so a new box can start
                from it.
              </p>
            }
          >
            <MessageSlot
              id="box-snapshots-description"
              errorId="box-snapshots-error"
              attempt={0}
              error={rowError()}
              reserve={[RENAME_FAILED_ERROR, DELETE_FAILED_ERROR]}
              class="text-[12.5px] leading-[1.55] text-meta"
            >
              New boxes from a snapshot start signed out of Claude Code, Codex and GitHub.
            </MessageSlot>
            <div class="pref-group">
              <For each={snapshots.list().snapshots}>
                {(snapshot) => (
                  <SnapshotRow
                    snapshot={snapshot}
                    onRename={async (name) => {
                      setRowError('');
                      if (!(await snapshots.rename(snapshot.id, name))) {
                        setRowError(RENAME_FAILED_ERROR);
                      }
                    }}
                    onRemove={async () => {
                      setRowError('');
                      if (!(await snapshots.remove(snapshot.id))) {
                        setRowError(DELETE_FAILED_ERROR);
                      }
                    }}
                  />
                )}
              </For>
            </div>
          </Show>
        </section>
      </Loading>
    </Errored>
  );
};

const Allowance: Component<{ readonly allowance: BoxSnapshotsAllowance }> = (props) => (
  <Show
    when={props.allowance.count !== null && props.allowance.bytes !== null}
    fallback={<>{props.allowance.usedCount} kept</>}
  >
    {props.allowance.usedCount} of {props.allowance.count} ·{' '}
    {formatGigabytes(props.allowance.usedBytes)} of {formatGigabytes(props.allowance.bytes ?? 0)}
  </Show>
);

type BoxSnapshotsAllowance = ReturnType<ReturnType<typeof createBoxSnapshots>['list']>['allowance'];

const SaveSnapshotForm: Component<{
  readonly boxes: readonly { readonly deviceId: string; readonly name: string }[];
  onSave(deviceId: string, name: string): ReturnType<ReturnType<typeof createBoxSnapshots>['save']>;
}> = (props) => {
  let boxEl: HTMLSelectElement | undefined;
  let nameEl!: HTMLInputElement;
  const save = createSubmission(async (deviceId: string, name: string) => {
    const outcome = await props.onSave(deviceId, name);
    if (outcome === null) return refused(SAVE_FAILED_ERROR);
    switch (outcome.kind) {
      case 'saved':
        return DONE;
      case 'too-large':
        return refused(tooLargeError(outcome.bytes, outcome.allowedBytes));
      case 'name-taken':
        return refused(NAME_TAKEN_ERROR);
      case 'limit':
        return refused(LIMIT_ERROR);
    }
  });
  const pending = save.pending;
  const error = (): string => save.failure() ?? '';
  const nameInvalid = (): boolean => error() === NAME_ERROR || error() === NAME_TAKEN_ERROR;
  const chosenBox = (): string => boxEl?.value ?? props.boxes[0]?.deviceId ?? '';

  function submit(event: SubmitEvent): void {
    event.preventDefault();
    if (pending()) return;
    const name = nameEl.value.trim();
    if (!SNAPSHOT_NAME.test(name)) {
      save.refuse(NAME_ERROR);
      nameEl.focus();
      return;
    }
    void save.submit(chosenBox(), name).then((answer) => {
      if (answer.kind === 'done') nameEl.value = '';
    });
  }

  return (
    <Show
      when={props.boxes.length > 0}
      fallback={
        <p class="text-[12.5px] leading-[1.55] text-meta">Create a box to save snapshots of it.</p>
      }
    >
      <form class="pref-group flex flex-col gap-3 px-4 py-[14px]" onSubmit={submit}>
        <MessageSlot
          id="save-snapshot-description"
          errorId="save-snapshot-error"
          attempt={save.attempt()}
          error={error()}
          reserve={[NAME_ERROR, NAME_TAKEN_ERROR, LIMIT_ERROR, SAVE_FAILED_ERROR]}
          class="text-[12.5px] leading-[1.55] text-meta"
        >
          Saves a box's disk as it is now. The box keeps running.
        </MessageSlot>
        <Show when={props.boxes.length > 1}>
          <label class="field-label">
            <span class="field-cap">Box</span>
            <select ref={boxEl} class="field" aria-disabled={ariaBool(pending())}>
              <For each={props.boxes}>
                {(box) => <option value={box.deviceId}>{box.name}</option>}
              </For>
            </select>
          </label>
        </Show>
        <label class="field-label">
          <span class="field-cap">Snapshot name</span>
          <input
            ref={(element) => {
              nameEl = element;
              element.placeholder = todayName(props.boxes[0]?.name ?? 'box');
            }}
            readonly={pending()}
            aria-disabled={ariaBool(pending())}
            aria-invalid={nameInvalid() ? 'true' : undefined}
            aria-describedby={nameInvalid() ? 'save-snapshot-error' : undefined}
            autocomplete="off"
            class="field"
            maxlength={48}
          />
        </label>
        <div class="flex justify-end">
          <button
            type="submit"
            class="btn-primary"
            aria-disabled={ariaBool(pending())}
            aria-busy={ariaBool(pending())}
          >
            <BusyLabel
              busy={pending()}
              idle="Save snapshot"
              pending="Saving…"
              spinnerClass="h-3 w-3"
              onFill
            />
          </button>
        </div>
      </form>
    </Show>
  );
};

const SnapshotRow: Component<{
  readonly snapshot: BoxSnapshot;
  onRename(name: string): void;
  onRemove(): void;
}> = (props) => {
  const [editing, setEditing] = createSignal(false);
  let inputEl!: HTMLInputElement;

  function submit(event: SubmitEvent): void {
    event.preventDefault();
    const name = inputEl.value.trim();
    if (!SNAPSHOT_NAME.test(name)) {
      inputEl.focus();
      return;
    }
    setEditing(false);
    if (name !== props.snapshot.name) props.onRename(name);
  }

  const day = (): string =>
    new Date(props.snapshot.createdAt).toLocaleDateString(undefined, {
      day: 'numeric',
      month: 'short',
    });

  return (
    <div class="pref-row items-start">
      <div class="min-w-0 flex-1">
        <Show
          when={editing()}
          fallback={
            <p
              ref={truncatedTooltip(() => props.snapshot.name)}
              class="truncate text-[14px] font-medium leading-5 text-ink"
            >
              {props.snapshot.name}
            </p>
          }
        >
          <form onSubmit={submit} class="flex gap-2">
            <input
              ref={(element) => {
                inputEl = element;
                element.value = props.snapshot.name;
                queueMicrotask(() => element.select());
              }}
              aria-label={`New name for ${props.snapshot.name}`}
              class="field h-8 flex-1"
              maxlength={48}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.stopPropagation();
                  setEditing(false);
                }
              }}
            />
            <button type="submit" class="btn-ghost btn-sm">
              Save
            </button>
          </form>
        </Show>
        <p class="pt-[2px] font-mono text-[11.5px] tabular-nums text-meta">
          {formatGigabytes(props.snapshot.bytes)} · {SIZE_LABEL[props.snapshot.size]} ·{' '}
          {props.snapshot.sourceBox} · {day()}
        </p>
        <Show when={!props.snapshot.stored}>
          <p class="text-[11.5px] leading-[1.5] text-meta">Copying off the host…</p>
        </Show>
      </div>
      <div class="flex shrink-0 items-center gap-2">
        <Show when={!editing()}>
          <button type="button" class="btn-ghost btn-sm" onClick={() => setEditing(true)}>
            Rename
          </button>
        </Show>
        <HoldButton
          class="btn-danger btn-sm"
          label={`Hold to delete ${props.snapshot.name}`}
          onConfirm={() => props.onRemove()}
        >
          Hold to delete
        </HoldButton>
      </div>
    </div>
  );
};

export default BoxSettings;
