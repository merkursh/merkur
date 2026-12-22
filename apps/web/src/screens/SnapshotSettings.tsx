import type { BoxSize, BoxSnapshot } from '@merkur/shared/api-schema';
import { type Component, createSignal, Errored, For, flush, Loading, Show } from 'solid-js';

import type { BoxSnapshots } from '../app/box-snapshots';
import type { SnapshotStart } from '../app/navigation';
import HoldButton from '../components/HoldButton';
import MessageSlot from '../components/MessageSlot';
import RowChevron from '../components/RowChevron';
import { SkeletonRow, SkeletonSection } from '../components/SettingsSkeleton';
import { truncatedTooltip } from '../components/truncated';
import { ariaBool } from '../lib/aria';
import { LOCALE } from '../lib/locale';
import { DONE, refused } from '../lib/submission';

/** The name rule the server enforces: letters, digits, spaces, `.`, `_`, `-`; no edge spaces. */
const SNAPSHOT_NAME = /^[A-Za-z0-9._-](?:[A-Za-z0-9 ._-]{0,46}[A-Za-z0-9._-])?$/;

const SIZE_LABEL: Readonly<Record<BoxSize, string>> = {
  mini: 'Mini',
  small: 'Small',
  standard: 'Standard',
  large: 'Large',
};

const NAME_TAKEN_ERROR = 'A snapshot already has that name.';
const LIMIT_ERROR = 'Snapshot limit reached. Delete one first.';
const SAVE_FAILED_ERROR = 'Unable to save the snapshot.';
const RENAME_FAILED_ERROR = 'Unable to rename that snapshot.';
const DELETE_FAILED_ERROR = 'Unable to delete that snapshot.';
/** The longest `tooLargeError` can be, so a slot reserves it. */
const TOO_LARGE_RESERVE = 'Needs 100.0 GB; 100.0 GB left. Delete a snapshot first.';

/** Every refusal a save can meet, for the slot that shows one. */
export const SAVE_ERRORS = [NAME_TAKEN_ERROR, LIMIT_ERROR, SAVE_FAILED_ERROR, TOO_LARGE_RESERVE];
const ROW_ERRORS = [RENAME_FAILED_ERROR, DELETE_FAILED_ERROR];
const ERROR_ID = 'box-snapshots-error';
const DESCRIPTION = 'A saved disk to start new boxes from, without its sign-ins.';
/** A row's way to a new box, which its skeleton draws the footprint of. */
const NEW_BOX = { class: 'btn-ghost btn-sm shrink-0', label: 'New box' } as const;
/** The allowance's skeleton: the length an Ultra pool's reads at. */
const ALLOWANCE_BONES = '2 of 8 · 18.4 GB of 50 GB';

/** Decimal gigabytes, as storage is sold: one decimal under 100, none above. */
export function formatGigabytes(bytes: number): string {
  const gigabytes = bytes / 1e9;
  const whole = Number.isInteger(gigabytes) || gigabytes >= 100;
  return `${whole ? Math.round(gigabytes) : gigabytes.toFixed(1)} GB`;
}

function tooLargeError(bytes: number, allowedBytes: number): string {
  return `Needs ${formatGigabytes(bytes)}; ${formatGigabytes(allowedBytes)} left. Delete a snapshot first.`;
}

/**
 * A snapshot saved now from `box`: the box and the minute, in local time,
 * which the server's name rule takes and a list sorts by. A second save in
 * the same minute is refused as a name already taken.
 */
export function snapshotNameNow(box: string, now = new Date()): string {
  const two = (value: number): string => String(value).padStart(2, '0');
  const stamp = `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())} ${two(now.getHours())}.${two(now.getMinutes())}`;
  return `${box.slice(0, 47 - stamp.length)} ${stamp}`;
}

type SaveOutcome = Awaited<ReturnType<BoxSnapshots['save']>>;

