import { animate } from 'motion';
import { type Component, createEffect, createMemo, createSignal, onCleanup } from 'solid-js';

import { fadeTransition, hintMotion } from '../lib/motion';
import {
  TERMINAL_SUCCESS_VISIBLE_MS,
  type TerminalStage,
  type TerminalStatusMode,
  terminalStatusCopyStage,
} from '../terminal/status-presentation';

interface Props {
  readonly deviceName: string;
  readonly mode: TerminalStatusMode;
  readonly stage: TerminalStage;
  readonly status: string;
  /** A reconnect attempt has failed (the session core said so): offer Retry. */
  readonly retryOffered: boolean;
  onRetry(): void;
}

/**
 * The card over the terminal while a connection is made, recovered or lost.
 *
 * Mounted for as long as the terminal is, and every face it can show is
 * mounted with it: the spinner, the check and the error mark, the progress,
 * connected and error copy, and the Retry row. A state change flips attributes
 * only. "Connected" arrives at the moment the terminal presents its first
 * frame, and on this screen a text or element change at that moment rebuilds
 * Gecko's display list, which can publish an older terminal frame
 * (docs/performance.md). Each copy is written while its own state is the one
 * shown, before the terminal draws under it, and is left alone afterwards.
 */
const TerminalStatusOverlay: Component<Props> = (props) => {
  // Each face keeps the copy of the last time its state was shown, so leaving
  // a state never rewrites the face that is fading out.
  let progressCopy: StageCopy | null = null;
  let errorCopy: StageCopy | null = null;
  const progress = createMemo(() => {
    if (props.mode === 'progress' || progressCopy === null) {
      progressCopy = stageCopy(props.stage, 'progress', props.deviceName);
    }
    return progressCopy;
  });
  const failure = createMemo(() => {
    if (props.mode === 'error' || errorCopy === null) {
      errorCopy = stageCopy(props.stage, 'error', props.deviceName);
    }
    return errorCopy;
  });
  const connected = createMemo(() => stageCopy('connected', 'success', props.deviceName));

  // A progress overlay that does not resolve must still be escapable. Retry
  // appears once a recovery attempt has actually failed, which the session
  // core reports (`RetryScheduled`): a reconnect that succeeds on its first
  // attempt never shows controls to someone who did not need them, and one
  // that is failing offers the way out the moment it has failed, not after a
  // guessed delay. An error always offers it.
  const showControls = () =>
    props.mode === 'error' || (props.mode === 'progress' && props.retryOffered);
  const [successVisible, setSuccessVisible] = createSignal(true);
  const shown = () =>
    props.mode !== 'hidden' &&
    props.status.length > 0 &&
    (props.mode !== 'success' || successVisible());
  const announced = (mode: TerminalStatusMode) => shown() && props.mode === mode;
  // "Connected" leaves rather than vanishing in one frame over a grid that is
  // already live. It takes no presses while it goes (`pointer-events-none`
  // outside an error), so the exit never stands between the reader and the
  // shell. Hidden once it has gone, and called off, with the card put back as
  // it was, by any mode that arrives first.
  let cardEl: HTMLDivElement | undefined;
  let successExit: ReturnType<typeof animate> | null = null;
  function resetCard(): void {
    successExit?.stop();
    successExit = null;
    if (cardEl !== undefined) {
      cardEl.style.opacity = '';
      cardEl.style.transform = '';
    }
  }
  onCleanup(() => successExit?.stop());
  createEffect(
    () => props.mode,
    (mode) => {
      resetCard();
      setSuccessVisible(true);
      if (mode !== 'success') return;
      const timer = setTimeout(() => {
        const card = cardEl;
        if (card === undefined) {
          setSuccessVisible(false);
          return;
        }
        const exit = animate(card, { opacity: 0, scale: 0.98 }, fadeTransition(0.15));
        successExit = exit;
        hintMotion([card], exit);
        exit.finished.then(
          () => {
            if (successExit !== exit) return;
            successExit = null;
            setSuccessVisible(false);
          },
          () => undefined,
        );
      }, TERMINAL_SUCCESS_VISIBLE_MS);
      return () => clearTimeout(timer);
    },
  );

  return (
    <div
      id="terminal-status-overlay"
      class={[
        'absolute inset-0 z-10 flex flex-col items-center p-6',
        {
          invisible: !shown(),
          'pointer-events-none': !showControls(),
          // The only mode with a scrim, because it is the only one that is a
          // dialog: the others are notices over a grid that is already live.
          'bg-black/50': props.mode === 'error',
        },
      ]}
    >
      {/* What the card says, for assistive technology: one region per
          politeness, there from the first frame and never re-roled, each
          holding its messages already written. Showing one is an attribute
          change, which a screen reader hears as new content. `visible` keeps
          the regions in the accessibility tree while the card is hidden. */}
      <p role="status" aria-atomic="true" class="visible sr-only">
        <span hidden={!announced('progress')}>
          {progress().title}. {progress().detail}
        </span>
        <span hidden={!announced('success')}>
          {connected().title}. {connected().detail}
        </span>
      </p>
      <p role="alert" aria-atomic="true" class="visible sr-only">
        <span hidden={!announced('error')}>
          {failure().title}. {failure().detail}
        </span>
      </p>

      {/* The card hangs from a line just above the middle instead of being
          centred on it, so when Retry joins a long reconnect the card grows
          downward and the title stays where it was being read. */}
      <div aria-hidden="true" class="shrink-0 basis-[calc(50%-5rem)]" />
      <div
        ref={cardEl}
        class={[
          'flex w-full max-w-[340px] flex-col items-center gap-1 rounded-lg border border-solid px-[22px] py-5 text-center shadow-over backdrop-blur-xl',
          {
            'border-line2 bg-panel/92 text-body': props.mode !== 'error',
            'border-badline bg-panel/95 text-badink': props.mode === 'error',
          },
        ]}
      >
        <div
          class={[
            'swap-inline mb-2 h-9 w-9 items-center rounded-full border border-solid transition-[background-color,border-color,color] duration-base ease-out motion-reduce:transition-none',
            {
              'border-line2 bg-raised text-body':
                props.mode !== 'success' && props.mode !== 'error',
              'border-okline bg-oksoft text-ok': props.mode === 'success',
              'border-badline bg-badsoft font-semibold text-bad': props.mode === 'error',
            },
          ]}
          aria-hidden="true"
        >
          <span
            class="spinner h-3.5 w-3.5"
            data-on={props.mode !== 'success' && props.mode !== 'error'}
          />
          {/* The check fades in where the spinner was as the ring around it
              turns from neutral to green. */}
          <svg
            class="h-5 w-5"
            viewBox="0 0 20 20"
            fill="none"
            aria-hidden="true"
            data-on={props.mode === 'success'}
          >
            <path
              d="m5 10.5 3.1 3L15 6.75"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
          <span class="text-[17px] leading-none" data-on={props.mode === 'error'}>
            !
          </span>
        </div>

        {/* Every face of the copy shares one cell, which is as tall as the
            longest of them from the first frame: the card is the same size
            while a connection walks through its stages, when it lands, and
            when it fails, and a short face sits at the top of the cell under
            the mark rather than drifting in its middle. The live regions
            above say it to assistive technology.

            The title is the one sentence that names the moment, so it takes
            the serif the wordmark wears; the detail under it is the fact, and
            stays in the UI face. */}
        <div aria-hidden="true" class="swap w-full">
          <CopyFace copy={progress()} on={props.mode !== 'success' && props.mode !== 'error'} />
          <CopyFace copy={connected()} on={props.mode === 'success'} />
          <CopyFace copy={failure()} on={props.mode === 'error'} />
        </div>

        {/* Retry only. The way back is the arrow in the header, which is
            where it is on every other screen; a second one inside the card
            made the card look like a decision when there is only one thing
            to decide. */}
        <div hidden={!showControls()} class="mt-[14px] w-full">
          <button type="button" class="btn-primary w-full" onClick={props.onRetry}>
            Retry
          </button>
        </div>
      </div>
    </div>
  );
};

