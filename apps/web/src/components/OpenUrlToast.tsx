import { animate } from 'motion';
import { type Component, onSettled } from 'solid-js';

import { createKeybinds } from '../hooks/createKeybinds';
import { fadeTransition } from '../lib/motion';
import { truncatedTooltip } from './truncated';

/**
 * A program in the terminal asked to open a URL (`merkur open`, reached through
 * `$BROWSER` or the opener stand-in) while the user was not interacting with the
 * page. With no recent user activation behind it a browser would block the tab,
 * and a tab opening unasked at the end of a long build is not what anyone wants
 * either, so it is offered. The Open click is the gesture.
 *
 * The host is what a person checks, so it leads; the full URL follows so a
 * lookalike path or query is not hidden behind it.
 *
 * The request usually arrives while the terminal has the keyboard, so it is
 * answered from there too: right ⌘ O and right ⌘ . are live for as long as the
 * toast is up, and the palette lists both. Right ⌘ only, like every key the
 * terminal route binds, so nothing the shell is waiting for is taken; a key
 * press is a user activation, so Open works from the key as from the click.
 */
const OpenUrlToast: Component<{
  url: string;
  pending: number;
  onOpen(): void;
  onDismiss(): void;
}> = (props) => {
  let toastEl!: HTMLDivElement;

  onSettled(() => {
    // Fades, never slides: Open and Dismiss are the hit targets from the
    // first frame, and a click made while they were still travelling would
    // land where they had been.
    const toastMotion = animate(toastEl, { opacity: [0, 1] }, fadeTransition(0.12));
    return () => toastMotion.stop();
  });

  createKeybinds({
    title: 'Requested URL',
    active: () => true,
    bindings: [
      { keys: 'rcmd+o', label: 'Open requested URL', run: () => props.onOpen() },
      { keys: 'rcmd+.', label: 'Dismiss URL request', run: () => props.onDismiss() },
    ],
  });

  const host = (): string => new URL(props.url).host;
  // The second click of a double-click lands on whatever replaced this toast;
  // a request is answered only by a click aimed at it.
  const single =
    (answer: () => void) =>
    (e: MouseEvent): void => {
      if (e.detail <= 1) answer();
    };

  return (
    <div
      ref={toastEl}
      role="status"
      aria-label={`Open ${host()}`}
      data-open-url-toast=""
      class="pointer-events-auto flex min-w-0 max-w-[640px] items-center gap-3 rounded-sm border border-solid border-line2 bg-raised py-[7px] pl-[14px] pr-[7px] text-[13px] text-ink shadow-float"
    >
      <div class="min-w-0 flex-1">
        <p
          ref={truncatedTooltip(
            () => `Open ${host()}?${props.pending > 0 ? ` ${props.pending} more waiting.` : ''}`,
          )}
          class="truncate"
        >
          Open <span class="font-medium">{host()}</span>?
          {props.pending > 0 ? ` ${props.pending} more waiting.` : ''}
        </p>
        <p ref={truncatedTooltip(() => props.url)} class="truncate font-mono text-[11px] text-meta">
          {props.url}
        </p>
      </div>
      <button
        type="button"
        class="btn-ghost btn-sm"
        aria-keyshortcuts="Meta+."
        onClick={single(props.onDismiss)}
      >
        Dismiss
      </button>
      <button
        type="button"
        class="btn-primary btn-sm"
        aria-keyshortcuts="Meta+O"
        onClick={single(props.onOpen)}
      >
        Open
      </button>
    </div>
  );
};

export default OpenUrlToast;
