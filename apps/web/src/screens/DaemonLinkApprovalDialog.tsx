import {
  action,
  type Component,
  createEffect,
  createMemo,
  createOptimistic,
  createSignal,
  Show,
} from 'solid-js';

import type { DaemonLinkApprovalOutcome } from '../auth/daemon-link-workflow';
import BusyLabel from '../components/BusyLabel';
import MessageSlot from '../components/MessageSlot';
import { OVERLAY_AUTOFOCUS_ATTRIBUTE, type OverlayControls } from '../components/overlay-controls';
import { truncatedTooltip } from '../components/truncated';
import { ariaBool } from '../lib/aria';

const DESCRIPTION_ID = 'daemon-link-approval-description';
const ERROR_ID = 'daemon-link-approval-error';

const CODE_AND_PASSWORD_REQUIRED_ERROR = 'Enter the daemon code and your Merkur password.';
const PASSWORD_REQUIRED_ERROR = 'Enter your Merkur password.';
const MACHINE_LIMIT_ERROR = 'You can link up to 3 machines. Remove one to link this machine.';
const APPROVAL_FAILED_ERROR =
  'The code or password was invalid, expired, or could not be verified.';

interface Props {
  /**
   * From a `/link#<code>` address the machine printed: the code is already
   * known, so only the password is asked for. `null` when opened from the list,
   * where the code is typed or pasted.
   */
  code: string | null;
  controls: OverlayControls;
  onApprove(code: string, password: string): Promise<DaemonLinkApprovalOutcome>;
  onPreview(code: string): Promise<{ readonly name: string; readonly platform: string } | null>;
}

type Preview =
  | { readonly k: 'loading' }
  | { readonly k: 'ready'; readonly name: string; readonly platform: string }
  | { readonly k: 'invalid' };

const LOADING: Preview = { k: 'loading' };

/** The fields an empty-field error is about, so each is marked and linked to it. */
interface Missing {
  readonly code: boolean;
  readonly password: boolean;
}

const NONE_MISSING: Missing = { code: false, password: false };

/** What each outcome leaves in the error slot. */
const OUTCOME_ERROR: Record<DaemonLinkApprovalOutcome, string> = {
  approved: '',
  machine_limit_reached: MACHINE_LIMIT_ERROR,
  failed: APPROVAL_FAILED_ERROR,
};

