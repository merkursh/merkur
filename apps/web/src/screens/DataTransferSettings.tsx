import {
  type AccountExport,
  type DataExportItem,
  RETRIEVAL_DAYS,
  TRANSITION_DAYS,
} from '@merkur/shared/api-schema';
import { type Component, createEffect, Errored, For, Show } from 'solid-js';

import type { DataRequest } from '../app/data-request';
import {
  createSecretProfiles,
  type SecretProfile,
  type SecretProfilesSource,
} from '../app/secret-profiles';
import { SkeletonLoading } from '../components/Arrival';
import BusyLabel from '../components/BusyLabel';
import HoldButton from '../components/HoldButton';
import MessageSlot from '../components/MessageSlot';
import { SkeletonRow, SkeletonSection } from '../components/SettingsSkeleton';
import { truncatedTooltip } from '../components/truncated';
import { useViewShown } from '../components/view-visibility';
import { ariaBool } from '../lib/aria';
import { LOCALE } from '../lib/locale';
import { createSubmission, DONE, refused } from '../lib/submission';
import { formatGigabytes } from './SnapshotSettings';

const DESCRIPTION =
  'Download your boxes, snapshots and account data to move them anywhere, at no extra charge. Start while your plan is active: when a plan ends, its boxes and snapshots are deleted.';
/** What starting commits to, read before the button: a transfer that closes ends the plan. */
const START_TERMS = `Your plan and boxes keep running for the transfer, which takes up to ${TRANSITION_DAYS} days. You then have ${RETRIEVAL_DAYS} more days to download. After that the files are deleted, and your plan is cancelled at the end of the month you paid for.`;
const START_FAILED = 'Unable to start the transfer. Try again.';
const NO_PLAN = 'A transfer starts only while a plan runs. This account has none.';
const EXTEND_FAILED = 'Unable to extend the transfer. Pick a later day.';
const COMPLETE_FAILED = 'Unable to finish the transfer. Try again.';
const DOWNLOAD_FAILED = 'Unable to download that. Try again.';
const ERRORS = [START_FAILED, NO_PLAN, EXTEND_FAILED, COMPLETE_FAILED, DOWNLOAD_FAILED];
const ERROR_ID = 'data-transfer-error';

const day = (at: number): string =>
  new Date(at).toLocaleDateString(LOCALE, { day: 'numeric', month: 'long', year: 'numeric' });

/** Saves `body` as `name`, as a download link would. */
function saveFile(name: string, body: Blob): void {
  const url = URL.createObjectURL(body);
  follow(url, name);
  URL.revokeObjectURL(url);
}

/** Follows a link as a download, so the browser saves rather than shows it. */
function follow(href: string, name: string): void {
  const link = document.createElement('a');
  link.href = href;
  link.download = name;
  link.click();
}

/** A profile as its export file holds it: its name and its entries, opened here. */
interface ExportedProfile {
  readonly name: string;
  readonly entries: SecretProfile['entries'];
}

/** One of the two files this screen writes, pretty-printed for whoever reads it next. */
const json = (value: AccountExport | readonly ExportedProfile[]): Blob =>
  new Blob([`${JSON.stringify(value, null, 2)}\n`], { type: 'application/json' });

/** What each export's row says while it is prepared, and once it is ready. */
const ITEM_CAPTION: Readonly<Record<DataExportItem['state'], (item: DataExportItem) => string>> = {
  preparing: () => 'Preparing…',
  retrying: () => 'Preparing, again…',
  ready: (item) => `Disk image · ${formatGigabytes(item.bytes ?? 0)}`,
};

interface Props {
  /** The account's transfer, which the account screen also reads to warn before a deletion. */
  readonly transfer: DataRequest;
  readonly secrets: SecretProfilesSource;
}

/**
 * Settings → Account, taking the account's data elsewhere (the EU Data Act's
 * switching). Before a transfer: what it gives and one button. During one:
 * until when the transition runs, then until when it can be downloaded; each
 * box and snapshot as it becomes ready; the account document; the secret
 * profiles, opened here and never by the server; the one extension, while the
 * transition runs; and the owner's word that they have everything, which ends
 * the transition and the plan and leaves the downloads open.
 */
