import type { ConnectionProvider } from '@merkur/shared/api-schema';
import {
  type Component,
  createEffect,
  createSignal,
  Errored,
  For,
  type Element as JsxElement,
  Loading,
  Match,
  onSettled,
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
import { useViewShown } from '../components/view-visibility';
import { ariaBool } from '../lib/aria';
import { ABANDONED, createSubmission, DONE, refused } from '../lib/submission';

const PROBLEM_COPY: Readonly<Record<ConnectionProblem, string>> = {
  connections_need_boxes: 'Connections come with Ultra.',
  connection_not_found: 'That connection is gone. The latest is shown.',
  connection_stale: 'Changed in another browser. The latest is shown; try again.',
  connection_exists: 'That connection was already saved. Try again.',
  connection_limit:
    'This account keeps as many connections as Merkur allows. Disconnect one first.',
  connection_renewing: 'Another browser is renewing it right now. Try again in a minute.',
  connection_job_not_found: 'The sign-in ended before it finished. Try again.',
  connection_job_running: 'Another sign-in is running for this account. Finish or cancel it first.',
  connection_jobs_limit: 'Too many sign-ins today. Try again tomorrow.',
  connection_hosts_busy: 'Every sign-in slot is busy. Try again in a minute.',
  connection_job_started: 'That sign-in had already started. Try again.',
  box_host_unavailable: 'The sign-in host is not answering. Try again in a minute.',
  box_not_found: 'A box changed while this was saved. Try again.',
  secret_delivery_unauthorized: 'This browser could not sign for your boxes. Sign out and back in.',
  cli_exit: 'The sign-in stopped before it finished. Try again.',
  timeout: 'The sign-in timed out. Try again.',
  unauthorized: 'The sign-in was not approved. Try again.',
  refused: 'The sign-in was refused. Check the code and try again.',
  locked: 'Sign out and back in on this browser to open your connections.',
  unverified: 'A box did not prove its key, so nothing was sent.',
  untrusted: 'The server sent an older or incomplete copy of your secrets, so nothing was changed.',
  uncertified: "The sign-in host's key is not certified, so nothing was sent to it.",
  untrusted_link: "The sign-in host sent a page off the provider's site. It was not opened.",
  protocol: 'The sign-in host answered out of turn. Try again.',
  lease_expired: 'The renewal took too long to start, so nothing was renewed. It will try again.',
  failed: 'Unable to reach Merkur. Check your connection and try again.',
};
const CODE_ERROR = 'Paste the whole code, with no spaces in it.';
const COPY_ERROR = 'Copying is blocked here. Select the code and copy it.';
/** OpenAI no longer takes the refresh token: only a fresh sign-in brings Codex back. */
const RENEW_REFUSED = 'OpenAI refused the renewal. Sign in again with Reconnect.';
const RENEW_TAKEN = 'Another browser is renewing Codex. The latest is shown.';
const ERRORS = [...Object.values(PROBLEM_COPY), CODE_ERROR, COPY_ERROR, RENEW_REFUSED, RENEW_TAKEN];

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

/** The card's status, in words: never colour alone. */
const STANDING_LABEL: Readonly<Record<Standing, string>> = {
  connected: 'Connected',
  due: 'Renewal due',
  expired: 'Expired',
  unreadable: 'Needs reconnecting',
};

const PROVIDER_DETAIL: Readonly<Record<ConnectionProvider, string>> = {
  claude: 'Your Claude subscription, for Claude Code in every box.',
  codex: 'Your ChatGPT subscription, for Codex in every box.',
};

const DEVICE_CODE_HINT =
  "If ChatGPT refuses the code, turn on device code sign-in in ChatGPT's security settings.";

function day(at: number): string {
  return new Date(at).toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'long',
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

interface Props {
  readonly source: ConnectionsSource;
  /** Leaves for Settings → Billing. */
  onOpenBilling(): void;
}

/**
 * Settings → Connections: the AI subscriptions every box of the account runs
 * on. Signing in happens in a throwaway container on a box host, over a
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
        <Loading fallback={<div class="pref-group h-[196px]" aria-hidden="true" />}>
          <Switch>
            <Match when={!connections.view().available}>
              <ComesWithUltra onOpenBilling={props.onOpenBilling} />
            </Match>
            <Match when={connections.view().locked}>
              <p class="text-[12.5px] leading-[1.55] text-meta">{PROBLEM_COPY.locked}</p>
            </Match>
            <Match when={true}>
              <p class="text-[12.5px] leading-[1.55] text-meta">
                Sign in once and every box runs on your subscription. The sign-in happens in a
                throwaway container; what it returns is sealed in this browser, and Merkur stores
                only ciphertext.
              </p>
              <For each={CONNECTION_PROVIDERS}>
                {(provider) => (
                  <ProviderCard
                    provider={provider}
                    connections={connections}
                    onAnnounce={setAnnouncement}
                  />
                )}
              </For>
            </Match>
          </Switch>
        </Loading>
      </Errored>
    </>
  );
};

const ComesWithUltra: Component<{ onOpenBilling(): void }> = (props) => (
  <section class="flex flex-col gap-[10px]">
    <h2 class="eyebrow">Connections</h2>
    <div class="pref-group">
      <div class="pref-row items-center">
        <div class="min-w-0 flex-1">
          <p class="text-[14px] font-medium leading-5 text-ink">Comes with Ultra</p>
          <p class="text-[11.5px] leading-[1.5] text-meta">
            Connect Claude Code and Codex once, and every box runs them on your subscription.
          </p>
        </div>
        <button
          type="button"
          class="btn-ghost btn-sm shrink-0"
          onClick={() => props.onOpenBilling()}
        >
          See plans
        </button>
      </div>
    </div>
  </section>
);

/** Where a running sign-in stands, as the card shows it. */
type Step =
  | { readonly kind: 'starting' }
  | { readonly kind: 'link'; readonly url: string; readonly job: ConnectorJobControl }
  | { readonly kind: 'code'; readonly url: string; readonly job: ConnectorJobControl }
  | { readonly kind: 'device'; readonly url: string; readonly code: string }
  | { readonly kind: 'finishing' };

const ProviderCard: Component<{
  readonly provider: ConnectionProvider;
  readonly connections: Connections;
  onAnnounce(message: string): void;
}> = (props) => {
  const name = PROVIDER_NAME[props.provider];
  const summary = (): ConnectionSummary | null =>
    props.connections.view().connections[props.provider];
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
    const outcome = await props.connections.disconnect(props.provider);
    if (outcome === 'cancelled') return ABANDONED;
    if (outcome !== 'done') return refused(PROBLEM_COPY[outcome]);
    props.onAnnounce(`${name} disconnected`);
    return DONE;
  });
  /** Codex's Renew: a renewal with the refresh token it holds, now. */
  const renewCodex = createSubmission(async () => {
    const outcome = await props.connections.renewCodex();
    if (outcome === 'cancelled') return ABANDONED;
    if (outcome === 'not_due') return refused(RENEW_TAKEN);
    if (outcome === 'refused' || outcome === 'unauthorized') return refused(RENEW_REFUSED);
    if (outcome !== 'done') return refused(PROBLEM_COPY[outcome]);
    props.onAnnounce(`${name} renewed`);
    return DONE;
  });
  const error = (): string => flowError() || disconnect.failure() || renewCodex.failure() || '';
  const attempt = (): number => flowAttempt() + disconnect.attempt() + renewCodex.attempt();
  const busy = (): boolean => step() !== null || disconnect.pending() || renewCodex.pending();

  const start = async () => {
    if (busy()) return;
    setFlowError('');
    const controller = new AbortController();
    running = controller;
    setStep({ kind: 'starting' });
    const outcome: ConnectionOutcome = await props.connections.connect(
      props.provider,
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
    if (outcome === 'done') props.onAnnounce(`${name} connected`);
    else if (outcome !== 'cancelled') refuse(PROBLEM_COPY[outcome]);
  };
  const cancel = () => running?.abort();
  onSettled(() => () => running?.abort());

  const descriptionId = `connection-${props.provider}-description`;
  const errorId = `connection-${props.provider}-error`;

  return (
    <section ref={trackFocusHome} class="flex flex-col gap-[10px]" {...{ [FOCUS_HOME]: '' }}>
      <div class="flex items-baseline justify-between gap-2">
        <h2 class="eyebrow">{name}</h2>
        <span class="text-[12px] text-meta">
          {(() => {
            const connection = summary();
            return connection === null
              ? 'Not connected'
              : STANDING_LABEL[standingOf(connection, Date.now())];
          })()}
        </span>
      </div>
      <MessageSlot
        id={descriptionId}
        errorId={errorId}
        attempt={attempt()}
        error={error()}
        reserve={ERRORS}
        class="text-[12.5px] leading-[1.55] text-meta"
      >
        {PROVIDER_DETAIL[props.provider]}
      </MessageSlot>
      <div class="pref-group">
        <Switch>
          <Match when={step()}>
            {(current) => (
              <SignInStep
                provider={props.provider}
                step={current()}
                errorId={errorId}
                codeInvalid={flowError() === CODE_ERROR}
                onOpened={(link) => setStep({ kind: 'code', url: link.url, job: link.job })}
                onCode={(job, code) => {
                  setFlowError('');
                  if (!/^[!-~]{1,4096}$/.test(code.trim())) {
                    refuse(CODE_ERROR);
                    return;
                  }
                  setStep({ kind: 'finishing' });
                  void job.sendCode(code).catch(() => {
                    cancel();
                  });
                }}
                onCopyFailed={() => refuse(COPY_ERROR)}
                onCancel={cancel}
              />
            )}
          </Match>
          <Match when={summary()}>
            {(connection) => (
              <ConnectedRows
                connection={connection()}
                boxes={props.connections.view().boxes}
                busy={busy()}
                disconnecting={disconnect.pending()}
                renewing={renewCodex.pending()}
                onReconnect={() => void start()}
                onRenew={() => {
                  if (busy()) return;
                  // Claude renews by signing in again; Codex with its refresh token.
                  if (props.provider === 'claude') void start();
                  else void renewCodex.submit();
                }}
                onDisconnect={() => {
                  if (!busy()) void disconnect.submit();
                }}
              />
            )}
          </Match>
          <Match when={true}>
            {(_) => {
              const claim = createFocusClaim();
              return (
                <div class="pref-row items-center">
                  <div class="min-w-0 flex-1">
                    <p class="text-[14px] font-medium leading-5 text-ink">Not connected</p>
                    <p class="text-[11.5px] leading-[1.5] text-meta">
                      {props.provider === 'claude'
                        ? 'Sign in at claude.ai and paste back the code it shows.'
                        : 'Enter a code at ChatGPT to approve this sign-in.'}
                    </p>
                  </div>
                  <button
                    type="button"
                    class="btn-primary btn-sm shrink-0"
                    aria-busy={ariaBool(busy())}
                    aria-disabled={ariaBool(busy())}
                    aria-label={`Connect ${name}`}
                    ref={claim}
                    onClick={() => void start()}
                  >
                    Connect
                  </button>
                </div>
              );
            }}
          </Match>
        </Switch>
      </div>
    </section>
  );
};

const SignInStep: Component<{
  readonly provider: ConnectionProvider;
  readonly step: Step;
  readonly errorId: string;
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
            <div class="pref-row items-center">
              <div class="min-w-0 flex-1">
                <p class="text-[14px] font-medium leading-5 text-ink">Sign in at claude.ai</p>
                <p class="text-[11.5px] leading-[1.5] text-meta">
                  Approve the request there, then copy the code the page shows.
                </p>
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
                  Open claude.ai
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
                <span class="field-cap">Paste the code</span>
                <input
                  ref={(element) => {
                    inputEl = element;
                    claim(element);
                  }}
                  aria-invalid={props.codeInvalid ? 'true' : undefined}
                  aria-describedby={props.codeInvalid ? props.errorId : undefined}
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
                  Open claude.ai again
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
    <div class="pref-row items-center">
      <div class="min-w-0 flex-1">
        <p class="text-[14px] font-medium leading-5 text-ink">
          <BusyLabel
            busy={true}
            idle=""
            pending={props.step.kind === 'finishing' ? 'Finishing…' : 'Starting the sign-in…'}
            spinnerClass="h-3 w-3"
          />
        </p>
        <p class="text-[11.5px] leading-[1.5] text-meta">
          {props.step.kind === 'finishing'
            ? 'Sealing the sign-in and sending it to your boxes.'
            : 'A throwaway container is starting on a box host.'}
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
      <p class="text-[14px] leading-5 text-ink">
        Enter <span class="font-mono font-medium tabular-nums">{props.code}</span> at{' '}
        {hostOf(props.url)}
      </p>
      <p class="text-[11.5px] leading-[1.5] text-meta">
        Waiting for you to approve it. {DEVICE_CODE_HINT}
      </p>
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
          Open {hostOf(props.url)}
        </button>
      </div>
    </div>
  );
};

