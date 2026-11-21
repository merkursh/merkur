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
import BusyLabel from '../components/BusyLabel';
import MessageSlot from '../components/MessageSlot';
import { isApiError } from '../lib/api-error';
import { ariaBool } from '../lib/aria';
import { revealDisclosure } from '../lib/motion';

interface Props {
  readonly username: string | null;
  /** True when the sign-in that opened this session called off a scheduled erasure. */
  readonly deletionCancelled: boolean;
  /** Resolves with the instant the erasure falls due. */
  onDeleteAccount(password: string, signal: AbortSignal): Promise<number>;
  onLogout(): Promise<void>;
}

const FORM_ID = 'delete-account-form';

/** Why the server would not schedule the erasure, and whether the password is at fault. */
interface Refusal {
  readonly message: string;
  readonly passwordRefused: boolean;
}

type Outcome =
  | { readonly kind: 'scheduled'; readonly due: number }
  | { readonly kind: 'refused'; readonly refusal: Refusal }
  /** Closed, or left, before the answer: nothing to say. */
  | { readonly kind: 'abandoned' };

/** The refusal for an API answer's status, or for no answer at all (`null`). */
function refusalOf(status: number | null): Refusal {
  if (status === null) {
    return {
      message: 'Unable to confirm the request. Check your connection and try again.',
      passwordRefused: false,
    };
  }
  if (status === 429) {
    return { message: 'Too many attempts. Wait a moment, then try again.', passwordRefused: false };
  }
  if (status === 503) {
    return {
      message: 'Authentication is temporarily unavailable. Try again shortly.',
      passwordRefused: false,
    };
  }
  return {
    message: 'Unable to schedule the deletion. Check your password and try again.',
    passwordRefused: true,
  };
}
const ERROR_ID = 'delete-account-error';

/**
 * Erasing the account, from the account itself.
 *
 * The password is asked for because it is the only thing that can authorise
 * this: it unwraps the root key that signs the request, so no one holding a
 * session alone can destroy the account.
 *
 * Nothing is destroyed when this succeeds. The account goes dormant and the
 * erasure falls due a week later, which is what the confirmation says — the
 * way back is simply to sign in again.
 */
const DeleteAccountForm: Component<Props> = (props) => {
  const [open, setOpen] = createSignal(false);
  /** True from the press until the request settles; reverts by itself when it does. */
  const [pending, setPending] = createOptimistic(false);
  /** The last attempt's refusal, which the next attempt replaces as it settles. */
  const [failure, setFailure] = createSignal<Refusal | null>(null);
  const [attempt, setAttempt] = createSignal(0);
  const [scheduledFor, setScheduledFor] = createSignal<number | null>(null);
  const shownFailure = (): Refusal | null => (pending() ? null : failure());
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
    setOpen(true);
  }

  const schedule = action(function* (password: string, signal: AbortSignal) {
    setPending(true);
    const outcome: Outcome = yield requestDeletion(password, signal);
    if (outcome.kind === 'scheduled') {
      setScheduledFor(outcome.due);
      setOpen(false);
    }
    if (outcome.kind === 'refused') setFailure(outcome.refusal);
    setAttempt((count) => count + 1);
    return outcome.kind === 'scheduled';
  });

  async function requestDeletion(password: string, signal: AbortSignal): Promise<Outcome> {
    try {
      return { kind: 'scheduled', due: await props.onDeleteAccount(password, signal) };
    } catch (cause) {
      if (signal.aborted) return { kind: 'abandoned' };
      return { kind: 'refused', refusal: refusalOf(isApiError(cause) ? cause.status : null) };
    }
  }

  function submit(event: SubmitEvent & { currentTarget: HTMLFormElement }): void {
    event.preventDefault();
    if (request !== null) return;
    const form = event.currentTarget;
    const password = new FormData(form).get('delete-account-password');
    if (typeof password !== 'string') return;
    const controller = new AbortController();
    request = controller;
    void schedule(password, controller.signal).then((scheduled) => {
      request = null;
      if (scheduled) form.reset();
    });
  }

  return (
    <div class="pref-group shrink-0">
      <Show
        when={scheduledFor()}
        fallback={
          <>
            <div class="pref-row">
              <span class="min-w-0 flex-1">
                <span class="pref-name">Delete account</span>
                <span class="pref-sub">
                  <Show
                    when={props.deletionCancelled}
                    fallback="Erases this account, its machines, and its boxes after 7 days. Signing in before then cancels it."
                  >
                    <span class="text-okink">
                      Signing in cancelled the deletion this account had scheduled. Nothing was
                      erased.
                    </span>
                  </Show>
                </span>
              </span>
              <button
                ref={toggleEl}
                type="button"
                class="btn-quiet btn-sm shrink-0 text-badink hover:(bg-badsoft text-badink)"
                aria-expanded={ariaBool(open())}
                aria-controls={FORM_ID}
                onClick={toggle}
              >
                {open() ? 'Cancel' : 'Delete'}
              </button>
            </div>
            <Show when={open()}>
              <DeleteFields
                username={props.username}
                pending={pending()}
                error={shownFailure()?.message ?? ''}
                passwordRefused={shownFailure()?.passwordRefused === true}
                attempt={attempt()}
                onPasswordInput={() => {
                  // A corrected password is no longer the one refused.
                  if (failure()?.passwordRefused === true) setFailure(null);
                }}
                onSubmit={submit}
              />
            </Show>
          </>
        }
      >
        {(due) => <DeletionScheduled due={due()} onLogout={props.onLogout} />}
      </Show>
      {/* Mounted before the result, so writing it is heard: the panel that replaces
          the form is not a live region of its own, it takes focus. */}
      <p class="sr-only" role="status">
        {scheduledFor() === null
          ? ''
          : 'Deletion scheduled. Every browser and machine was signed out.'}
      </p>
    </div>
  );
};