const DataTransferSettings: Component<Props> = (props) => {
  const transfer = props.transfer;
  /** Whether the transition still runs, as of the status last read; the screen re-reads it when shown. */
  const transitionRuns = () =>
    transfer.status().retrievalEndsAt === null &&
    (transfer.status().transitionEndsAt ?? 0) > Date.now();
  const secrets = createSecretProfiles(() => props.secrets);
  const shown = useViewShown();
  createEffect(shown, (now, before) => {
    if (now && before === false) transfer.refresh();
  });

  const start = createSubmission(async () => {
    const answer = await transfer.start();
    if (answer === 'started') return DONE;
    return refused(answer === 'no_plan' ? NO_PLAN : START_FAILED);
  });
  const extend = createSubmission(async (until: number) =>
    (await transfer.extend(until)) ? DONE : refused(EXTEND_FAILED),
  );
  const complete = createSubmission(async () =>
    (await transfer.complete()) ? DONE : refused(COMPLETE_FAILED),
  );
  const download = createSubmission(async (item: DataExportItem) => {
    const url = await transfer.link(item.exportId);
    if (url === null) return refused(DOWNLOAD_FAILED);
    follow(url, `${item.name}.img.zst`);
    return DONE;
  });
  const document = createSubmission(async () => {
    const account = await transfer.accountDocument();
    if (account === null) return refused(DOWNLOAD_FAILED);
    saveFile('account.json', json(account));
    return DONE;
  });

  const error = (): string =>
    start.failure() ??
    extend.failure() ??
    complete.failure() ??
    download.failure() ??
    document.failure() ??
    '';
  const attempts = (): number =>
    start.attempt() +
    extend.attempt() +
    complete.attempt() +
    download.attempt() +
    document.attempt();

  return (
    <Errored
      fallback={<p class="text-[12.5px] leading-[1.55] text-meta">Data transfer is unavailable.</p>}
    >
      <SkeletonLoading
        fallback={
          <SkeletonSection label="Loading data transfer">
            <span class="eyebrow">Take your data elsewhere</span>
            <MessageSlot error="" reserve={ERRORS} class="pref-terms">
              {DESCRIPTION}
            </MessageSlot>
            <p class="pref-terms">{START_TERMS}</p>
            {/* Most accounts have no transfer open: its one row. */}
            <div class="pref-group">
              <SkeletonRow
                nameBones="Start a transfer"
                nameOnly
                control={{
                  class: 'btn-primary btn-sm shrink-0',
                  label: (
                    <BusyLabel
                      busy={false}
                      idle="Start"
                      pending="Starting…"
                      spinnerClass="h-3 w-3"
                    />
                  ),
                }}
              />
            </div>
          </SkeletonSection>
        }
      >
        <section class="flex flex-col gap-[10px]">
          <h2 class="eyebrow">Take your data elsewhere</h2>
          <MessageSlot
            id="data-transfer-description"
            errorId={ERROR_ID}
            attempt={attempts()}
            error={error()}
            reserve={ERRORS}
            class="pref-terms"
          >
            <Show when={transfer.status().requestedAt} fallback={DESCRIPTION}>
              Each disk image is a compressed raw disk. Unpack it with <code>zstd -d</code>. To run
              it on another hypervisor, convert it with <code>qemu-img</code>.
            </Show>
          </MessageSlot>
          <Show
            when={transfer.status().requestedAt}
            fallback={
              <>
                <p id="data-transfer-start-terms" class="pref-terms">
                  {START_TERMS}
                </p>
                <div class="pref-group">
                  <div class="pref-row">
                    <span class="pref-name min-w-0 flex-1">Start a transfer</span>
                    <button
                      type="button"
                      class="btn-primary btn-sm shrink-0"
                      aria-disabled={ariaBool(start.pending())}
                      aria-busy={ariaBool(start.pending())}
                      aria-describedby="data-transfer-start-terms"
                      onClick={() => {
                        if (!start.pending()) void start.submit();
                      }}
                    >
                      <BusyLabel
                        busy={start.pending()}
                        idle="Start"
                        pending="Starting…"
                        spinnerClass="h-3 w-3"
                        onFill
                      />
                    </button>
                  </div>
                </div>
              </>
            }
          >
            {(requestedAt) => (
              <>
                <div class="pref-group">
                  <div class="pref-row">
                    <span class="min-w-0 flex-1">
                      <span class="pref-name">Transfer started {day(requestedAt())}</span>
                      <span class="pref-terms mt-1 block">
                        <Show
                          when={transfer.status().retrievalEndsAt}
                          fallback={
                            <Show
                              when={transitionRuns()}
                              fallback={
                                <>
                                  Your files are still being prepared. Once the last one is ready,
                                  you have {RETRIEVAL_DAYS} days to download them.
                                </>
                              }
                            >
                              It runs until {day(transfer.status().transitionEndsAt ?? 0)}, or until
                              your plan ends if that is sooner. You then have at least{' '}
                              {RETRIEVAL_DAYS} more days to download your files. If your plan ends,
                              its boxes and snapshots are deleted once their files are ready.
                            </Show>
                          }
                        >
                          {(ends) => (
                            <>
                              <Show when={transfer.status().completedAt}>
                                {(completed) => <>You finished it on {day(completed())}. </>}
                              </Show>
                              Download your files by {day(ends())}. After that they are deleted
                              {transfer.status().completedAt === null
                                ? ', and your plan is cancelled at the end of the month you paid for.'
                                : '.'}
                            </>
                          )}
                        </Show>
                      </span>
                      <Show when={transfer.status().infeasibleReason}>
                        {(reason) => <span class="pref-terms mt-1 block">{reason()}</span>}
                      </Show>
                    </span>
                  </div>
                  <For each={transfer.status().items}>
                    {(item) => (
                      <div class="pref-row">
                        <span class="min-w-0 flex-1">
                          <span ref={truncatedTooltip(() => item.name)} class="pref-name truncate">
                            {item.name}
                          </span>
                          <span class="pref-sub font-mono text-[11.5px] tabular-nums">
                            {ITEM_CAPTION[item.state](item)}
                          </span>
                        </span>
                        <button
                          type="button"
                          class="btn-quiet btn-sm shrink-0"
                          aria-disabled={ariaBool(item.state !== 'ready' || download.pending())}
                          aria-busy={ariaBool(download.pending())}
                          aria-describedby="data-transfer-description"
                          onClick={() => {
                            if (item.state === 'ready' && !download.pending()) {
                              void download.submit(item);
                            }
                          }}
                        >
                          Download
                        </button>
                      </div>
                    )}
                  </For>
                  <div class="pref-row">
                    <span class="min-w-0 flex-1">
                      <span class="pref-name">Account data</span>
                      <span class="pref-sub">
                        Lists your machines, boxes, snapshots, plan and settings
                      </span>
                    </span>
                    <button
                      type="button"
                      class="btn-quiet btn-sm shrink-0"
                      aria-disabled={ariaBool(document.pending())}
                      aria-busy={ariaBool(document.pending())}
                      onClick={() => {
                        if (!document.pending()) void document.submit();
                      }}
                    >
                      Download
                    </button>
                  </div>
                  {/* Under the screen's one boundary, so the row comes with the
                      rest and pushes nothing down after it. */}
                  <Show when={!secrets.view().locked && secrets.view().profiles.length > 0}>
                    <div class="pref-row">
                      <span class="min-w-0 flex-1">
                        <span class="pref-name">Secret profiles</span>
                        <span class="pref-sub">
                          Your browser decrypts them. The file is not encrypted: keep it safe.
                        </span>
                      </span>
                      <button
                        type="button"
                        class="btn-quiet btn-sm shrink-0"
                        onClick={() =>
                          saveFile(
                            'secret-profiles.json',
                            json(
                              secrets
                                .view()
                                .profiles.map(({ name, entries }) => ({ name, entries })),
                            ),
                          )
                        }
                      >
                        Download
                      </button>
                    </div>
                  </Show>
                </div>
                <div class="pref-group">
                  <Show when={!transfer.status().transitionExtended && transitionRuns()}>
                    <form
                      class="pref-row flex-wrap gap-2"
                      onSubmit={(event) => {
                        event.preventDefault();
                        const field = event.currentTarget.elements.namedItem('until');
                        if (!(field instanceof HTMLInputElement) || extend.pending()) return;
                        const until = Date.parse(`${field.value}T23:59:59`);
                        if (!Number.isFinite(until)) return extend.refuse(EXTEND_FAILED);
                        void extend.submit(until);
                      }}
                    >
                      <label for="data-transfer-until" class="pref-name w-full">
                        Need more time? You can extend once, to:
                      </label>
                      <input
                        id="data-transfer-until"
                        name="until"
                        type="date"
                        class="field min-w-0 flex-1"
                        aria-invalid={extend.failure() === null ? undefined : 'true'}
                        aria-describedby={extend.failure() === null ? undefined : ERROR_ID}
                      />
                      <button
                        type="submit"
                        class="btn-quiet btn-sm shrink-0"
                        aria-disabled={ariaBool(extend.pending())}
                        aria-busy={ariaBool(extend.pending())}
                      >
                        <BusyLabel
                          busy={extend.pending()}
                          idle="Extend"
                          pending="Extending…"
                          spinnerClass="h-3 w-3"
                        />
                      </button>
                    </form>
                  </Show>
                  <Show when={transfer.status().completedAt === null}>
                    <div class="pref-row flex-col !items-start">
                      <span>
                        <span class="pref-name">I have everything</span>
                        <span id="data-transfer-finish-terms" class="pref-terms mt-1 block">
                          <Show
                            when={transfer.status().retrievalEndsAt}
                            fallback={
                              <>
                                This finishes the transfer now and cancels your plan at the end of
                                the month you paid for. You can still download your files for at
                                least {RETRIEVAL_DAYS} days. Then they are deleted.
                              </>
                            }
                          >
                            {(ends) => (
                              <>
                                This cancels your plan at the end of the month you paid for. You can
                                still download your files until {day(ends())}. Then they are
                                deleted.
                              </>
                            )}
                          </Show>
                        </span>
                      </span>
                      <HoldButton
                        class="btn-quiet btn-sm shrink-0 text-badink"
                        describedBy="data-transfer-finish-terms"
                        busy={complete.pending()}
                        onConfirm={() => void complete.submit()}
                      >
                        Hold to finish
                      </HoldButton>
                    </div>
                  </Show>
                </div>
              </>
            )}
          </Show>
        </section>
      </SkeletonLoading>
    </Errored>
  );
};

export default DataTransferSettings;
