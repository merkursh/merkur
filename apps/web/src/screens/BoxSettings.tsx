import type { BoxSize, BoxSnapshot } from '@merkur/shared/api-schema';
import {
  type Component,
  createEffect,
  createSignal,
  Errored,
  For,
  flush,
  Loading,
  Show,
} from 'solid-js';

import { type BoxSnapshotsSource, createBoxSnapshots } from '../app/box-snapshots';
import BusyLabel from '../components/BusyLabel';
import HoldButton from '../components/HoldButton';
import MessageSlot from '../components/MessageSlot';
import RowChevron from '../components/RowChevron';
import { SkeletonSection } from '../components/SettingsSkeleton';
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

const NAME_ERROR = 'Use 1–48 letters, digits, spaces, dots, dashes or _.';
const NAME_TAKEN_ERROR = 'A snapshot already has that name.';
const LIMIT_ERROR = 'Snapshot limit reached. Delete one first.';
const SAVE_FAILED_ERROR = 'Unable to save the snapshot.';
const RENAME_FAILED_ERROR = 'Unable to rename that snapshot.';
const DELETE_FAILED_ERROR = 'Unable to delete that snapshot.';
/** The longest `tooLargeError` can be, so the slot reserves it. */
const TOO_LARGE_RESERVE = 'Needs 100.0 GB; 100.0 GB left. Delete a snapshot first.';
const ERRORS = [
  NAME_ERROR,
  NAME_TAKEN_ERROR,
  LIMIT_ERROR,
  SAVE_FAILED_ERROR,
  RENAME_FAILED_ERROR,
  DELETE_FAILED_ERROR,
  TOO_LARGE_RESERVE,
];
const ERROR_ID = 'box-snapshots-error';
const DESCRIPTION = 'A saved disk to start new boxes from, without its sign-ins.';

/** Decimal gigabytes, as storage is sold: one decimal under 100, none above. */
export function formatGigabytes(bytes: number): string {
  const gigabytes = bytes / 1e9;
  const whole = Number.isInteger(gigabytes) || gigabytes >= 100;
  return `${whole ? Math.round(gigabytes) : gigabytes.toFixed(1)} GB`;
}

function tooLargeError(bytes: number, allowedBytes: number): string {
  return `Needs ${formatGigabytes(bytes)}; ${formatGigabytes(allowedBytes)} left. Delete a snapshot first.`;
}

function todayName(box: string): string {
  const day = new Date().toISOString().slice(0, 10);
  return `${box}-${day}`.slice(0, 48);
}

type SaveOutcome = Awaited<ReturnType<ReturnType<typeof createBoxSnapshots>['save']>>;

interface Props {
  readonly source: BoxSnapshotsSource;
}

/**
 * Settings → Boxes, its snapshots half: what the plan includes, saving one,
 * and the ones kept. Read when the tab first opens and on every return to
 * Settings.
 */