/** How the connection stands in time, and what to do about it, in words. */
function standingText(connection: ConnectionSummary, standing: Standing): string {
  const name = PROVIDER_NAME[connection.provider];
  switch (standing) {
    case 'unreadable':
      return 'This browser cannot open it. Reconnect here to keep it working.';
    case 'expired':
      return `Expired on ${day(connection.expiresAt)}. Your boxes can no longer use ${name}; renew it.`;
    case 'due':
      return connection.provider === 'claude'
        ? `Stops working on ${day(connection.expiresAt)}. Renew it before then.`
        : 'Renewal due. Merkur renews it while you have Merkur open, or renew it now.';
    case 'connected':
      return connection.provider === 'claude'
        ? `Expires on ${day(connection.expiresAt)}`
        : `Renews on ${day(connection.renewAt)}`;
  }
}

const ConnectedRows: Component<{
  readonly connection: ConnectionSummary;
  readonly boxes: number;
  readonly busy: boolean;
  readonly disconnecting: boolean;
  readonly renewing: boolean;
  onReconnect(): void;
  onRenew(): void;
  onDisconnect(): void;
}> = (props) => {
  const name = PROVIDER_NAME[props.connection.provider];
  const reasonId = `connection-${props.connection.provider}-disconnect-reason`;
  const claim = createFocusClaim();
  const standing = (): Standing => standingOf(props.connection, Date.now());
  /** Due or expired, and this browser can open it: Renew is the next step. */
  const renewable = (): boolean => standing() === 'due' || standing() === 'expired';
  /**
   * Claude's Renew is a fresh sign-in, the same as Reconnect, so it replaces
   * it; Codex's renews with the token it holds, and Reconnect stays beside it
   * for when OpenAI refuses that.
   */
  const reconnectShown = (): boolean => !renewable() || props.connection.provider === 'codex';
  return (
    <>
      <div class="pref-row items-center">
        <div class="min-w-0 flex-1">
          <p class="text-[14px] font-medium leading-5 text-ink">
            Connected since {day(props.connection.connectedAt)}
          </p>
          <p
            class={[
              'text-[11.5px] leading-[1.5] tabular-nums',
              { 'text-meta': standing() === 'connected', 'text-ink': standing() !== 'connected' },
            ]}
          >
            {standingText(props.connection, standing())}
          </p>
          <p class="text-[11.5px] leading-[1.5] tabular-nums text-meta">
            Used by every box ({props.boxes})
          </p>
        </div>
        <div class="flex shrink-0 items-center gap-2">
          {reconnectShown() && (
            <button
              type="button"
              class="btn-ghost btn-sm"
              aria-busy={ariaBool(props.busy && !props.disconnecting && !props.renewing)}
              aria-disabled={ariaBool(props.busy)}
              aria-label={`Reconnect ${name}`}
              ref={renewable() ? undefined : claim}
              onClick={() => props.onReconnect()}
            >
              Reconnect
            </button>
          )}
          {renewable() && (
            <button
              type="button"
              class="btn-primary btn-sm"
              aria-busy={ariaBool(props.renewing)}
              aria-disabled={ariaBool(props.busy)}
              aria-label={`Renew ${name}`}
              ref={claim}
              onClick={() => props.onRenew()}
            >
              <BusyLabel
                busy={props.renewing}
                idle="Renew"
                pending="Renewing"
                spinnerClass="h-3 w-3"
                onFill={true}
              />
            </button>
          )}
        </div>
      </div>
      <div class="pref-row items-center">
        <div class="min-w-0 flex-1">
          <p class="text-[14px] font-medium leading-5 text-ink">Disconnect everywhere</p>
          <p id={reasonId} class="text-[11.5px] leading-[1.5] text-meta">
            Removes the sign-in from Merkur and from every box.
          </p>
        </div>
        <HoldButton
          class="btn-danger btn-sm shrink-0"
          label={`Hold to disconnect ${name} everywhere`}
          describedBy={reasonId}
          busy={props.disconnecting}
          disabled={props.busy && !props.disconnecting}
          onConfirm={() => props.onDisconnect()}
        >
          Hold to disconnect
        </HoldButton>
      </div>
    </>
  );
};

export default ConnectionsSettings;
