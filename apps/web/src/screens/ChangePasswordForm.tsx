import {
  action,
  type Component,
  createOptimistic,
  createSignal,
  onCleanup,
  onSettled,
  Show,
} from 'solid-js';

import { warmAccountOpaque } from '../auth/account-opaque';
import { accountPasswordPolicyError } from '../auth/password-policy';
import BusyLabel from '../components/BusyLabel';
import MessageSlot from '../components/MessageSlot';
import { isApiError } from '../lib/api-error';
import { ariaBool } from '../lib/aria';
import { revealDisclosure } from '../lib/motion';

interface Props {
  readonly username: string | null;
  onChangePassword(
    currentPassword: string,
    newPassword: string,
    signal: AbortSignal,
  ): Promise<void>;
}

const FORM_ID = 'change-password-form';
const ERROR_ID = 'change-password-error';

/** The field an error is about, by its `name`; null for a refusal about the request. */
type ErrorField = 'current-password' | 'new-password' | 'confirm-password' | null;

/** What a refused change says, and the field it is about. */
interface Failure {
  readonly message: string;
  readonly field: ErrorField;
}

type Outcome =
  | { readonly kind: 'changed' }
  | { readonly kind: 'refused'; readonly failure: Failure }
  /** Cancelled, or left, before the answer: nothing to say. */
  | { readonly kind: 'abandoned' };

/** The refusal for an API answer's status, for a wrong current password, or for no answer. */
function failureOf(status: number | null, wrongPassword: boolean): Failure {
  if (wrongPassword)
    return { message: 'The current password is incorrect.', field: 'current-password' };
  if (status === 429)
    return { message: 'Too many attempts. Wait a moment, then try again.', field: null };
  if (status === 503) {
    return {
      message: 'Authentication is temporarily unavailable. Try again shortly.',
      field: null,
    };
  }
  if (status !== null) {
    return {
      message: 'Unable to change the password. Check your current password and try again.',
      field: 'current-password',
    };
  }
  return {
    message:
      'Unable to confirm the change. Check your connection; if it completed, use your new password.',
    field: null,
  };
}

/**
 * One row that discloses one form. The row's button is the disclosure and
 * stays put in both states — it reads "Change" closed and "Cancel" open — so
 * pressing it never removes the control that has focus, and closing the form
 * by any route (cancel, success) puts focus back on it.
 */
const ChangePasswordForm: Component<Props> = (props) => {
  const [open, setOpen] = createSignal(false);
  /** True from the press until the change settles; reverts by itself when it does. */
  const [pending, setPending] = createOptimistic(false);
  /** The last attempt's error, which the next attempt replaces as it settles. */
  const [failure, setFailure] = createSignal<Failure | null>(null);
  const [attempt, setAttempt] = createSignal(0);
  const [success, setSuccess] = createSignal(false);
  const shownFailure = (): Failure | null => (pending() ? null : failure());
  /** The request in flight: closing the form, or leaving the screen, abandons it. */
  let request: AbortController | null = null;
  let toggleEl!: HTMLButtonElement;
  onCleanup(() => request?.abort());

  function toggle(): void {
    if (open()) {
      request?.abort();
      setOpen(false);
      return;
    }
    warmAccountOpaque();
    setFailure(null);
    setSuccess(false);
    setOpen(true);
  }

  /** Correcting the field an error is about clears it: the error no longer describes it. */
  function fieldInput(field: Exclude<ErrorField, null>): void {
    if (failure()?.field === field) setFailure(null);
  }

  const change = action(function* (current: string, next: string, signal: AbortSignal) {
    setPending(true);
    const outcome: Outcome = yield requestChange(current, next, signal);
    if (outcome.kind === 'changed') {
      setSuccess(true);
      setOpen(false);
    }
    if (outcome.kind === 'refused') setFailure(outcome.failure);
    setAttempt((count) => count + 1);
    return outcome.kind === 'changed';
  });

  async function requestChange(
    current: string,
    next: string,
    signal: AbortSignal,
  ): Promise<Outcome> {
    try {
      await props.onChangePassword(current, next, signal);
      return { kind: 'changed' };
    } catch (cause) {
      if (signal.aborted) return { kind: 'abandoned' };
      const wrongPassword =
        !isApiError(cause) &&
        cause instanceof Error &&
        cause.message === 'The current password is incorrect.';
      return {
        kind: 'refused',
        failure: failureOf(isApiError(cause) ? cause.status : null, wrongPassword),
      };
    }
  }

  function submit(event: SubmitEvent & { currentTarget: HTMLFormElement }): void {
    event.preventDefault();
    if (request !== null) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const current = data.get('current-password');
    const next = data.get('new-password');
    if (typeof current !== 'string' || typeof next !== 'string') return;
    const policy = accountPasswordPolicyError(next);
    const validation: readonly [string, Exclude<ErrorField, null>] | null =
      policy !== null
        ? [policy, 'new-password']
        : next !== data.get('confirm-password')
          ? ['The new passwords do not match.', 'confirm-password']
          : current === next
            ? ['Choose a different new password.', 'new-password']
            : null;
    if (validation !== null) {
      setFailure({ message: validation[0], field: validation[1] });
      setAttempt((count) => count + 1);
      // The caret goes to the field to correct, which reads the error as its description.
      const field = form.elements.namedItem(validation[1]);
      if (field instanceof HTMLInputElement) field.focus();
      return;
    }
    const controller = new AbortController();
    request = controller;
    void change(current, next, controller.signal).then((changed) => {
      request = null;
      if (!changed) return;
      form.reset();
      toggleEl.focus();
    });
  }

  return (
    <div class="pref-group shrink-0">
      <div class="pref-row">
        <span class="min-w-0 flex-1">
          <span class="pref-name">Password</span>
          <span class="pref-sub" role="status">
            <Show when={success()} fallback="Changing it signs out other browsers.">
              <span class="text-okink">Changed. Other browsers were signed out.</span>
            </Show>
          </span>
        </span>
        <button
          ref={toggleEl}
          type="button"
          class="btn-quiet btn-sm shrink-0"
          aria-expanded={ariaBool(open())}
          aria-controls={FORM_ID}
          onClick={toggle}
        >
          {open() ? 'Cancel' : 'Change'}
        </button>
      </div>
      <Show when={open()}>
        <PasswordFields
          username={props.username}
          pending={pending()}
          error={shownFailure()?.message ?? ''}
          errorField={shownFailure()?.field ?? null}
          attempt={attempt()}
          onFieldInput={fieldInput}
          onSubmit={submit}
        />
      </Show>
    </div>
  );
};