const BoxSettings: Component<Props> = (props) => {
  const snapshots = createBoxSnapshots(() => props.source);
  const shown = useViewShown();
  createEffect(shown, (now, before) => {
    if (now && before === false) snapshots.refresh();
  });
  const [rowError, setRowError] = createSignal('');
  const [rowAttempt, setRowAttempt] = createSignal(0);
  const failRow = (message: string) => {
    setRowError(message);
    setRowAttempt((count) => count + 1);
  };
  const save = createSubmission(async (deviceId: string, name: string) =>
    saveAnswer(await snapshots.save(deviceId, name)),
  );
  const error = (): string => save.failure() ?? rowError();

  return (
    <Errored
      fallback={
        <p class="text-[12.5px] leading-[1.55] text-meta">
          Snapshots are unavailable. Merkur will show them when the connection returns.
        </p>
      }
    >
      <Loading fallback={<SkeletonSection title="Snapshots" description={DESCRIPTION} rows={2} />}>
        <section class="flex flex-col gap-[10px]">
          <div class="flex items-baseline justify-between gap-2">
            <h2 class="eyebrow">Snapshots</h2>
            <span class="font-mono text-[11.5px] tabular-nums text-meta">
              <Allowance allowance={snapshots.list().allowance} />
            </span>
          </div>
          <MessageSlot
            id="box-snapshots-description"
            errorId={ERROR_ID}
            attempt={save.attempt() + rowAttempt()}
            error={error()}
            reserve={ERRORS}
            class="text-[12.5px] leading-[1.55] text-meta"
          >
            {DESCRIPTION}
          </MessageSlot>
          <Show
            when={snapshots.list().boxes.length > 0}
            fallback={
              <p class="text-[12.5px] leading-[1.55] text-meta">
                Create a box to save snapshots of it.
              </p>
            }
          >
            <SaveSnapshotForm
              boxes={snapshots.list().boxes}
              pending={save.pending()}
              nameInvalid={error() === NAME_ERROR || error() === NAME_TAKEN_ERROR}
              onInvalid={() => save.refuse(NAME_ERROR)}
              onSave={(deviceId, name) => {
                setRowError('');
                return save.submit(deviceId, name).then((answer) => answer.kind === 'done');
              }}
            />
          </Show>
          <Show when={snapshots.list().snapshots.length > 0}>
            <div class="pref-group">
              <For each={snapshots.list().snapshots}>
                {(snapshot) => (
                  <SnapshotRow
                    snapshot={snapshot}
                    onRename={async (name) => {
                      setRowError('');
                      if (!(await snapshots.rename(snapshot.id, name))) {
                        failRow(RENAME_FAILED_ERROR);
                      }
                    }}
                    onRemove={async () => {
                      setRowError('');
                      if (!(await snapshots.remove(snapshot.id))) {
                        failRow(DELETE_FAILED_ERROR);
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

function saveAnswer(outcome: SaveOutcome) {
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
}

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

/**
 * Saving a snapshot: which box (when there is a choice), its name, and Save.
 * A blank name takes the one suggested in the field, the box and today.
 */
const SaveSnapshotForm: Component<{
  readonly boxes: readonly { readonly deviceId: string; readonly name: string }[];
  readonly pending: boolean;
  readonly nameInvalid: boolean;
  onInvalid(): void;
  onSave(deviceId: string, name: string): Promise<boolean>;
}> = (props) => {
  let boxEl: HTMLSelectElement | undefined;
  let nameEl!: HTMLInputElement;
  const chosenBox = (): string => boxEl?.value ?? props.boxes[0]?.deviceId ?? '';
  const chosenName = (): string =>
    props.boxes.find((box) => box.deviceId === chosenBox())?.name ?? 'box';

  function submit(event: SubmitEvent): void {
    event.preventDefault();
    if (props.pending) return;
    const name = nameEl.value.trim() || nameEl.placeholder;
    if (!SNAPSHOT_NAME.test(name)) {
      props.onInvalid();
      nameEl.focus();
      return;
    }
    void props.onSave(chosenBox(), name).then((saved) => {
      if (saved) nameEl.value = '';
    });
  }

  return (
    <form class="pref-group" onSubmit={submit}>
      <Show when={props.boxes.length > 1}>
        <div class="pref-row">
          <label for="snapshot-box" class="pref-name min-w-0 flex-1">
            Box
          </label>
          <select
            id="snapshot-box"
            ref={boxEl}
            class="field w-[40%] max-w-[176px] shrink-0"
            aria-disabled={ariaBool(props.pending)}
            onChange={() => {
              nameEl.placeholder = todayName(chosenName());
            }}
          >
            <For each={props.boxes}>
              {(box) => <option value={box.deviceId}>{box.name}</option>}
            </For>
          </select>
        </div>
      </Show>
      <div class="pref-row gap-2">
        <input
          ref={(element) => {
            nameEl = element;
            element.placeholder = todayName(props.boxes[0]?.name ?? 'box');
          }}
          readonly={props.pending}
          aria-label="Snapshot name"
          aria-disabled={ariaBool(props.pending)}
          aria-invalid={props.nameInvalid ? 'true' : undefined}
          aria-describedby={props.nameInvalid ? ERROR_ID : undefined}
          autocomplete="off"
          class="field min-w-0 flex-1"
          maxlength={48}
        />
        <button
          type="submit"
          class="btn-primary btn-sm shrink-0"
          aria-disabled={ariaBool(props.pending)}
          aria-busy={ariaBool(props.pending)}
        >
          <BusyLabel
            busy={props.pending}
            idle="Save snapshot"
            pending="Saving…"
            spinnerClass="h-3 w-3"
            onFill
          />
        </button>
      </div>
    </form>
  );
};

const SnapshotRow: Component<{
  readonly snapshot: BoxSnapshot;
  onRename(name: string): void;
  onRemove(): void;
}> = (props) => {
  const [editing, setEditing] = createSignal(false);
  let inputEl!: HTMLInputElement;
  let rowEl: HTMLButtonElement | undefined;

  function close(): void {
    setEditing(false);
    flush();
    rowEl?.focus();
  }

  function submit(event: SubmitEvent): void {
    event.preventDefault();
    const name = inputEl.value.trim();
    if (!SNAPSHOT_NAME.test(name)) {
      inputEl.focus();
      return;
    }
    close();
    if (name !== props.snapshot.name) props.onRename(name);
  }

  const shortDay = (at: number): string =>
    new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  /** Where it is kept, when that is anything but its box host: the store, and until when. */
  const place = (): string => {
    const { place: kept, expiresAt } = props.snapshot;
    const removed = expiresAt === null ? '' : ` · removed ${shortDay(expiresAt)}`;
    return kept === 'store' ? ` · in storage${removed}` : removed;
  };
  const caption = (): string =>
    props.snapshot.stored
      ? `${formatGigabytes(props.snapshot.bytes)} · ${SIZE_LABEL[props.snapshot.size]} · ${props.snapshot.sourceBox} · ${shortDay(props.snapshot.createdAt)}${place()}`
      : `Copying off the host… · ${props.snapshot.sourceBox}`;

  return (
    <Show
      when={editing()}
      fallback={
        <button
          ref={rowEl}
          type="button"
          class="pref-row pref-press"
          aria-label={`Rename or delete ${props.snapshot.name}`}
          onClick={() => setEditing(true)}
        >
          <span class="min-w-0 flex-1">
            <span ref={truncatedTooltip(() => props.snapshot.name)} class="pref-name truncate">
              {props.snapshot.name}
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
      }
    >
      <form
        onSubmit={submit}
        class="pref-row flex-wrap gap-2"
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return;
          event.stopPropagation();
          close();
        }}
      >
        <input
          ref={(element) => {
            inputEl = element;
            element.value = props.snapshot.name;
            queueMicrotask(() => element.select());
          }}
          aria-label={`New name for ${props.snapshot.name}`}
          class="field min-w-[140px] flex-1"
          maxlength={48}
        />
        <span class="flex items-center gap-2">
          <HoldButton
            class="btn-danger btn-sm"
            label={`Hold to delete ${props.snapshot.name}`}
            onConfirm={() => props.onRemove()}
          >
            Hold to delete
          </HoldButton>
          <button type="submit" class="btn-primary btn-sm">
            Save
          </button>
        </span>
      </form>
    </Show>
  );
};

export default BoxSettings;