/** What a save's outcome says: done, or the refusal in words. */
export function saveAnswer(outcome: SaveOutcome) {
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

type Allowance = ReturnType<BoxSnapshots['list']>['allowance'];

/** Snapshots kept against what the pools allow: `2 of 6 · 18.4 GB of 50 GB`. */
export function allowanceText(allowance: Allowance): string {
  if (allowance.count === null || allowance.bytes === null) return `${allowance.usedCount} kept`;
  return `${allowance.usedCount} of ${allowance.count} · ${formatGigabytes(allowance.usedBytes)} of ${formatGigabytes(allowance.bytes)}`;
}

interface Props {
  readonly snapshots: BoxSnapshots;
  /** Opens New box starting from a snapshot. */
  onNewBox(snapshot: SnapshotStart): void;
}

/**
 * Settings → Boxes, its Snapshots sheet: what the pools allow and every
 * snapshot kept, each started as a new box, or renamed or deleted in place. A
 * box saves one from its own panel.
 */
const SnapshotSettings: Component<Props> = (props) => {
  const [error, setError] = createSignal('');
  const [attempt, setAttempt] = createSignal(0);
  const fail = (message: string) => {
    setError(message);
    setAttempt((count) => count + 1);
  };

  return (
    <Errored
      fallback={
        <p class="text-[12.5px] leading-[1.55] text-meta">
          Snapshots are unavailable. Merkur will show them when the connection returns.
        </p>
      }
    >
      <Loading
        fallback={
          <SkeletonSection label="Loading snapshots">
            <div class="flex items-baseline justify-between gap-3">
              <MessageSlot
                error=""
                reserve={ROW_ERRORS}
                class="min-w-0 flex-1 text-[12.5px] leading-[1.55] text-meta"
              >
                {DESCRIPTION}
              </MessageSlot>
              <span class="shrink-0 font-mono text-[11.5px] tabular-nums">
                <span class="bone-text-sub">{ALLOWANCE_BONES}</span>
              </span>
            </div>
            <div class="pref-group">
              <SkeletonRow mono class="gap-1" control={NEW_BOX} chevron="button" />
              <SkeletonRow mono class="gap-1" control={NEW_BOX} chevron="button" dim />
            </div>
          </SkeletonSection>
        }
      >
        <section class="flex flex-col gap-[10px]">
          <div class="flex items-baseline justify-between gap-3">
            <MessageSlot
              id="box-snapshots-description"
              errorId={ERROR_ID}
              attempt={attempt()}
              error={error()}
              reserve={ROW_ERRORS}
              class="min-w-0 flex-1 text-[12.5px] leading-[1.55] text-meta"
            >
              {DESCRIPTION}
            </MessageSlot>
            <span class="shrink-0 font-mono text-[11.5px] tabular-nums text-meta">
              {allowanceText(props.snapshots.list().allowance)}
            </span>
          </div>
          <Show
            when={props.snapshots.list().snapshots.length > 0}
            fallback={
              <p class="text-[12.5px] leading-[1.55] text-meta">
                None kept yet. Save one from a box with Save now.
              </p>
            }
          >
            <div class="pref-group">
              <For each={props.snapshots.list().snapshots}>
                {(snapshot) => (
                  <SnapshotRow
                    snapshot={snapshot}
                    onNewBox={() => props.onNewBox(snapshot)}
                    onRename={async (name) => {
                      setError('');
                      if (!(await props.snapshots.rename(snapshot.id, name))) {
                        fail(RENAME_FAILED_ERROR);
                      }
                    }}
                    onRemove={async () => {
                      setError('');
                      if (!(await props.snapshots.remove(snapshot.id))) {
                        fail(DELETE_FAILED_ERROR);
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

const SnapshotRow: Component<{
  readonly snapshot: BoxSnapshot;
  onNewBox(): void;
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
    new Date(at).toLocaleDateString(LOCALE, { day: 'numeric', month: 'short' });
  /** When a snapshot kept only for a data transfer is deleted. */
  const removal = (): string => {
    const { expiresAt } = props.snapshot;
    return expiresAt === null ? '' : ` · removed ${shortDay(expiresAt)}`;
  };
  const captionId = (): string => `box-snapshot-${props.snapshot.id}-caption`;
  const caption = (): string =>
    props.snapshot.stored
      ? `${formatGigabytes(props.snapshot.bytes)} · ${SIZE_LABEL[props.snapshot.size]} · ${props.snapshot.sourceBox} · ${shortDay(props.snapshot.createdAt)}${removal()}`
      : `Copying off the host… · ${props.snapshot.sourceBox}`;

  return (
    <Show
      when={editing()}
      fallback={
        <div class="pref-row gap-1">
          <span class="min-w-0 flex-1">
            <span ref={truncatedTooltip(() => props.snapshot.name)} class="pref-name truncate">
              {props.snapshot.name}
            </span>
            <span
              id={captionId()}
              ref={truncatedTooltip(caption)}
              class="pref-sub truncate font-mono text-[11.5px] tabular-nums"
            >
              {caption()}
            </span>
          </span>
          {/* A snapshot still copying off its host cannot start a box yet; its caption says so. */}
          <button
            type="button"
            class={NEW_BOX.class}
            aria-label={`New box from ${props.snapshot.name}`}
            aria-disabled={ariaBool(!props.snapshot.stored)}
            aria-describedby={props.snapshot.stored ? undefined : captionId()}
            onClick={() => {
              if (props.snapshot.stored) props.onNewBox();
            }}
          >
            {NEW_BOX.label}
          </button>
          <button
            ref={rowEl}
            type="button"
            class="btn-icon border-transparent"
            aria-label={`Rename or delete ${props.snapshot.name}`}
            onClick={() => setEditing(true)}
          >
            <RowChevron />
          </button>
        </div>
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

export default SnapshotSettings;
