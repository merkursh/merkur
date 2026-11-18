import { animate } from 'motion';
import { type Component, onSettled } from 'solid-js';

import { clipboardPreview, clipboardSize } from '../app/clipboard-request';
import { fadeTransition } from '../lib/motion';
import { truncatedTooltip } from './truncated';

/**
 * A program in the terminal asked to set the clipboard (OSC 52). Anything that
 * reaches the terminal can ask, a `cat` of a hostile file included, so the
 * request never copies by itself: Copy is the gesture. A newer request
 * replaces this one, so what is offered is always the latest.
 *
 * What would be copied leads: its size, then its first line as a paste would
 * put it down, every control and direction override shown as a replacement
 * character, so nothing in the preview can act on the page or mislead.
 */
const ClipboardToast: Component<{
  text: string;
  onCopy(): void;
  onDismiss(): void;
}> = (props) => {
  let toastEl!: HTMLDivElement;

  onSettled(() => {
    // Fades, never slides: Copy and Dismiss are the hit targets from the
    // first frame, and a click made while they were travelling would land
    // where they had been.
    const toastMotion = animate(toastEl, { opacity: [0, 1] }, fadeTransition(0.12));
    return () => toastMotion.stop();
  });

  const size = (): string => clipboardSize(props.text);
  const preview = (): string => clipboardPreview(props.text);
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
      aria-label="Copy to the clipboard?"
      data-clipboard-toast=""
      class="pointer-events-auto flex min-w-0 max-w-[640px] items-center gap-3 rounded-sm border border-solid border-line2 bg-raised py-[7px] pl-[14px] pr-[7px] text-[13px] text-ink shadow-float"
    >
      <div class="min-w-0 flex-1">
        <p ref={truncatedTooltip(() => `Copy ${size()} to the clipboard?`)} class="truncate">
          Copy <span class="font-medium">{size()}</span> to the clipboard?
        </p>
        <p ref={truncatedTooltip(preview)} class="truncate font-mono text-[11px] text-meta">
          {preview()}
        </p>
      </div>
      <button type="button" class="btn-ghost btn-sm" onClick={single(props.onDismiss)}>
        Dismiss
      </button>
      <button type="button" class="btn-primary btn-sm" onClick={single(props.onCopy)}>
        Copy
      </button>
    </div>
  );
};

export default ClipboardToast;
