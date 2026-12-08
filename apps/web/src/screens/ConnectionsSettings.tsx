import type { ConnectionProvider } from '@merkur/shared/api-schema';
import {
  type Accessor,
  type Component,
  createEffect,
  createSignal,
  Errored,
  For,
  type Element as JsxElement,
  Loading,
  Match,
  onSettled,
  Show,
  Switch,
} from 'solid-js';

import {
  CONNECTION_PROVIDERS,
  type ConnectionOutcome,
  type ConnectionProblem,
  type ConnectionSummary,
  type Connections,
  type ConnectionsSource,
  type ConnectorJobControl,
  type ConnectPrompt,
  createConnections,
  PROVIDER_NAME,
  trustedProviderUrl,
} from '../app/connections';
import BusyLabel from '../components/BusyLabel';
import HoldButton from '../components/HoldButton';
import MessageSlot from '../components/MessageSlot';
import PrefActionRow from '../components/PrefActionRow';
import { SkeletonSection } from '../components/SettingsSkeleton';
import StatusGlyph, { type MachineStatus } from '../components/StatusGlyph';
import { useViewShown } from '../components/view-visibility';
import { ariaBool } from '../lib/aria';
import { ABANDONED, createSubmission, DONE, refused } from '../lib/submission';

/**
 * Every refusal fits one line of the tab's message slot on a phone: the slot
 * is as tall as its longest message, and that height is spent above the
 * cards whether or not anything went wrong.
 */
const PROBLEM_COPY: Readonly<Record<ConnectionProblem, string>> = {
  connections_need_boxes: 'Connections come with Ultra.',
  connection_not_found: 'That connection is gone. The latest is shown.',
  connection_stale: 'Changed in another browser. Try again.',
  connection_exists: 'That connection was already saved. Try again.',
  connection_limit: 'Connection limit reached. Disconnect one first.',
  connection_renewing: 'Another browser is renewing it. Try again soon.',
  connection_job_not_found: 'The sign-in ended early. Try again.',
  connection_job_running: 'Another sign-in is running. Finish or cancel it.',
  connection_jobs_limit: 'Too many sign-ins today. Try again tomorrow.',
  connection_hosts_busy: 'Every sign-in slot is busy. Try again soon.',
  connection_job_started: 'That sign-in had already started. Try again.',
  box_host_unavailable: 'The sign-in host is not answering. Try again.',
  box_not_found: 'A box changed meanwhile. Try again.',
  secret_delivery_unauthorized: 'This browser cannot sign for your boxes. Sign in again.',
  cli_exit: 'The sign-in stopped early. Try again.',
  timeout: 'The sign-in timed out. Try again.',
  unauthorized: 'The sign-in was not approved. Try again.',
  refused: 'The sign-in was refused. Check the code and retry.',
  locked: 'Sign out and back in to open your connections.',
  unverified: 'A box did not prove its key. Nothing was sent.',
  untrusted: 'The server sent an outdated copy. Nothing changed.',
  uncertified: 'The sign-in host is not certified. Nothing was sent.',
  untrusted_link: "Blocked a link off the provider's site.",
  protocol: 'The sign-in host answered out of turn. Try again.',
  lease_expired: 'The renewal started too late. It will try again.',
  failed: 'Unable to reach Merkur. Try again.',
};
const CODE_ERROR = 'Paste the whole code, with no spaces in it.';
const COPY_ERROR = 'Copying is blocked here. Select the code instead.';
/** OpenAI no longer takes the refresh token: only a fresh sign-in brings Codex back. */
const RENEW_REFUSED = 'OpenAI refused the renewal. Reconnect to sign in.';
const RENEW_TAKEN = 'Another browser is renewing Codex.';
const ERRORS = [...Object.values(PROBLEM_COPY), CODE_ERROR, COPY_ERROR, RENEW_REFUSED, RENEW_TAKEN];
const ERROR_ID = 'connections-error';
const DESCRIPTION = 'Sign in once and every box runs on your plan.';

/**
 * Where a connection stands: working; renewal due (it still works, but needs
 * renewing soon); expired (the boxes can no longer use it); or held under a
 * key this browser does not have.
 */
type Standing = 'connected' | 'due' | 'expired' | 'unreadable';

function standingOf(connection: ConnectionSummary, now: number): Standing {
  if (!connection.readable) return 'unreadable';
  if (now >= connection.expiresAt) return 'expired';
  if (now >= connection.renewAt) return 'due';
  return 'connected';
}

