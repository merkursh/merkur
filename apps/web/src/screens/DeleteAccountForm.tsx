import {
  type Component,
  createSignal,
  Errored,
  Loading,
  onCleanup,
  onSettled,
  Show,
} from 'solid-js';

import { warmAccountOpaque } from '../auth/account-opaque';
import BusyLabel from '../components/BusyLabel';
import MessageSlot from '../components/MessageSlot';
import { isApiError } from '../lib/api-error';
import { ariaBool } from '../lib/aria';
import { LOCALE } from '../lib/locale';
import { revealDisclosure } from '../lib/motion';
import { ABANDONED, type Answer, createSubmission, done, refused } from '../lib/submission';

interface Props {
  readonly username: string | null;
  /** True when the sign-in that opened this session called off a scheduled erasure. */
  readonly deletionCancelled: boolean;
  /**
   * Whether a data transfer is open, which the deletion would end: an async
   * read, so the form reads it under its own boundary.
   */
  transferOpen(): boolean;
  /** Resolves with the instant the erasure falls due. */
  onDeleteAccount(password: string, signal: AbortSignal): Promise<number>;
  onLogout(): Promise<void>;
}

const FORM_ID = 'delete-account-form';
const TERMS_ID = 'delete-account-terms';

const TRANSFER_OPEN =
  'Your data transfer is still open. Deleting your account ends it, and its files are deleted too, even if you have not downloaded them.';
const TRANSFER_MAYBE_OPEN =
  'If a data transfer is open, deleting your account ends it, and its files are deleted too, even if you have not downloaded them.';

/** What deleting does to an open transfer, said before the password is asked for. */
const TransferWarning: Component<{ readonly text: string }> = (props) => (
  <p class="pref-terms m-0 !text-warn">{props.text}</p>
);

/** Why the server would not schedule the erasure, and whether the password is at fault. */
interface Refusal {
  readonly message: string;
  readonly passwordRefused: boolean;
}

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
  /** Resolves with the instant the erasure falls due. */
  const schedule = createSubmission(
    async (password: string, signal: AbortSignal): Promise<Answer<Refusal, number>> => {
      try {
        return done(await props.onDeleteAccount(password, signal));
      } catch (cause) {
        if (signal.aborted) return ABANDONED;
        return refused(refusalOf(isApiError(cause) ? cause.status : null));
      }
    },
  );
  const [open, setOpen] = createSignal(false);
  const [scheduledFor, setScheduledFor] = createSignal<number | null>(null);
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
    schedule.clear();
    setOpen(true);
  }

  function submit(event: SubmitEvent & { currentTarget: HTMLFormElement }): void {
    event.preventDefault();
    if (request !== null) return;
    const form = event.currentTarget;
    const password = new FormData(form).get('delete-account-password');
    if (typeof password !== 'string') return;
    const controller = new AbortController();
    request = controller;
    void schedule.submit(password, controller.signal).then((answer) => {
      request = null;
      if (answer.kind !== 'done') return;
      form.reset();
      setScheduledFor(answer.value);
      setOpen(false);
    });
  }

  return (
    <div class="pref-group">
      <Show
        when={scheduledFor()}
        fallback={
          <>
            <div class="pref-row !items-start">
              <span class="min-w-0 flex-1">
                <span class="pref-name">Delete account</span>
                <span class="pref-sub text-pretty">
                  <Show
                    when={props.deletionCancelled}
                    fallback="Your account, boxes and snapshots are deleted for good after 7 days. Signing in before then cancels it."
                  >
                    <span class="text-okink">
                      Signing in cancelled the deletion. Nothing was erased.
                    </span>
                  </Show>
                </span>
              </span>
              <button
                ref={toggleEl}
                type="button"
                class="btn-secondary btn-sm shrink-0"
                aria-expanded={ariaBool(open())}
                aria-controls={FORM_ID}
                onClick={toggle}
              >
                <span class="swap-inline">
                  <span class="text-badink" data-on={!open()}>
                    Delete
                  </span>
                  <span data-on={open()}>Cancel</span>
                </span>
              </button>
            </div>
            <Show when={open()}>
              <DeleteFields
                username={props.username}
                transferOpen={props.transferOpen}
                pending={schedule.pending()}
                error={schedule.failure()?.message ?? ''}
                passwordRefused={schedule.failure()?.passwordRefused === true}
                attempt={schedule.attempt()}
                onPasswordInput={() => {
                  // A corrected password is no longer the one refused.
                  if (schedule.failure()?.passwordRefused === true) schedule.clear();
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
      <span class="pref-terms">
        Your account and everything in it is deleted on{' '}
        <b class="font-medium text-ink">{formatDue(props.due)}</b>. To keep it, sign in before then.
        Every browser and machine is signed out.
      </span>
      <div class="flex pt-1">
        <button type="button" class="btn-primary" onClick={() => void props.onLogout()}>
          Sign out
        </button>
      </div>
    </div>
  );
};

/** The deadline in the reader's own time; the grace period is days, so the date carries it. */
function formatDue(due: number): string {
  return new Date(due).toLocaleString(LOCALE, {
    dateStyle: 'long',
    timeStyle: 'short',
  });
}

interface FieldsProps {
  readonly username: string | null;
  transferOpen(): boolean;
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
      class="pref-form"
      onSubmit={(event) => props.onSubmit(event)}
      aria-busy={ariaBool(props.pending)}
    >
      <input type="hidden" name="username" autocomplete="username" value={props.username ?? ''} />
      <ul id={TERMS_ID} class="pref-terms m-0 flex list-disc flex-col gap-1 pl-[18px]">
        <li>Now: every browser and machine is signed out.</li>
        <li>
          After 7 days: your account, boxes, snapshots and settings are deleted and cannot be
          recovered. A paid plan is cancelled then, and can still renew before.
        </li>
        <li>
          Later: backups expire within about five weeks. Some billing and trial records are kept
          longer; see the{' '}
          <a
            class="text-ink underline underline-offset-2"
            href="/privacy"
            target="_blank"
            rel="noopener"
          >
            Privacy Policy
          </a>
          .
        </li>
      </ul>
      {/* Deleting is the owner's instruction to erase instead of finishing the
          transfer (`auth-service.ts`), so the form says so before it asks.
          Unreadable, the warning is given as a condition. */}
      <Errored fallback={<TransferWarning text={TRANSFER_MAYBE_OPEN} />}>
        <Loading fallback={null}>
          <Show when={props.transferOpen()}>
            <TransferWarning text={TRANSFER_OPEN} />
          </Show>
        </Loading>
      </Errored>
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
          aria-describedby={TERMS_ID}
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
