/**
 * The pricing section's waitlists, one for Ultra's pool and one for a Mini
 * box. Each is a button that opens a dialog, shown only once `offer.ts` has
 * marked that room sold out, and this module is fetched only then. The dialog
 * holds a form and a link to create an account, which joins the waitlist once
 * signed in (`/go/waitlist-<room>`). Each form is every state in the markup
 * (`index.html`, `.waitlist`): the address, the code the server mails it, the
 * place confirmed, and each refusal; this module flips `data-w` and
 * `data-error` and the stylesheet shows the one they name (`site.css`).
 *
 * The address goes to the app server only when the visitor presses the
 * button (`POST /api/waitlist`), which mails a six-digit code to it; the code
 * comes back (`POST /api/waitlist/confirm`) to show the address is theirs, and
 * only then is it placed on the list. Both posts are urlencoded forms, simple
 * requests the website's CORS answers without a preflight, and send no
 * cookie. The server mails the address once, when the room is back, and
 * forgets it.
 */

/** What a form is asking for: an address, the code mailed to it, or nothing more. */
type Step = 'address' | 'code' | 'done';

/** Why a post was refused, as the form's refusal lines name it (`data-e`). */
export type Refusal =
  | 'address_invalid'
  | 'code_invalid'
  | 'rate_limited'
  | 'unavailable'
  | 'failed';

const CODE = /^\d{6}$/u;

/**
 * The refusal an answer's status means, or null for the 204 that takes the
 * form a step on. A request's own fault (400) is the field the step asks for.
 */
export function refusalOf(status: number, step: 'address' | 'code'): Refusal | null {
  switch (status) {
    case 204:
      return null;
    case 400:
      return step === 'address' ? 'address_invalid' : 'code_invalid';
    case 409:
      return 'code_invalid';
    case 429:
      return 'rate_limited';
    case 503:
      return 'unavailable';
    default:
      return 'failed';
  }
}

/** A code as typed, spaces and all, or null when it cannot be one. */
export function codeOf(typed: string): string | null {
  const code = typed.replace(/\s/gu, '');
  return CODE.test(code) ? code : null;
}

/**
 * Binds every waitlist on the page: each sold-out room's button opens its
 * dialog, and each form posts to the app server at `apiOrigin`.
 */
export function startWaitlists(apiOrigin: string): void {
  for (const opener of document.querySelectorAll<HTMLButtonElement>('button.wl-open')) {
    const dialog = document.getElementById(opener.getAttribute('aria-controls') ?? '');
    if (dialog instanceof HTMLDialogElement) open(opener, dialog);
  }
  for (const form of document.querySelectorAll<HTMLFormElement>('form.waitlist')) {
    bind(form, apiOrigin);
  }
}

/**
 * The dialog opens modal, on the step its form is at, and closes on Escape,
 * its Close button or a press outside it; the browser returns focus to the
 * button that opened it.
 */
/**
 * Where an opened dialog puts focus, by the step its form is on. A selector
 * list finds what comes first in the page, so a dialog that offers the account
 * first (a Mini box's) starts on it: the address field would raise a phone's
 * keyboard over the choice.
 */
const FIRST_FOCUS = {
  address: '.wl-first .wl-account, input[name="address"]',
  code: 'input[name="code"]',
  done: '.wl-done',
} as const;

function open(opener: HTMLButtonElement, dialog: HTMLDialogElement): void {
  opener.addEventListener('click', () => {
    if (dialog.open) return;
    dialog.showModal();
    const step = dialog.querySelector<HTMLFormElement>('form.waitlist')?.dataset.w;
    const target = step === 'done' || step === 'code' ? FIRST_FOCUS[step] : FIRST_FOCUS.address;
    dialog.querySelector<HTMLElement>(target)?.focus();
  });
  dialog.querySelector('.wl-close')?.addEventListener('click', () => dialog.close());
  // A press on the backdrop lands on the dialog itself, as does one on its own
  // padding: only a press outside its box closes it.
  dialog.addEventListener('click', (event) => {
    if (event.target !== dialog) return;
    const box = dialog.getBoundingClientRect();
    const inside =
      event.clientX >= box.left &&
      event.clientX <= box.right &&
      event.clientY >= box.top &&
      event.clientY <= box.bottom;
    if (!inside) dialog.close();
  });
}

function bind(form: HTMLFormElement, apiOrigin: string): void {
  const room = form.dataset.room;
  const addressField = form.querySelector<HTMLInputElement>('input[name="address"]');
  const codeField = form.querySelector<HTMLInputElement>('input[name="code"]');
  const done = form.querySelector<HTMLElement>('.wl-done');
  const back = form.querySelector<HTMLButtonElement>('.wl-back');
  if ((room !== 'ultra' && room !== 'mini') || !addressField || !codeField || !done || !back) {
    return;
  }
  /** The address the code went to: the one the confirmation names. */
  let address = '';
  let busy = false;

  const show = (step: Step, refusal: Refusal | null): void => {
    form.dataset.w = step;
    if (refusal === null) delete form.dataset.error;
    else form.dataset.error = refusal;
    const field = step === 'code' ? codeField : addressField;
    for (const each of [addressField, codeField]) {
      if (each === field && refusal !== null) each.setAttribute('aria-invalid', 'true');
      else each.removeAttribute('aria-invalid');
    }
  };

  const setBusy = (on: boolean): void => {
    busy = on;
    for (const button of form.querySelectorAll<HTMLButtonElement>('button')) {
      if (on) {
        button.setAttribute('aria-busy', 'true');
        button.setAttribute('aria-disabled', 'true');
      } else {
        button.removeAttribute('aria-busy');
        button.removeAttribute('aria-disabled');
      }
    }
  };

  const post = async (path: string, fields: Record<string, string>): Promise<number> => {
    try {
      const response = await fetch(new URL(path, apiOrigin), {
        method: 'POST',
        body: new URLSearchParams(fields),
        credentials: 'omit',
      });
      return response.status;
    } catch {
      // The request never had an answer: the visitor's connection, not their address.
      return 0;
    }
  };

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (busy) return;
    const step = form.dataset.w === 'code' ? 'code' : 'address';
    if (step === 'address') {
      const typed = addressField.value.trim();
      // The server is the address's judge; an empty field is not worth asking it about.
      if (typed === '') {
        show('address', 'address_invalid');
        addressField.focus();
        return;
      }
      setBusy(true);
      void post('/api/waitlist', { address: typed, room }).then((status) => {
        setBusy(false);
        const refusal = refusalOf(status, 'address');
        if (refusal !== null) {
          show('address', refusal);
          addressField.focus();
          return;
        }
        address = typed;
        codeField.value = '';
        show('code', null);
        codeField.focus();
      });
      return;
    }
    const code = codeOf(codeField.value);
    if (code === null) {
      show('code', 'code_invalid');
      codeField.focus();
      return;
    }
    setBusy(true);
    void post('/api/waitlist/confirm', { address, code }).then((status) => {
      setBusy(false);
      const refusal = refusalOf(status, 'code');
      if (refusal !== null) {
        show('code', refusal);
        codeField.focus();
        return;
      }
      show('done', null);
      done.focus();
    });
  });

  back.addEventListener('click', () => {
    if (busy) return;
    show('address', null);
    addressField.focus();
  });
}
