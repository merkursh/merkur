import { type Component, createEffect, createMemo, createSignal, For, flush, Show } from 'solid-js';

import type { BrowserSessionRecord } from '../auth/account-api';
import HoldButton from '../components/HoldButton';
import MessageSlot from '../components/MessageSlot';
import StatusGlyph from '../components/StatusGlyph';
import { ariaBool } from '../lib/aria';

/** Shared by the control and the skeleton that reserves its footprint. */
const REVOKE_OTHERS_CLASS = 'btn-ghost btn-sm';

/** Every error the controller raises, so the slot is their height from the start. */
const SESSION_ERRORS = [
  'Unable to load browser sessions.',
  'Unable to revoke that browser session.',
  'Unable to revoke other browser sessions.',
] as const;

/** The busy key of the control that revokes every other browser at once. */
const OTHERS = '*';

/**
 * The skeleton's bones appear this long after the list began loading (the
 * `.skeleton-late` delay in the stylesheet), and once they have, they stay at
 * least `SKELETON_HOLD_MS`: an answer that lands a moment after they appear
 * would otherwise flash them.
 */
const SKELETON_DELAY_MS = 400;
const SKELETON_HOLD_MS = 200;

interface Props {
  readonly activeDelegationIds: readonly string[] | null;
  readonly error: string;
  readonly pending: boolean;
  readonly sessions: readonly BrowserSessionRecord[];
  onRevoke(delegationId: string): Promise<void>;
  onRevokeOthers(): Promise<void>;
}

/**
 * Every browser holding a delegation for this account.
 *
 * Each is named by its family and platform, captured once when the delegation
 * was issued — the browser cannot be asked later, because the record outlives
 * the request that created it. Filled circles mean a connected browser;
 * hollow circles mean inactive. This browser cannot revoke itself here
 * (logging out is what does that).
 */
