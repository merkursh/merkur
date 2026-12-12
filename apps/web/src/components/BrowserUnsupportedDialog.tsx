import type { SessionFeature } from '@merkur/shared/api-schema';
import { type Component, createSignal } from 'solid-js';

import { ariaBool } from '../lib/aria';
import { missingFeaturesText, SUPPORTED_BROWSERS_URL } from '../lib/browser-support';
import { createSubmission, DONE, refused } from '../lib/submission';
import NoticeCross from './NoticeCross';
import { OVERLAY_AUTOFOCUS_ATTRIBUTE, type OverlayControls } from './overlay-controls';

interface Props {
  readonly deviceName: string;
  readonly missing: readonly SessionFeature[];
  readonly controls: OverlayControls;
}

/**
 * Opening a machine in a browser that cannot run a session: the connect
 * card's place and shape, with a cross where its spinner would be, and the two
 * ways that do open it. Nothing was started; the machine list is as it was.
 *
 * The app records that this was shown (`browser_notices`), so what it says is
 * what the record stands for: which features the browser lacks, and where the
 * session opens instead.
 */
const BrowserUnsupportedDialog: Component<Props> = (props) => {
  const command = `curl -fsSL ${window.location.origin}/install | sh`;
  let commandEl: HTMLElement | undefined;
  const [copied, setCopied] = createSignal(false);
  const copy = createSubmission(async () => {
    try {
      await navigator.clipboard.writeText(command);
      return DONE;
    } catch {
      return refused('blocked');
    }
  });

  function copyCommand(): void {
    if (copy.pending()) return;
    void copy.submit().then((answer) => {
      if (answer.kind === 'done') {
        setCopied(true);
        return;
      }
      // Copying is blocked here: select the command, so a keystroke copies it.
      if (commandEl === undefined) return;
      const range = document.createRange();
      range.selectNodeContents(commandEl);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    });
  }

  return (
    <div class="dialog items-center text-center">
      <NoticeCross />
      <div class="flex flex-col gap-[5px]">
        <h2
          id="browser-unsupported-title"
          class="text-[16px] font-semibold leading-[1.35] tracking-[-0.018em] text-ink"
        >
          Can't connect from this browser
        </h2>
        <p
          id="browser-unsupported-description"
          class="text-[12.5px] leading-[1.55] text-meta text-balance"
        >
          Sessions need {missingFeaturesText(props.missing)}, which this browser lacks. Open{' '}
          <span class="text-body">{props.deviceName}</span> from the Merkur terminal app on macOS or
          Linux, or in a{' '}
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
      </div>
      <div class="flex w-full flex-col gap-[6px] text-left">
        <div class="flex items-center gap-2 rounded-sm border border-solid border-line2 bg-sunken py-[5px] pl-3 pr-[5px]">
          <code
            ref={commandEl}
            id="browser-unsupported-command"
            class="min-w-0 flex-1 select-all break-words font-mono text-[12px] leading-[1.5] text-body"
          >
            {command}
          </code>
          <button
            type="button"
            class="btn-ghost btn-sm shrink-0"
            aria-busy={ariaBool(copy.pending())}
            aria-disabled={ariaBool(copy.pending())}
            aria-label="Copy the install command"
            onClick={copyCommand}
          >
            <span class="swap-inline">
              <span data-on={!copied()}>Copy</span>
              <span data-on={copied()}>Copied</span>
            </span>
          </button>
        </div>
        <p class="text-[11.5px] leading-[1.5] text-meta">
          Then run <code class="font-mono text-body">merkur</code> and sign in.
        </p>
      </div>
      <button
        type="button"
        class="btn-primary w-full"
        {...{ [OVERLAY_AUTOFOCUS_ATTRIBUTE]: '' }}
        onClick={() => props.controls.dismiss()}
      >
        Done
      </button>
    </div>
  );
};

export default BrowserUnsupportedDialog;
