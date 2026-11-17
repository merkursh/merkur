import type { JSX } from '@solidjs/web';
import { type Component, createEffect, onSettled, Show } from 'solid-js';

import type { AuthErrorTarget, AuthFeedback } from '../hooks/createAuth';
import { ariaBool } from '../lib/aria';
import BusyLabel from './BusyLabel';

interface Props {
  readonly id: string;
  readonly fieldId: string;
  readonly submitLabel: string;
  readonly pendingLabel: string;
  readonly cancelLabel: string;
  readonly pending: boolean;
  /** A new code is on its way; only "Send a new code" is busy. */
  readonly resending: boolean;
  readonly feedback: AuthFeedback;
  /** The sentence that says what was mailed and what entering it does. */
  readonly children: JSX.Element;
  onSubmit: JSX.EventHandler<HTMLFormElement, SubmitEvent>;
  onResend: () => void;
  onCancel: () => void;
}

const CODE_LENGTH = 6;

/**
 * The id of the auth cards' error line. The field an error is about points
 * `aria-describedby` here and sets `aria-invalid` only while that error shows,
 * so tabbing back to it reads the error, not only the alert that fired once.
 */
export const AUTH_FEEDBACK_ID = 'auth-feedback';

/** Whether the feedback showing is an error about this field. */
export function feedbackTargets(feedback: AuthFeedback, field: AuthErrorTarget): boolean {
  return feedback.tone === 'error' && feedback.message.length > 0 && feedback.target === field;
}

/**
 * The auth cards' one feedback cell, directly above the primary button: next
 * to the field an error is about and to the control that will answer it.
 *
 * Two lines are reserved from the first frame (every message is written to fit
 * them), so an error arriving moves nothing — not the button the pointer is
 * on, not the centred card around it. The error and a notice share the cell,
 * and each has its own live region, mounted before anything is written to it.
 * The alert is created anew for every error, so the same one raised twice is
 * announced twice.
 */
export const AuthFeedbackSlot: Component<{ readonly feedback: AuthFeedback }> = (props) => {
  const error = () => (props.feedback.tone === 'error' ? props.feedback.message : '');
  return (
    <div class="swap min-h-[2lh] text-[12.5px] leading-[1.55]">
      <Show when={props.feedback} keyed>
        <p id={AUTH_FEEDBACK_ID} class="text-badink" role="alert" data-on={error().length > 0}>
          {error()}
        </p>
      </Show>
      <p class="text-body" role="status" data-on={error().length === 0}>
        {props.feedback.tone === 'notice' ? props.feedback.message : ''}
      </p>
    </div>
  );
};

/**
 * A card while it waits for a six-digit code from a mailbox: a sign-up's, or
 * a password reset's. The field takes focus when the form appears and again,
 * selected, whenever an answer about the code comes back wrong.
 *
 * The field keeps digits only, so a code pasted with a space or a line break
 * around it is the code rather than a truncated string. The sixth digit is the
 * submission: a complete code is the whole of what the form asks for, and on a
 * phone it arrives in one autofilled event with nothing left to type.
 *
 * "Send a new code" is busy on its own while it works; the primary button
 * keeps its label and only refuses a press, because the code it would check
 * may be the one being replaced.
 */
const MailedCodeForm: Component<Props> = (props) => {
  let formEl!: HTMLFormElement;
  let codeEl!: HTMLInputElement;
  // The code as it stood before the latest input event, so only a change that
  // completes a new code submits — not a seventh keystroke the filter drops,
  // nor the same rejected code pasted back over itself.
  let previous = '';
  const blocked = () => props.pending || props.resending;
  const codeInvalid = () => feedbackTargets(props.feedback, 'code');
  onSettled(() => codeEl.focus());
  createEffect(
    () => props.feedback,
    (feedback) => {
      // Runs after the DOM has taken the same flush's `readonly`, so the
      // field is editable again by the time it is focused.
      if (!feedbackTargets(feedback, 'code')) return;
      codeEl.focus();
      codeEl.select();
    },
  );

  function onInput(event: InputEvent & { currentTarget: HTMLInputElement }): void {
    const field = event.currentTarget;
    const digits = field.value.replace(/\D/g, '').slice(0, CODE_LENGTH);
    if (digits !== field.value) field.value = digits;
    const completed = digits.length === CODE_LENGTH && digits !== previous;
    previous = digits;
    if (completed && !blocked()) formEl.requestSubmit();
  }

  return (
    <form
      ref={formEl}
      id={props.id}
      class="mt-[6px] flex w-full flex-col gap-[14px] text-left"
      novalidate
      onSubmit={(event) => {
        if (blocked()) {
          event.preventDefault();
          return;
        }
        props.onSubmit(event);
      }}
    >
      <p class="text-[13px] leading-[1.55] text-body">{props.children}</p>
      <label class="field-label" for={props.fieldId}>
        <span class="field-cap">Code</span>
        <input
          ref={codeEl}
          id={props.fieldId}
          name="code"
          type="text"
          inputmode="numeric"
          autocomplete="one-time-code"
          spellcheck={false}
          readonly={props.pending}
          aria-disabled={ariaBool(props.pending)}
          aria-invalid={codeInvalid() ? 'true' : undefined}
          aria-describedby={codeInvalid() ? AUTH_FEEDBACK_ID : undefined}
          onInput={onInput}
          class="field tracking-[0.3em]"
        />
      </label>
      <AuthFeedbackSlot feedback={props.feedback} />
      <button
        type="submit"
        aria-busy={ariaBool(props.pending)}
        aria-disabled={ariaBool(blocked())}
        class={['btn-primary btn-lg w-full shadow-glow', { 'bg-accentdn': props.pending }]}
      >
        <BusyLabel
          busy={props.pending}
          idle={props.submitLabel}
          pending={props.pendingLabel}
          spinnerClass="h-3.5 w-3.5"
          onFill
        />
      </button>
      <div class="flex justify-between gap-2">
        <button
          type="button"
          class="btn-quiet btn-sm"
          aria-busy={ariaBool(props.resending)}
          aria-disabled={ariaBool(blocked())}
          onClick={() => {
            if (!blocked()) props.onResend();
          }}
        >
          <BusyLabel
            busy={props.resending}
            idle="Send a new code"
            pending="Sending…"
            spinnerClass="h-3 w-3"
          />
        </button>
        <button
          type="button"
          class="btn-quiet btn-sm"
          aria-disabled={ariaBool(blocked())}
          onClick={() => {
            if (!blocked()) props.onCancel();
          }}
        >
          {props.cancelLabel}
        </button>
      </div>
    </form>
  );
};

export default MailedCodeForm;