export default ChangePasswordForm;

interface FieldsProps {
  readonly username: string | null;
  readonly pending: boolean;
  readonly error: string;
  readonly errorField: ErrorField;
  readonly attempt: number;
  onFieldInput(field: Exclude<ErrorField, null>): void;
  onSubmit(event: SubmitEvent & { currentTarget: HTMLFormElement }): void;
}

/**
 * The disclosed form. Its own component so `onSettled` can put the caret in
 * the first field once the form is actually in the document — a `ref` fires
 * on a detached element, where focus is a no-op.
 */
const PasswordFields: Component<FieldsProps> = (props) => {
  // Only the field the error is about is invalid, and only while it shows.
  const invalid = (field: Exclude<ErrorField, null>): boolean =>
    props.error.length > 0 && props.errorField === field;
  let formEl!: HTMLFormElement;
  let firstField!: HTMLInputElement;
  onSettled(() => {
    firstField.focus();
    const reveal = revealDisclosure(formEl);
    return () => reveal.stop();
  });

  return (
    <form
      ref={formEl}
      id={FORM_ID}
      class="relative flex flex-col gap-3 px-[14px] pb-[14px] pt-3 before:(content-empty absolute left-[14px] right-0 top-0 h-px bg-line1)"
      onSubmit={(event) => props.onSubmit(event)}
      aria-busy={ariaBool(props.pending)}
    >
      <input type="hidden" name="username" autocomplete="username" value={props.username ?? ''} />
      <label class="field-label" for="current-password">
        <span class="field-cap">Current password</span>
        <input
          ref={firstField}
          class="field"
          id="current-password"
          name="current-password"
          aria-invalid={invalid('current-password') ? 'true' : undefined}
          aria-describedby={invalid('current-password') ? ERROR_ID : undefined}
          onInput={() => props.onFieldInput('current-password')}
          type="password"
          autocomplete="current-password"
          required
          readonly={props.pending}
          aria-disabled={ariaBool(props.pending)}
        />
      </label>
      <label class="field-label" for="new-password">
        <span class="field-cap flex items-baseline justify-between gap-2">
          New password
          <span class="font-mono text-[11px] font-normal text-meta frame:text-[12px]">
            12–256 characters
          </span>
        </span>
        <input
          class="field"
          id="new-password"
          name="new-password"
          aria-invalid={invalid('new-password') ? 'true' : undefined}
          aria-describedby={invalid('new-password') ? ERROR_ID : undefined}
          onInput={() => props.onFieldInput('new-password')}
          type="password"
          autocomplete="new-password"
          required
          readonly={props.pending}
          aria-disabled={ariaBool(props.pending)}
        />
      </label>
      <label class="field-label" for="confirm-password">
        <span class="field-cap">Confirm new password</span>
        <input
          class="field"
          id="confirm-password"
          name="confirm-password"
          aria-invalid={invalid('confirm-password') ? 'true' : undefined}
          aria-describedby={invalid('confirm-password') ? ERROR_ID : undefined}
          onInput={() => props.onFieldInput('confirm-password')}
          type="password"
          autocomplete="new-password"
          required
          readonly={props.pending}
          aria-disabled={ariaBool(props.pending)}
        />
      </label>
      {/* The error stands beside the button rather than above it, so a refusal
          grows the row downward and the button stays where the pointer left it. */}
      <div class="flex items-start gap-3 pt-1">
        <button
          type="submit"
          class="btn-primary shrink-0"
          aria-busy={ariaBool(props.pending)}
          aria-disabled={ariaBool(props.pending)}
        >
          <BusyLabel
            busy={props.pending}
            idle="Save password"
            pending="Changing password…"
            spinnerClass="h-3 w-3"
            onFill
          />
        </button>
        <MessageSlot
          errorId={ERROR_ID}
          error={props.error}
          reserve={[]}
          attempt={props.attempt}
          class="min-w-0 flex-1 pt-[6px] text-[12.5px] leading-[1.5] frame:text-[14px]"
        >
          {null}
        </MessageSlot>
      </div>
    </form>
  );
};
