import { type Accessor, createSignal } from 'solid-js';

/**
 * A program's clipboard write (OSC 52), held until the user's own click copies
 * it. Whatever reaches the terminal can ask, `cat` of a hostile file included,
 * so arrival never writes: only `copy`, called from the click or key that is
 * the user's activation, does. A newer request replaces a pending one, so at
 * most one is ever held.
 */
export interface ClipboardRequests {
  readonly pending: Accessor<string | null>;
  offer(text: string): void;
  copy(): void;
  dismiss(): void;
}

/**
 * `refused` hears, by its error's name, a write the platform turned down (no
 * permission, the page not focused): the request is spent either way, and
 * nothing is retried outside the click that was its gesture.
 */
export function createClipboardRequests(
  write: (text: string) => Promise<void>,
  refused: (errorName: string) => void,
): ClipboardRequests {
  // The request is spent the moment `copy` takes it, so it is held where a read
  // sees the last write. A signal shows a write only once the queue drains, and
  // a second activation in the same task would copy the request again.
  let held: string | null = null;
  const [pending, setPending] = createSignal<string | null>(null);
  function hold(text: string | null): void {
    held = text;
    setPending(text);
  }
  return {
    pending,
    offer: hold,
    copy() {
      const text = held;
      hold(null);
      if (text === null) return;
      // The Clipboard API rejects with a DOMException, which is an Error.
      write(text).then(undefined, (reason: Error | null) => refused(reason?.name ?? 'Error'));
    },
    dismiss: () => hold(null),
  };
}

const REPLACEMENT_CHARACTER = String.fromCodePoint(0xfffd);

/** C0 and C1 controls, and the bidirectional marks and overrides that reorder what is shown. */
function unshowable(codePoint: number): boolean {
  return (
    codePoint <= 0x1f ||
    (codePoint >= 0x7f && codePoint <= 0x9f) ||
    codePoint === 0x200e ||
    codePoint === 0x200f ||
    (codePoint >= 0x202a && codePoint <= 0x202e) ||
    (codePoint >= 0x2066 && codePoint <= 0x2069)
  );
}

/**
 * What the toast shows of a request: its first line with text in it, every
 * control and direction override replaced, so the preview is the characters a
 * paste would put down and not an instruction to the reader's terminal or eye.
 * CSS truncates it to the toast's width.
 */
export function clipboardPreview(text: string): string {
  const line = text.split(/\r\n|\r|\n/u).find((candidate) => candidate.trim().length > 0) ?? '';
  let shown = '';
  for (const character of line) {
    shown += unshowable(character.codePointAt(0) ?? 0) ? REPLACEMENT_CHARACTER : character;
  }
  return shown;
}

/** How much a request would copy, as a person counts it. */
export function clipboardSize(text: string): string {
  const lines = text.split(/\r\n|\r|\n/u).length;
  if (lines > 1) return `${lines} lines`;
  const characters = [...text].length;
  return characters === 1 ? '1 character' : `${characters} characters`;
}