export default DeleteAccountForm;

/**
 * What replaces the form once the erasure is scheduled. The form held focus and
 * is gone, so its heading takes it: a keyboard continues from here, and a
 * screen reader reads where it now is.
 */
const DeletionScheduled: Component<{ readonly due: number; onLogout(): Promise<void> }> = (
  props,
) => {
  let headingEl!: HTMLHeadingElement;
  onSettled(() => {
    headingEl.focus();
  });
  return (
    <div class="flex flex-col gap-3 px-[14px] py-[14px]">
      <h2 ref={headingEl} tabindex="-1" class="pref-name m-0 self-start rounded-xs focusable">
        Deletion scheduled
      </h2>
      <span class="pref-sub">
        This account and everything in it will be erased on{' '}
        <span class="font-mono">{formatDue(props.due)}</span>. Signing in before then cancels it.
        Every browser and machine has been signed out.
      </span>
      <div class="flex pt-1">
        <button type="button" class="btn-primary" onClick={() => void props.onLogout()}>
          Sign out
        </button>
      </div>
    </div>
  );
};

/** The deadline in the reader's own locale; the grace period is days, so the date carries it. */
function formatDue(due: number): string {
  return new Date(due).toLocaleString(undefined, {
    dateStyle: 'long',
    timeStyle: 'short',
  });
}

interface FieldsProps {
  readonly username: string | null;
  readonly pending: boolean;
  readonly error: string;
  readonly passwordRefused: boolean;
  readonly attempt: number;
  onPasswordInput(): void;
  onSubmit(event: SubmitEvent & { currentTarget: HTMLFormElement }): void;
}

/**
 * The disclosed form. Its own component so `onSettled` can put the caret in the
 * field once it is actually in the document.
 */
const DeleteFields: Component<FieldsProps> = (props) => {
  const invalid = (): boolean => props.passwordRefused && props.error.length > 0;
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
      <label class="field-label" for="delete-account-password">
        <span class="field-cap">Merkur password</span>
        <input
          ref={firstField}
          class="field"
          id="delete-account-password"
          name="delete-account-password"
          aria-invalid={invalid() ? 'true' : undefined}
          aria-describedby={invalid() ? ERROR_ID : undefined}
          onInput={() => props.onPasswordInput()}
          type="password"
          autocomplete="current-password"
          required
          readonly={props.pending}
          aria-disabled={ariaBool(props.pending)}
        />
      </label>
      {/* Beside the button, as on the password form: a refusal never moves it. */}
      <div class="flex items-start gap-3 pt-1">
        <button
          type="submit"
          class="btn-danger shrink-0"
          aria-busy={ariaBool(props.pending)}
          aria-disabled={ariaBool(props.pending)}
        >
          <BusyLabel
            busy={props.pending}
            idle="Delete this account"
            pending="Scheduling…"
            spinnerClass="h-3 w-3"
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