/** The glyph's state in words: never colour alone. */
const STANDING_LABEL: Readonly<Record<Standing, string>> = {
  connected: 'Connected',
  due: 'Renewal due',
  expired: 'Expired',
  unreadable: 'Needs reconnecting',
};

/** Shape and hue of each standing: filled up, half-filled for attention, a cross when it stopped. */
const STANDING_GLYPH: Readonly<Record<Standing, MachineStatus>> = {
  connected: 'online',
  due: 'degraded',
  expired: 'failed',
  unreadable: 'degraded',
};

const DEVICE_CODE_HINT = "Refused? Turn on device code sign-in in ChatGPT's security settings.";

function day(at: number): string {
  return new Date(at).toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

/** Marks the card that last held focus, so only the card focus was in takes it back. */
const FOCUS_HOME = 'data-focus-home';

function trackFocusHome(card: HTMLElement): void {
  card.addEventListener('focusin', () => card.setAttribute(FOCUS_HOME, 'held'));
  card.addEventListener('focusout', (event) => {
    // A control removed from under focus leaves with no target: the card keeps it.
    const next = event.relatedTarget;
    if (next instanceof Node && !card.contains(next)) card.setAttribute(FOCUS_HOME, '');
  });
}

/**
 * A ref for the control that takes focus once its branch is in place, when
 * the control that held focus in its card was just replaced by it (focus fell
 * to the body); it never takes focus otherwise, so a card that first renders
 * leaves focus alone. Called in the branch's render scope.
 */
function createFocusClaim(): (target: HTMLElement) => void {
  let claimed: HTMLElement | null = null;
  onSettled(() => {
    const active = document.activeElement;
    const held = claimed?.closest(`[${FOCUS_HOME}]`)?.getAttribute(FOCUS_HOME) === 'held';
    if (claimed !== null && held && (active === null || active === document.body)) {
      claimed.focus();
    }
  });
  return (target) => {
    claimed = target;
  };
}

/** Opens a provider page in a tab of its own, from the press itself. */
function openProviderPage(provider: ConnectionProvider, url: string): void {
  const trusted = trustedProviderUrl(provider, url);
  if (trusted !== null) window.open(trusted, '_blank', 'noopener,noreferrer');
}

function hostOf(url: string): string {
  return new URL(url).hostname;
}

/** Where a running sign-in stands, as the card shows it. */
type Step =
  | { readonly kind: 'starting' }
  | { readonly kind: 'link'; readonly url: string; readonly job: ConnectorJobControl }
  | { readonly kind: 'code'; readonly url: string; readonly job: ConnectorJobControl }
  | { readonly kind: 'device'; readonly url: string; readonly code: string }
  | { readonly kind: 'finishing' };

/** One provider's sign-in, renewal and disconnect, and what they last refused. */
interface ProviderFlow {
  readonly provider: ConnectionProvider;
  readonly step: Accessor<Step | null>;
  readonly error: Accessor<string>;
  readonly attempt: Accessor<number>;
  readonly busy: Accessor<boolean>;
  readonly disconnecting: Accessor<boolean>;
  readonly renewing: Accessor<boolean>;
  readonly codeInvalid: Accessor<boolean>;
  start(): void;
  cancel(): void;
  renew(): void;
  disconnect(): void;
  opened(step: Extract<Step, { kind: 'link' }>): void;
  sendCode(job: ConnectorJobControl, code: string): void;
  copyFailed(): void;
}

/**
 * Made by the tab rather than by each card, so the tab's one message slot can
 * say what either provider last refused.
 */
function createProviderFlow(
  provider: ConnectionProvider,
  connections: Connections,
  onAnnounce: (message: string) => void,
): ProviderFlow {
  const name = PROVIDER_NAME[provider];
  /**
   * The running sign-in's step, or null. A sign-in waits minutes on the user
   * at the provider and shows each step the host sends as it arrives, so it is
   * plain state, not an action: an action holds every write it makes until it
   * settles, and nothing of the sign-in would show before it ended.
   */
  const [step, setStep] = createSignal<Step | null>(null);
  /** The sign-in's refusal, or a field's; counted so a repeat is announced again. */
  const [flowError, setFlowError] = createSignal('');
  const [flowAttempt, setFlowAttempt] = createSignal(0);
  /** The running sign-in's abort, which Cancel and leaving the screen pull. */
  let running: AbortController | null = null;

  const refuse = (message: string) => {
    setFlowError(message);
    setFlowAttempt((count) => count + 1);
  };

  const disconnect = createSubmission(async () => {
    const outcome = await connections.disconnect(provider);
    if (outcome === 'cancelled') return ABANDONED;
    if (outcome !== 'done') return refused(PROBLEM_COPY[outcome]);
    onAnnounce(`${name} disconnected`);
    return DONE;
  });
  /** Codex's Renew: a renewal with the refresh token it holds, now. */
  const renewCodex = createSubmission(async () => {
    const outcome = await connections.renewCodex();
    if (outcome === 'cancelled') return ABANDONED;
    if (outcome === 'not_due') return refused(RENEW_TAKEN);
    if (outcome === 'refused' || outcome === 'unauthorized') return refused(RENEW_REFUSED);
    if (outcome !== 'done') return refused(PROBLEM_COPY[outcome]);
    onAnnounce(`${name} renewed`);
    return DONE;
  });
  const busy = (): boolean => step() !== null || disconnect.pending() || renewCodex.pending();

  const start = async () => {
    if (busy()) return;
    setFlowError('');
    const controller = new AbortController();
    running = controller;
    setStep({ kind: 'starting' });
    const outcome: ConnectionOutcome = await connections.connect(
      provider,
      (prompt: ConnectPrompt, job) => {
        setStep(
          prompt.kind === 'link'
            ? { kind: 'link', url: prompt.url, job }
            : { kind: 'device', url: prompt.url, code: prompt.code },
        );
      },
      controller.signal,
    );
    running = null;
    setStep(null);
    if (outcome === 'done') onAnnounce(`${name} connected`);
    else if (outcome !== 'cancelled') refuse(PROBLEM_COPY[outcome]);
  };
  const cancel = () => running?.abort();
  onSettled(() => () => running?.abort());

  return {
    provider,
    step,
    error: () => flowError() || disconnect.failure() || renewCodex.failure() || '',
    attempt: () => flowAttempt() + disconnect.attempt() + renewCodex.attempt(),
    busy,
    disconnecting: disconnect.pending,
    renewing: renewCodex.pending,
    codeInvalid: () => flowError() === CODE_ERROR,
    start: () => void start(),
    cancel,
    renew() {
      if (busy()) return;
      // Claude renews by signing in again; Codex with its refresh token.
      if (provider === 'claude') void start();
      else void renewCodex.submit();
    },
    disconnect() {
      if (!busy()) void disconnect.submit();
    },
    opened: (link) => setStep({ kind: 'code', url: link.url, job: link.job }),
    sendCode(job, code) {
      setFlowError('');
      if (!/^[!-~]{1,4096}$/.test(code.trim())) {
        refuse(CODE_ERROR);
        return;
      }
      setStep({ kind: 'finishing' });
      void job.sendCode(code).catch(() => {
        cancel();
      });
    },
    copyFailed: () => refuse(COPY_ERROR),
  };
}

interface Props {
  readonly source: ConnectionsSource;
  /** Leaves for Settings → Billing. */
  onOpenBilling(): void;
}

/**
 * Settings → Boxes, its Subscriptions section: the AI subscriptions every box
 * of the account runs on. Signing in happens in a throwaway container on a box host, over a
 * channel only this browser and that host can read; what comes back is sealed
 * here before Merkur stores it.
 */
const ConnectionsSettings: Component<Props> = (props) => {
  const connections = createConnections(() => props.source);
  const shown = useViewShown();
  createEffect(shown, (now, before) => {
    if (now && before === false) connections.refresh();
  });
  const [announcement, setAnnouncement] = createSignal('');
  const flows = CONNECTION_PROVIDERS.map((provider) =>
    createProviderFlow(provider, connections, setAnnouncement),
  );
  const error = (): string => flows.find((flow) => flow.error() !== '')?.error() ?? '';
  const attempt = (): number => flows.reduce((sum, flow) => sum + flow.attempt(), 0);

  return (
    <>
      <p class="sr-only" role="status">
        {announcement()}
      </p>
      <Errored
        fallback={
          <p class="text-[12.5px] leading-[1.55] text-meta">
            Connections are unavailable. Merkur will show them when the connection returns.
          </p>
        }
      >
        <Loading
          fallback={
            <SkeletonSection
              title="Subscriptions"
              description={DESCRIPTION}
              rows={2}
              glyph
              control="w-[84px]"
              label="Loading connections"
            />
          }
        >
          <Switch>
            <Match when={!connections.view().available}>
              <ComesWithUltra onOpenBilling={props.onOpenBilling} />
            </Match>
            <Match when={connections.view().locked}>
              <p class="text-[12.5px] leading-[1.55] text-meta">{PROBLEM_COPY.locked}</p>
            </Match>
            <Match when={true}>
              <section class="flex flex-col gap-[10px]">
                <h2 class="eyebrow">Subscriptions</h2>
                <MessageSlot
                  id="connections-description"
                  errorId={ERROR_ID}
                  attempt={attempt()}
                  error={error()}
                  reserve={ERRORS}
                  class="text-[12.5px] leading-[1.55] text-meta"
                >
                  {DESCRIPTION}
                </MessageSlot>
                <For each={flows}>
                  {(flow) => <ProviderCard flow={flow} connections={connections} />}
                </For>
              </section>
            </Match>
          </Switch>
        </Loading>
      </Errored>
    </>
  );
};

const ComesWithUltra: Component<{ onOpenBilling(): void }> = (props) => (
  <section class="flex flex-col gap-[10px]">
    <h2 class="eyebrow">Subscriptions</h2>
    <div class="pref-group">
      <PrefActionRow
        title="Comes with Ultra"
        detail="Run Claude Code and Codex in every box on your own plan."
      >
        <button
          type="button"
          class="btn-ghost btn-sm shrink-0"
          onClick={() => props.onOpenBilling()}
        >
          See plans
        </button>
      </PrefActionRow>
    </div>
  </section>
);

/** How the connection stands in time, in a few words. */
function standingText(connection: ConnectionSummary, standing: Standing): string {
  switch (standing) {
    case 'unreadable':
      return 'Reconnect in this browser';
    case 'expired':
      return `Expired ${day(connection.expiresAt)}`;
    case 'due':
      return connection.provider === 'claude'
        ? `Renew before ${day(connection.expiresAt)}`
        : 'Renewal due';
    case 'connected':
      return connection.provider === 'claude'
        ? `Until ${day(connection.expiresAt)}`
        : `Renews ${day(connection.renewAt)}`;
  }
}

function boxesText(boxes: number): string {
  return boxes === 1 ? '1 box' : `${boxes} boxes`;
}

const ProviderCard: Component<{
  readonly flow: ProviderFlow;
  readonly connections: Connections;
}> = (props) => {
  const summary = (): ConnectionSummary | null =>
    props.connections.view().connections[props.flow.provider];

  return (
    <div ref={trackFocusHome} class="pref-group" {...{ [FOCUS_HOME]: '' }}>
      <Switch>
        <Match when={props.flow.step()}>
          {(current) => (
            <SignInStep
              provider={props.flow.provider}
              step={current()}
              codeInvalid={props.flow.codeInvalid()}
              onOpened={props.flow.opened}
              onCode={props.flow.sendCode}
              onCopyFailed={props.flow.copyFailed}
              onCancel={props.flow.cancel}
            />
          )}
        </Match>
        <Match when={summary()}>
          {(connection) => (
            <ConnectedRows
              connection={connection()}
              boxes={props.connections.view().boxes}
              flow={props.flow}
            />
          )}
        </Match>
        <Match when={true}>
          {(_) => {
            const claim = createFocusClaim();
            const name = PROVIDER_NAME[props.flow.provider];
            return (
              <div class="session-row pref-row">
                <StatusGlyph status="offline" label="Not connected" />
                <div class="min-w-0 flex-1">
                  <p class="pref-name">{name}</p>
                  <p class="pref-sub">Not connected</p>
                </div>
                <button
                  type="button"
                  class="btn-primary btn-sm shrink-0"
                  aria-busy={ariaBool(props.flow.busy())}
                  aria-disabled={ariaBool(props.flow.busy())}
                  aria-label={`Connect ${name}`}
                  ref={claim}
                  onClick={() => props.flow.start()}
                >
                  Connect
                </button>
              </div>
            );
          }}
        </Match>
      </Switch>
    </div>
  );
};

const SignInStep: Component<{
  readonly provider: ConnectionProvider;
  readonly step: Step;
  readonly codeInvalid: boolean;
  onOpened(step: Extract<Step, { kind: 'link' }>): void;
  onCode(job: ConnectorJobControl, code: string): void;
  onCopyFailed(): void;
  onCancel(): void;
}> = (props) => {
  const cancelButton = (claim?: (target: HTMLElement) => void) => (
    <button
      type="button"
      class="btn-ghost btn-sm shrink-0"
      ref={claim}
      onClick={() => props.onCancel()}
    >
      Cancel
    </button>
  );
  return (
    <Switch>
      <Match when={props.step.kind === 'link' ? props.step : undefined}>
        {(step) => {
          const claim = createFocusClaim();
          return (
            <div class="session-row pref-row">
              <StatusGlyph status="working" label="Signing in" />
              <div class="min-w-0 flex-1">
                <p class="pref-name">Sign in at claude.ai</p>
                <p class="pref-sub">Approve, then copy the code it shows</p>
              </div>
              <div class="flex shrink-0 items-center gap-2">
                {cancelButton()}
                <button
                  type="button"
                  class="btn-primary btn-sm"
                  ref={claim}
                  onClick={() => {
                    const current = step();
                    openProviderPage(props.provider, current.url);
                    props.onOpened(current);
                  }}
                >
                  Open
                </button>
              </div>
            </div>
          );
        }}
      </Match>
      <Match when={props.step.kind === 'code' ? props.step : undefined}>
        {(step) => {
          let inputEl!: HTMLInputElement;
          const claim = createFocusClaim();
          return (
            <form
              class="flex flex-col gap-3 px-4 py-[14px]"
              onSubmit={(event) => {
                event.preventDefault();
                props.onCode(step().job, inputEl.value);
              }}
            >
              <label class="field-label">
                <span class="field-cap">Code from claude.ai</span>
                <input
                  ref={(element) => {
                    inputEl = element;
                    claim(element);
                  }}
                  aria-invalid={props.codeInvalid ? 'true' : undefined}
                  aria-describedby={props.codeInvalid ? ERROR_ID : undefined}
                  autocomplete="off"
                  autocapitalize="off"
                  spellcheck={false}
                  class="field font-mono"
                  maxlength={4096}
                />
              </label>
              <div class="flex items-center justify-between gap-2">
                <button
                  type="button"
                  class="btn-ghost btn-sm"
                  onClick={() => openProviderPage(props.provider, step().url)}
                >
                  Open again
                </button>
                <div class="flex items-center gap-2">
                  {cancelButton()}
                  <button type="submit" class="btn-primary btn-sm">
                    Submit
                  </button>
                </div>
              </div>
            </form>
          );
        }}
      </Match>
      <Match when={props.step.kind === 'device' ? props.step : undefined}>
        {(step) => (
          <DeviceStep
            provider={props.provider}
            url={step().url}
            code={step().code}
            onCopyFailed={props.onCopyFailed}
            onCancel={props.onCancel}
          />
        )}
      </Match>
      <Match when={true}>{(_) => <PendingRow step={props.step} cancel={cancelButton} />}</Match>
    </Switch>
  );
};

/** A sign-in starting, or finishing once the host sent its credential. */
const PendingRow: Component<{
  readonly step: Step;
  cancel(claim: (target: HTMLElement) => void): JsxElement;
}> = (props) => {
  const claim = createFocusClaim();
  return (
    <div class="session-row pref-row">
      <StatusGlyph status="working" label="Signing in" />
      <div class="min-w-0 flex-1">
        <p class="pref-name">
          <BusyLabel
            busy={true}
            idle=""
            pending={props.step.kind === 'finishing' ? 'Finishing…' : 'Starting…'}
            spinnerClass="h-3 w-3"
          />
        </p>
        <p class="pref-sub">
          {props.step.kind === 'finishing'
            ? 'Sealing it for your boxes'
            : 'In a throwaway container'}
        </p>
      </div>
      {props.cancel(claim)}
    </div>
  );
};

const DeviceStep: Component<{
  readonly provider: ConnectionProvider;
  readonly url: string;
  readonly code: string;
  onCopyFailed(): void;
  onCancel(): void;
}> = (props) => {
  const [copied, setCopied] = createSignal(false);
  const claim = createFocusClaim();
  const copy = createSubmission(async (code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      return DONE;
    } catch {
      return refused(COPY_ERROR);
    }
  });
  return (
    <div class="flex flex-col gap-3 px-4 py-[14px]">
      <div class="flex flex-col gap-1">
        <p class="pref-sub">Enter this code at {hostOf(props.url)}</p>
        <p class="font-mono text-[22px] font-medium leading-8 tracking-[0.08em] text-ink tabular-nums">
          {props.code}
        </p>
        <p class="pref-sub">{DEVICE_CODE_HINT}</p>
      </div>
      <div class="flex items-center justify-end gap-2">
        <button type="button" class="btn-ghost btn-sm" onClick={() => props.onCancel()}>
          Cancel
        </button>
        <button
          type="button"
          class="btn-ghost btn-sm"
          aria-busy={ariaBool(copy.pending())}
          aria-disabled={ariaBool(copy.pending())}
          aria-label={`Copy the code ${props.code}`}
          onClick={() => {
            if (copy.pending()) return;
            void copy.submit(props.code).then((answer) => {
              if (answer.kind === 'done') setCopied(true);
              else props.onCopyFailed();
            });
          }}
        >
          <span class="swap-inline">
            <span data-on={!copied()}>Copy</span>
            <span data-on={copied()}>Copied</span>
          </span>
        </button>
        <button
          type="button"
          class="btn-primary btn-sm"
          ref={claim}
          onClick={() => openProviderPage(props.provider, props.url)}
        >
          Open
        </button>
      </div>
    </div>
  );
};