const DaemonLinkApprovalDialog: Component<Props> = (props) => {
  let codeInputEl: HTMLInputElement | undefined;
  let passwordInputEl: HTMLInputElement | undefined;
  let cancelEl!: HTMLButtonElement;
  /** True from the press until the approval settles; reverts by itself when it does. */
  const [pending, setPending] = createOptimistic(false);
  /** The last attempt's error, which the next attempt replaces as it settles. */
  const [failure, setFailure] = createSignal('');
  const [attempt, setAttempt] = createSignal(0);
  const [missingFields, setMissingFields] = createSignal<Missing>(NONE_MISSING);
  const error = (): string => (pending() ? '' : failure());
  const missing = (): Missing => (pending() ? NONE_MISSING : missingFields());

  /**
   * The machine a linked code names, before anything is asked for. The preview
   * is verified against the code's secret, so the name cannot be substituted.
   * A typed code has no preview, and nothing reads this for one.
   */
  const preview = createMemo<Preview>(
    async () => {
      const code = props.code;
      if (code === null) return LOADING;
      const machine = await props.onPreview(code);
      return machine === null ? { k: 'invalid' } : { k: 'ready', ...machine };
    },
    { loadingValue: LOADING },
  );

  /** A linked code whose machine has not been named yet: nothing to approve. */
  const awaitingPreview = (): boolean => props.code !== null && preview().k !== 'ready';
  const invalid = (): boolean => props.code !== null && preview().k === 'invalid';

  // An invalid link has nothing left to ask, so the password field and
  // Approve leave and Close is the one way on. The field that leaves may have
  // held focus (it is autofocused); focus moves to Close rather than the page.
  createEffect(invalid, (isInvalid) => {
    if (!isInvalid) return;
    const active = document.activeElement;
    if (
      active === null ||
      active === document.body ||
      active === cancelEl.closest('[role="dialog"]')
    ) {
      cancelEl.focus();
    }
  });

  // A dialog busy with its approval holds off being dismissed.
  createEffect(pending, (busy) => {
    props.controls.setBusy(busy);
  });

  const approve = action(function* (code: string, password: string) {
    setPending(true);
    const outcome: DaemonLinkApprovalOutcome = yield props.onApprove(code, password);
    setMissingFields(NONE_MISSING);
    setFailure(OUTCOME_ERROR[outcome]);
    setAttempt((count) => count + 1);
    return outcome === 'approved';
  });

  function submit(event: SubmitEvent): void {
    event.preventDefault();
    if (pending() || awaitingPreview() || passwordInputEl === undefined) return;
    const code = props.code ?? codeInputEl?.value.trim() ?? '';
    const password = passwordInputEl.value;
    if (code.length === 0 || password.length === 0) {
      setMissingFields({ code: code.length === 0, password: password.length === 0 });
      setFailure(props.code === null ? CODE_AND_PASSWORD_REQUIRED_ERROR : PASSWORD_REQUIRED_ERROR);
      setAttempt((count) => count + 1);
      (code.length === 0 ? codeInputEl : passwordInputEl)?.focus();
      return;
    }
    // Remove secrets from the DOM immediately. The workflow decodes the link
    // secret into owned bytes and wipes those bytes on every exit.
    if (codeInputEl !== undefined) codeInputEl.value = '';
    passwordInputEl.value = '';
    const field = codeInputEl ?? passwordInputEl;
    void approve(code, password).then((approved) => {
      if (approved) props.controls.dismiss();
      else field.focus();
    });
  }

  /** The line naming the machine: what is being checked, found, or refused. */
  const machineLine = (): string => {
    const current = preview();
    if (current.k === 'loading') return 'Checking the machine…';
    if (current.k === 'invalid') return 'This link is invalid or has expired.';
    return `${current.name} (${current.platform})`;
  };

  return (
    <form class="dialog" onSubmit={submit}>
      <div class="flex flex-col gap-[5px]">
        <h2
          id="daemon-link-approval-title"
          class="text-[16px] font-semibold leading-[1.35] tracking-[-0.018em] text-ink"
        >
          Approve a machine
        </h2>
        <MessageSlot
          id={DESCRIPTION_ID}
          errorId={ERROR_ID}
          attempt={attempt()}
          error={error()}
          reserve={[
            props.code === null ? CODE_AND_PASSWORD_REQUIRED_ERROR : PASSWORD_REQUIRED_ERROR,
            MACHINE_LIMIT_ERROR,
            APPROVAL_FAILED_ERROR,
          ]}
          class="text-[13px] leading-[1.5] text-body"
        >
          <Show
            when={props.code !== null}
            fallback="Paste the code the machine printed, then your Merkur password."
          >
            {/* Every state of the preview is one line here, and the advice
                under it holds one cell for both of its sentences, so the
                dialog is its final height from the first frame: the name
                arriving a round trip later used to grow it under the pointer.
                A long name is cut off, and offered whole while it is. Polite
                and live from the start, so the name is announced as it lands. */}
            <span
              ref={truncatedTooltip(machineLine)}
              data-link-machine
              aria-live="polite"
              class="block truncate font-medium text-ink"
            >
              {machineLine()}
            </span>
            <span class="swap">
              <span data-on={!invalid()}>
                Approve only a machine you just ran the link command on.
              </span>
              <span data-on={invalid()}>Run the link command again for a new link.</span>
            </span>
          </Show>
        </MessageSlot>
      </div>

      <Show when={props.code === null}>
        <label class="field-label">
          <span class="field-cap">Daemon code</span>
          <input
            ref={codeInputEl}
            readonly={pending()}
            aria-disabled={ariaBool(pending())}
            aria-invalid={missing().code ? 'true' : undefined}
            aria-describedby={missing().code ? ERROR_ID : undefined}
            autocomplete="off"
            autocapitalize="off"
            spellcheck={false}
            class="field font-mono"
            placeholder="claim-id.secret"
            {...{ [OVERLAY_AUTOFOCUS_ATTRIBUTE]: '' }}
          />
        </label>
      </Show>
      <Show when={!invalid()}>
        <label class="field-label">
          <span class="field-cap">Merkur password</span>
          <input
            ref={passwordInputEl}
            type="password"
            readonly={pending()}
            aria-disabled={ariaBool(pending())}
            aria-invalid={missing().password ? 'true' : undefined}
            aria-describedby={missing().password ? ERROR_ID : undefined}
            autocomplete="current-password"
            class="field"
            {...(props.code === null ? {} : { [OVERLAY_AUTOFOCUS_ATTRIBUTE]: '' })}
          />
        </label>
      </Show>

      <div class="flex justify-end gap-2">
        <button
          ref={cancelEl}
          type="button"
          // Refused while the approval runs (`dismiss` holds off a busy
          // dialog); unavailable rather than disabled.
          aria-disabled={ariaBool(pending())}
          onClick={() => props.controls.dismiss()}
          class="btn-quiet"
        >
          {invalid() ? 'Close' : 'Cancel'}
        </button>
        <Show when={!invalid()}>
          {/* Until the machine is named there is nothing to approve: the
              button stays reachable and says why, through the line that
              says what is being checked. */}
          <button
            type="submit"
            aria-busy={ariaBool(pending())}
            aria-disabled={ariaBool(pending() || awaitingPreview())}
            aria-describedby={awaitingPreview() ? DESCRIPTION_ID : undefined}
            class="btn-primary"
          >
            <BusyLabel
              busy={pending()}
              idle="Approve machine"
              pending="Verifying…"
              spinnerClass="h-3 w-3"
              onFill
            />
          </button>
        </Show>
      </div>
    </form>
  );
};

export default DaemonLinkApprovalDialog;