export default TerminalStatusOverlay;

const CopyFace: Component<{ readonly copy: StageCopy; readonly on: boolean }> = (props) => (
  <div data-on={props.on}>
    <p class="card-title min-h-[1lh]">{props.copy.title}</p>
    <p class="mt-[7px] text-[13px] leading-[1.5] text-meta">{props.copy.detail}</p>
  </div>
);

interface StageCopy {
  readonly title: string;
  readonly detail: string;
}

/**
 * Everything the card says, as one table.
 *
 * Title and detail are returned together because their failure mode is drift:
 * written apart, the detail becomes the title again in more words — which is
 * what "Securing connection / Negotiating a secure route to mbp." was. The
 * title names what is happening; the detail carries the one fact the title
 * cannot, and never restates it.
 *
 * The four handshake stages share a TITLE and differ in their DETAIL. Which
 * phase a slow connect is stuck in is real information — a route that will not
 * negotiate is a different problem from a shell that will not start — so it is
 * kept. What is not kept is rewriting the whole card three times in under a
 * second: the heading stays put and says a terminal is opening, and the line
 * beneath it advances. Progress belongs on one line, not on two that leapfrog
 * each other.
 *
 * Nothing here reads the status line. That string is assembled for diagnosis
 * ("mbp · Reconnecting · Signaling reconnecting"), and two branches used to
 * fall through to it.
 */
function stageCopy(stage: TerminalStage, mode: TerminalStatusMode, deviceName: string): StageCopy {
  const name = deviceName.length > 0 ? deviceName : 'your machine';

  if (mode === 'error') {
    // An error says what broke and what the one visible control will do. The
    // two are genuinely different situations: a session that was up and went
    // away, and one that never came up at all.
    return stage === 'disconnected'
      ? {
          title: 'Connection lost',
          detail: `The link to ${name} could not be restored. Retry to start a new session.`,
        }
      : {
          title: 'Could not connect',
          detail: `Merkur could not reach ${name}. Check that it is awake and online.`,
        };
  }

  switch (terminalStatusCopyStage(stage, mode)) {
    // Thirty, twenty-six and twenty-eight characters plus the name: close
    // enough that no machine name puts one of them on a different number of
    // lines from the others, which is what keeps the card still while a
    // connection walks through all three.
    case 'signaling':
      return { title: 'Connecting', detail: `Negotiating a secure route to ${name}.` };
    case 'connecting':
    case 'authenticating':
      return { title: 'Connecting', detail: `Opening a remote shell on ${name}.` };
    case 'first-frame':
      return { title: 'Connecting', detail: `Restoring the display from ${name}.` };
    case 'reconnecting':
      // The most valuable sentence in the set, and the only one people read to
      // the end: what they were doing is not lost. The machine is not named
      // because the header already names it and the length is needed here.
      return {
        title: 'Reconnecting',
        detail: 'Your shell is still running. Input resumes as soon as the link is back.',
      };
    case 'connected':
      // Written to the same length as the three above it, so the success flash
      // that ends a connection is the last frame of a card that never moved
      // rather than one that shrinks a line on its way out.
      return { title: 'Connected', detail: `Your shell on ${name} is ready for input.` };
    default:
      return { title: 'Preparing', detail: `Getting ready to open a terminal on ${name}.` };
  }
}
