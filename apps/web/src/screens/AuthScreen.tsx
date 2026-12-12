import type { SessionFeature } from '@merkur/shared/api-schema';
import type { JSX } from '@solidjs/web';
import { animate } from 'motion';
import { type Component, createEffect, onSettled, Show } from 'solid-js';

import { warmAccountOpaque } from '../auth/account-opaque';
import BusyLabel from '../components/BusyLabel';
import MailedCodeForm, {
  AUTH_FEEDBACK_ID,
  AuthFeedbackSlot,
  feedbackTargets,
} from '../components/MailedCodeForm';
import MerkurOrb from '../components/MerkurOrb';
import type { AuthFeedback } from '../hooks/createAuth';
import { ariaBool } from '../lib/aria';
import { SUPPORTED_BROWSERS_URL } from '../lib/browser-support';
import { NAV_SPRING, springTransition } from '../lib/motion';

interface Props {
  pending: boolean;
  /** A sign-up's code is being mailed again. */
  resending: boolean;
  feedback: AuthFeedback;
  /** What the account is named by; null when the server could not be asked. */
  identity: 'username' | 'email' | null;
  /** Set while a sign-up waits for the code mailed to this address. */
  codeAddress: string | null;
  /**
   * What this browser lacks of a session's needs. The card enters only once
   * it is known (`createAuth`), so the line it adds never moves the form.
   */
  missing: readonly SessionFeature[] | null;
  /** The screen is on: read what the form needs to ask for, if boot could not. */
  onShown: () => void;
  onSubmit: JSX.EventHandler<HTMLFormElement, SubmitEvent>;
  onCodeSubmit: JSX.EventHandler<HTMLFormElement, SubmitEvent>;
  onCodeResend: () => void;
  onCodeCancel: () => void;
  /** Leave for the password reset page, with whatever address is typed. */
  onResetOpen: (address: string) => void;
}

/** The name field's caption; before the server has said which, it says both. */
function nameLabel(identity: Props['identity']): string {
  if (identity === 'email') return 'Email';
  if (identity === 'username') return 'Username';
  return 'Email or username';
}

/**
 * Sign in: the mark, the name, two fields, one primary action.
 *
 * The orb and the wordmark are the whole identity of this screen; there is no
 * line of prose explaining what signing in leads to. The wordmark is the one
 * place the serif appears, and the button is the one control in the app that
 * glows at rest: this is the front door, and the front door gets the light.
 * Enter submits because this is a real form; the submit button turns busy and
 * answers no second press until the first has been answered.
 *
 * The orb and the wordmark carry `vt-orb` and `vt-wordmark`, the shared
 * elements of the sign-in entrance and the sign-out exit: once the session
 * exists, `PhaseHost` carries both from here to their slots in the machine
 * list header rather than fading one pair out and another in, and when it
 * ends they come back the same way.
 *
 * The card enters only once the server has said what an account is named by,
 * so its first frame has both fields. When it could not be asked, the fields
 * stay where they are, read-only, and Continue asks again.
 *
 * On a server that names accounts by email, a new address is not an account
 * until the code mailed to it comes back: the same card then asks for that
 * code instead of the password. The field an error is about takes focus; an
 * error no field can fix leaves focus where it was.
 *
 * Such a server also resets a forgotten password, on a page of its own:
 * `PasswordResetScreen`, which this one only links to.
 */