const SessionSettings: Component<Props> = (props) => {
  const activeSessions = createMemo(() => new Set(props.activeDelegationIds ?? []));
  const visibleSessions = (): readonly BrowserSessionRecord[] =>
    props.sessions.filter((session) => session.revokedAt === null);
  const currentSession = (): BrowserSessionRecord | undefined =>
    visibleSessions().find((session) => session.current);
  const otherSessions = (): readonly BrowserSessionRecord[] =>
    visibleSessions().filter((session) => !session.current);

  /** The revocations confirmed and not yet answered, by delegation id or `OTHERS`. */
  const [acting, setActing] = createSignal<ReadonlySet<string>>(new Set());
  const [announcement, setAnnouncement] = createSignal('');
  let othersListEl: HTMLDivElement | undefined;
  let othersHeadingEl: HTMLHeadingElement | undefined;

  function markActing(key: string, on: boolean): void {
    setActing((current) => {
      const next = new Set(current);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  }

  /**
   * Revoking removes the row, and the hold control in it had focus. The next
   * row's control takes it, else the previous one's, else the list's heading,
   * so a keyboard carries on from where it was rather than from the top.
   */
  function refocusOthers(index: number): void {
    // Moved on already (a pointer elsewhere, a key while it ran): left alone. A
    // control now disabled for having nothing left to revoke is not "on".
    const active = document.activeElement;
    if (
      active !== null &&
      active !== document.body &&
      active.isConnected &&
      !active.matches(':disabled')
    ) {
      return;
    }
    const controls = Array.from(
      othersListEl?.querySelectorAll<HTMLButtonElement>('[data-session-row] button') ?? [],
    );
    (controls[index] ?? controls[index - 1] ?? othersHeadingEl)?.focus();
  }

  async function revokeOne(session: BrowserSessionRecord): Promise<void> {
    const name = describeClient(session);
    const index = otherSessions().findIndex((other) => other.delegationId === session.delegationId);
    markActing(session.delegationId, true);
    try {
      await props.onRevoke(session.delegationId);
    } catch {
      // The slot above says what failed; the row and its control stay.
      return;
    } finally {
      markActing(session.delegationId, false);
    }
    // The list re-read before the promise settled; let the row leave first. The
    // region empties in the same flush, so the same words twice are heard twice.
    setAnnouncement('');
    flush();
    setAnnouncement(`Revoked ${name}`);
    refocusOthers(index);
  }

  async function revokeOthers(): Promise<void> {
    markActing(OTHERS, true);
    try {
      await props.onRevokeOthers();
    } catch {
      return;
    } finally {
      markActing(OTHERS, false);
    }
    setAnnouncement('');
    flush();
    setAnnouncement('Revoked every other browser');
    refocusOthers(0);
  }

  // The skeleton's minimum hold, counted from when its bones appeared.
  const waiting = (): boolean => props.pending && visibleSessions().length === 0;
  const [holding, setHolding] = createSignal(false);
  let waitStartedAt: number | null = null;
  createEffect(waiting, (now) => {
    if (now) {
      waitStartedAt ??= performance.now();
      return;
    }
    if (waitStartedAt === null) return;
    const shownFor = performance.now() - waitStartedAt - SKELETON_DELAY_MS;
    waitStartedAt = null;
    if (shownFor <= 0 || shownFor >= SKELETON_HOLD_MS) return;
    setHolding(true);
    const timer = setTimeout(() => setHolding(false), SKELETON_HOLD_MS - shownFor);
    return () => clearTimeout(timer);
  });

  return (
    <>
      <p class="sr-only" role="status">
        {announcement()}
      </p>

      <Show when={!waiting() && !holding()} fallback={<SessionSettingsSkeleton />}>
        <Show
          when={visibleSessions().length > 0}
          fallback={
            <div class="card px-4 py-10 text-center text-[13px] text-meta">
              No browser sessions found.
            </div>
          }
        >
          <Show when={currentSession()}>
            {(session) => (
              <section class="flex flex-col gap-2" aria-labelledby="current-browser-heading">
                <h2 id="current-browser-heading" class="eyebrow">
                  Current browser
                </h2>
                <div class="pref-group">
                  <BrowserSessionRow
                    session={session()}
                    busy={false}
                    active={activeSessions().has(session().delegationId)}
                    confirmed={props.activeDelegationIds !== null}
                  />
                </div>
              </section>
            )}
          </Show>

          <section class="flex flex-col gap-2" aria-labelledby="other-browsers-heading">
            <div class="flex items-center justify-between gap-2">
              <h2
                ref={othersHeadingEl}
                id="other-browsers-heading"
                tabindex="-1"
                class="eyebrow rounded-xs focusable"
              >
                Other browsers
              </h2>
              {/* Signing every other browser out is as final as removing a
                  machine, so it asks the same way: a hold, not a click. */}
              <HoldButton
                label="Hold to revoke all other browsers"
                disabled={otherSessions().length === 0}
                busy={acting().has(OTHERS)}
                onConfirm={() => void revokeOthers()}
                class={REVOKE_OTHERS_CLASS}
              >
                Hold to revoke others
              </HoldButton>
            </div>
            <div ref={othersListEl} class="pref-group" aria-busy={ariaBool(props.pending)}>
              <Show
                when={otherSessions().length > 0}
                fallback={<div class="px-4 py-8 text-center text-[13px] text-meta">None</div>}
              >
                <For each={otherSessions()}>
                  {(session) => (
                    <BrowserSessionRow
                      session={session}
                      busy={acting().has(session.delegationId) || acting().has(OTHERS)}
                      active={activeSessions().has(session.delegationId)}
                      confirmed={props.activeDelegationIds !== null}
                      onRevoke={() => void revokeOne(session)}
                    />
                  )}
                </For>
              </Show>
            </div>
          </section>
        </Show>
      </Show>

      {/* Below the lists, the description and the error share one cell as tall as
          the longest error: a failure takes the description's place and moves
          nothing above it. */}
      <MessageSlot
        error={props.error}
        reserve={SESSION_ERRORS}
        class="shrink-0 text-[12.5px] leading-[1.5] text-meta frame:text-[14px]"
      >
        Every browser signed in to this account. Revoking one signs it out.
      </MessageSlot>
    </>
  );
};

export default SessionSettings;

/**
 * The shape of the answer, drawn before the answer arrives.
 *
 * The list used to be a single centred line of text that the real content then
 * replaced, so the panel jumped from one height to another the moment the fetch
 * landed. This is the loaded layout with its words removed — the same two
 * headings, the same `pref-group` cards, the same 52px rows — so nothing moves
 * when the sessions arrive; only the bones become text.
 *
 * Two "other" rows because that is the common case, and because guessing high
 * would make the panel shrink instead of jump.
 */
const SessionSettingsSkeleton: Component = () => (
  <>
    <section
      class="skeleton-late flex flex-col gap-2"
      role="status"
      aria-label="Loading browser sessions"
    >
      <span class="eyebrow" aria-hidden="true">
        Current browser
      </span>
      <div class="pref-group">
        <SkeletonRow />
      </div>
    </section>
    <section class="skeleton-late flex flex-col gap-2" aria-hidden="true">
      <div class="flex items-center justify-between gap-2">
        <span class="eyebrow">Other browsers</span>
        {/* The control itself, unseen, so its footprint is exactly the one the
            loaded heading row will have. */}
        <span class={`${REVOKE_OTHERS_CLASS} invisible`}>Hold to revoke others</span>
      </div>
      <div class="pref-group">
        <SkeletonRow />
        <SkeletonRow dim />
      </div>
    </section>
  </>
);

const SkeletonRow: Component<{ readonly dim?: boolean }> = (props) => (
  <div class="session-row pref-row" style={{ opacity: props.dim === true ? '0.55' : '1' }}>
    <span class="h-3.5 w-3.5 shrink-0 rounded-full bg-white/10" />
    <span class="min-w-0 flex-1">
      <span class="relative block h-[1lh] text-[14px] font-medium">
        <span class="absolute inset-y-[3px] left-0 w-[46%] rounded bg-white/9" />
      </span>
      <span class="relative mt-px block h-[1lh] text-[12px]">
        <span class="absolute inset-y-[2px] left-0 w-[68%] rounded bg-white/5" />
      </span>
    </span>
  </div>
);

const BrowserSessionRow: Component<{
  readonly session: BrowserSessionRecord;
  /** Its revocation, or the one revoking every other browser, is under way. */
  readonly busy: boolean;
  readonly confirmed: boolean;
  readonly active: boolean;
  onRevoke?(): void;
}> = (props) => (
  <div data-session-row={props.session.delegationId} class="session-row pref-row">
    <StatusGlyph
      status={props.active ? 'online' : 'offline'}
      confirmed={props.confirmed}
      label={props.confirmed ? (props.active ? 'Active' : 'Inactive') : 'Activity unconfirmed'}
    />
    <span class="min-w-0 flex-1">
      {/* Wrapped, not cut off: the name and when it was added are what someone
          reads before deciding whether to revoke, and a phone has no tooltip. */}
      <span class="pref-name [overflow-wrap:anywhere]">{describeClient(props.session)}</span>
      <span class="pref-sub font-mono text-[11.5px] [overflow-wrap:anywhere]">
        {props.confirmed ? (props.active ? 'Active' : 'Inactive') : 'Activity unconfirmed'}
        {' · '}
        {describeOrigin(props.session)}
      </span>
    </span>
    <Show when={props.onRevoke !== undefined}>
      <HoldButton
        label={`Hold to revoke ${describeClient(props.session)}`}
        holdKey="x"
        busy={props.busy}
        onConfirm={() => props.onRevoke?.()}
        class="btn-quiet btn-sm text-badink hover:(bg-badsoft text-badink)"
      >
        Hold to revoke
      </HoldButton>
    </Show>
  </div>
);

/**
 * The browser's name, as the server parsed it when the delegation was issued.
 *
 * A delegation whose issuing request carried no recognizable client — a header
 * the parser has never seen, or one stripped by a privacy extension — says so
 * rather than guessing, because a wrong name here is worse than no name: it is
 * what someone reads before deciding whether to revoke.
 */
function describeClient(session: BrowserSessionRecord): string {
  const { browser, platform } = session.client;
  if (browser === null && platform === null) return 'Unrecognized browser';
  if (browser === null) return `Browser on ${platform}`;
  if (platform === null) return browser;
  return `${browser} on ${platform}`;
}

function describeOrigin(session: BrowserSessionRecord): string {
  const installed = session.client.installed ? 'Installed app · ' : '';
  const here = session.current ? 'This browser · ' : '';
  return `${here}${installed}added ${formatTimestamp(session.issuedAt)}`;
}

/**
 * When a browser was added, to the minute. The seconds a full locale string
 * carries say nothing anyone deciding whether to revoke needs, and make the
 * row read like a log line.
 */
function formatTimestamp(value: number): string {
  return new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}