const ConnectedRows: Component<{
  readonly connection: ConnectionSummary;
  readonly boxes: number;
  readonly flow: ProviderFlow;
}> = (props) => {
  const name = PROVIDER_NAME[props.connection.provider];
  const reasonId = `connection-${props.connection.provider}-disconnect-reason`;
  const claim = createFocusClaim();
  const standing = (): Standing => standingOf(props.connection, Date.now());
  /** Due or expired, and this browser can open it: Renew is the next step. */
  const renewable = (): boolean => standing() === 'due' || standing() === 'expired';
  /**
   * Claude's Renew is a fresh sign-in, the same as Reconnect, so it replaces
   * it; Codex's renews with the token it holds, and Reconnect stays below it
   * for when OpenAI refuses that. One action per line keeps the status on one
   * line on a phone.
   */
  const reconnectBelow = (): boolean => renewable() && props.connection.provider === 'codex';
  const busy = (): boolean => props.flow.busy();
  const reconnectButton = (claimFocus: boolean) => (
    <button
      type="button"
      class="btn-ghost btn-sm shrink-0"
      aria-busy={ariaBool(busy() && !props.flow.disconnecting() && !props.flow.renewing())}
      aria-disabled={ariaBool(busy())}
      aria-label={`Reconnect ${name}`}
      ref={claimFocus ? claim : undefined}
      onClick={() => props.flow.start()}
    >
      Reconnect
    </button>
  );
  return (
    <>
      <div class="session-row pref-row">
        <StatusGlyph status={STANDING_GLYPH[standing()]} label={STANDING_LABEL[standing()]} />
        <div class="min-w-0 flex-1">
          <p class="pref-name">{name}</p>
          <p class={['pref-sub tabular-nums', { 'text-ink': standing() !== 'connected' }]}>
            {standingText(props.connection, standing())}
            <Show when={props.boxes > 0}> · {boxesText(props.boxes)}</Show>
          </p>
        </div>
        <div class="flex shrink-0 items-center gap-2">
          {!renewable() && reconnectButton(true)}
          {renewable() && (
            <button
              type="button"
              class="btn-primary btn-sm"
              aria-busy={ariaBool(props.flow.renewing())}
              aria-disabled={ariaBool(busy())}
              aria-label={`Renew ${name}`}
              ref={claim}
              onClick={() => props.flow.renew()}
            >
              <BusyLabel
                busy={props.flow.renewing()}
                idle="Renew"
                pending="Renewing"
                spinnerClass="h-3 w-3"
                onFill={true}
              />
            </button>
          )}
        </div>
      </div>
      <div class="session-row pref-row min-h-[44px] py-[7px]">
        <span class="w-3.5 shrink-0" aria-hidden="true" />
        <p id={reasonId} class={['pref-sub mt-0 min-w-0 flex-1', { 'sr-only': reconnectBelow() }]}>
          Signs out every box
        </p>
        <Show when={reconnectBelow()}>
          <span class="min-w-0 flex-1">{reconnectButton(false)}</span>
        </Show>
        <HoldButton
          class="btn-danger btn-sm shrink-0"
          label={`Hold to disconnect ${name} everywhere`}
          describedBy={reasonId}
          busy={props.flow.disconnecting()}
          disabled={busy() && !props.flow.disconnecting()}
          onConfirm={() => props.flow.disconnect()}
        >
          Hold to disconnect
        </HoldButton>
      </div>
    </>
  );
};

export default ConnectionsSettings;