const AuthScreen: Component<Props> = (props) => {
  let sectionEl!: HTMLElement;
  let usernameEl: HTMLInputElement | undefined;
  let passwordEl: HTMLInputElement | undefined;
  let submitEl: HTMLButtonElement | undefined;

  const locked = () => props.pending || props.identity === null;
  const usernameInvalid = () => feedbackTargets(props.feedback, 'username');
  const passwordInvalid = () => feedbackTargets(props.feedback, 'password');

  // Where focus lands when the form appears: on arrival, back from the code
  // step, or once a failed policy read has been answered. The name field, or
  // the password when the name is already there; before the fields can be
  // used, the button that asks the server again.
  createEffect(
    () => [props.identity, props.codeAddress] as const,
    ([identity, codeAddress]) => {
      // The code step focuses its own field.
      if (codeAddress !== null) return;
      if (identity === null) {
        submitEl?.focus();
        return;
      }
      (usernameEl?.value ? passwordEl : usernameEl)?.focus();
    },
  );

  // Created after the effect above, so an error that also returns the card to
  // its fields (an expired sign-up code) has the last word on focus. Both run
  // after the DOM has taken the same flush, `readonly` included.
  createEffect(
    () => props.feedback,
    (feedback) => {
      if (props.codeAddress !== null) return;
      const field = feedbackTargets(feedback, 'username')
        ? usernameEl
        : feedbackTargets(feedback, 'password')
          ? passwordEl
          : undefined;
      field?.focus();
      field?.select();
    },
  );

  onSettled(() => {
    // OPAQUE is loaded on demand so its inlined WASM stays out of the boot
    // bundle. Start that load now: the password is still being typed, so the
    // fetch costs nothing by the time submit needs it.
    warmAccountOpaque();
    props.onShown();

    // Transform only. The phase layer owns the fade for the whole surface, and
    // a nested opacity animation multiplies with it into something slower than
    // either was written to be — so the card rises against a fade it inherits.
    const sectionAnimation = animate(sectionEl, { y: [8, 0] }, springTransition(NAV_SPRING));

    return () => sectionAnimation.stop();
  });

  return (
    <section
      ref={sectionEl}
      id="auth-screen"
      class="slab flex w-full max-w-[400px] flex-col items-center gap-[14px] px-7 pb-7 pt-8 text-center"
      aria-labelledby="auth-heading"
      aria-busy={ariaBool(props.pending)}
    >
      {/* The wordmark is the card's visible name; this is the same name in
      words a screen reader can land on. */}
      <h1 id="auth-heading" class="sr-only">
        {props.codeAddress === null ? 'Sign in to Merkur' : 'Create your Merkur account'}
      </h1>
      <MerkurOrb size={72} class="vt-orb" />
      <p class="wordmark vt-wordmark">Merkur</p>

      <Show
        when={props.codeAddress}
        fallback={
          <form
            id="auth-form"
            class="mt-[6px] flex w-full flex-col gap-[14px] text-left"
            // Every check answers in the feedback cell, in the card's words;
            // a browser bubble would pre-empt it and say something else.
            novalidate
            onSubmit={(event) => {
              // Busy is not `disabled`, so Enter still submits: the press that
              // started the request is the only one it answers.
              if (props.pending) {
                event.preventDefault();
                return;
              }
              props.onSubmit(event);
            }}
          >
            <label class="field-label" for="field-username">
              <span class="field-cap">{nameLabel(props.identity)}</span>
              <input
                ref={usernameEl}
                id="field-username"
                name="username"
                type={props.identity === 'email' ? 'email' : 'text'}
                inputmode={props.identity === 'email' ? 'email' : undefined}
                autocomplete="username"
                autocapitalize="none"
                autocorrect="off"
                spellcheck={false}
                readonly={locked()}
                aria-disabled={ariaBool(locked())}
                aria-invalid={usernameInvalid() ? 'true' : undefined}
                aria-describedby={usernameInvalid() ? AUTH_FEEDBACK_ID : undefined}
                class="field"
              />
            </label>

            {/* The way to a reset sits at the end of the field's caption line,
            where the row has room, rather than on a line of its own between the
            field and the error cell. It follows the field in the document, so
            Tab still runs from the password to it and on to Continue. */}
            <div class="relative">
              <label class="field-label" for="field-password">
                <span class="field-cap">Password</span>
                <input
                  ref={passwordEl}
                  id="field-password"
                  name="password"
                  type="password"
                  autocomplete="current-password"
                  readonly={locked()}
                  aria-disabled={ariaBool(locked())}
                  aria-invalid={passwordInvalid() ? 'true' : undefined}
                  aria-describedby={passwordInvalid() ? AUTH_FEEDBACK_ID : undefined}
                  class="field"
                />
              </label>
              <Show when={props.identity === 'email'}>
                {/* One caption line tall, at the caption's size, so the link's
                label is centred on the caption at every breakpoint; out by the
                button's own padding, so its text ends where the field does. The
                reset page asks for the address itself; what is typed goes along. */}
                <div class="absolute -right-[10px] top-0 flex h-[1lh] items-center text-[12px] frame:text-[14px]">
                  <button
                    type="button"
                    class="btn-quiet btn-sm"
                    aria-disabled={ariaBool(props.pending)}
                    onClick={() => {
                      if (!props.pending) props.onResetOpen(usernameEl?.value.trim() ?? '');
                    }}
                  >
                    Forgot password?
                  </button>
                </div>
              </Show>
            </div>

            <AuthFeedbackSlot feedback={props.feedback} />

            {/* Busy while the request is in flight, and deliberately drawn at its
            own pressed colour rather than dimmed: the button has not become
            unavailable, it is busy doing the thing it was pressed for. It keeps
            focus, so a keyboard user is still on it when the answer lands. */}
            <button
              ref={submitEl}
              type="submit"
              aria-busy={ariaBool(props.pending)}
              aria-disabled={ariaBool(props.pending)}
              class={['btn-primary btn-lg w-full shadow-glow', { 'bg-accentdn': props.pending }]}
            >
              <BusyLabel
                busy={props.pending}
                idle="Continue"
                pending="Continuing…"
                spinnerClass="h-3.5 w-3.5"
                onFill
              />
            </button>
            {/* Continue creates the account when the name is new, so the
            agreement sits under it rather than behind a checkbox. The
            pages are documents of their own; a new tab keeps the form. */}
            <p class="text-center text-[12px] leading-[1.5] text-meta">
              By continuing you accept the{' '}
              <a class="text-body underline" href="/terms" target="_blank" rel="noopener">
                Terms of Service
              </a>{' '}
              and confirm you have read the{' '}
              <a class="text-body underline" href="/privacy" target="_blank" rel="noopener">
                Privacy Policy
              </a>
              .
            </p>
            {/* Who operates the service, one step from the first screen. Alone
            on its line, so its press area grows to 44px without touching
            another link's. */}
            <p class="text-center text-[12px] leading-[1.5] text-meta">
              <a
                class="relative text-body underline after:(content-empty absolute inset-x-0 top-1/2 h-11 -translate-y-1/2)"
                href="https://merkur.sh/contact"
                target="_blank"
                rel="noopener"
              >
                Contact / Impressum
              </a>
            </p>
            {/* The one thing this browser cannot do, said before an account
            exists: everything else here works in it. Last on the card, under
            what every visitor reads, and the app records that it was shown. */}
            <Show when={(props.missing?.length ?? 0) > 0}>
              <p
                id="auth-browser-notice"
                class="text-center text-[12px] leading-[1.5] text-meta text-balance"
              >
                This browser can't open terminal sessions. You can still create an account and link
                machines, then connect from the Merkur terminal app or a{' '}
                <a
                  class="text-body underline"
                  href={SUPPORTED_BROWSERS_URL}
                  target="_blank"
                  rel="noopener"
                >
                  supported browser
                </a>
                .
              </p>
            </Show>
          </form>
        }
      >
        {(address) => (
          <MailedCodeForm
            id="auth-code-form"
            fieldId="field-code"
            submitLabel="Create account"
            pendingLabel="Creating account…"
            cancelLabel="Use a different email"
            pending={props.pending}
            resending={props.resending}
            feedback={props.feedback}
            onSubmit={props.onCodeSubmit}
            onResend={props.onCodeResend}
            onCancel={props.onCodeCancel}
          >
            We sent a six-digit code to <span class="text-ink">{address()}</span>. Enter it to
            create your account; it expires in 10 minutes.
          </MailedCodeForm>
        )}
      </Show>
    </section>
  );
};

export default AuthScreen;
