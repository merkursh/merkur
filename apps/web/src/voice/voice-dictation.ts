/**
 * The dictation gesture and where its text goes, over a {@link VoiceController}.
 *
 * One key, two gestures, both recording from touch-down so nothing said while
 * the gesture is still being told apart is lost:
 *
 * - a hold is hold-to-talk: the lift inserts, a lift off the key cancels;
 * - a tap latches hands-free dictation, ended by the panel's Insert or Cancel.
 *   The panel covers the keyboard, the key included.
 *
 * The keyboard engine draws the tap/hold line (`ROLLOVER_HOLD_MS`) and the
 * slide-off test, so this module adds no threshold of its own. One contact owns
 * a gesture: another finger on the key while it is down neither starts a second
 * dictation nor ends this one.
 *
 * A press while the controller is still checking for the models, or after the
 * worker failed (which starts it again), waits for the answer instead of
 * guessing it: with no models it becomes the download offer, with them it
 * starts recording, and a contact that has ended as a tap by then latches.
 *
 * The running hypothesis is shown in the dictation's own transcript (the
 * hands-free panel, or the strip over the keyboard while a hold lasts), never
 * in the terminal: a program in the terminal owns its input line and does not
 * make room for text that is not input yet. Nothing reaches the PTY until a
 * commit, and dictation never presses Return: that is the keyboard's own key.
 */

import type { KeyboardHoldOutcome } from '@merkur/keyboard';
import type { VoiceController, VoiceFailure, VoicePhase } from './voice-controller';
import { type DictationMode, sanitizeDictation } from './voice-text';
import type { PartialTranscript } from './voice-worker-protocol';

export interface DictationSink {
  insert(text: string, mode: DictationMode): void;
}

/** The running hypothesis as the transcript draws it. */
export interface LiveTranscript {
  /** Agreed text: the fixed text and the words two passes agreed on. */
  readonly settled: string;
  /** The rest of the latest pass, drawn dimmer: it may still change. */
  readonly tentative: string;
}

export interface DictationView {
  readonly phase: VoicePhase;
  /** A tap latched dictation: the panel over the keyboard is up. */
  readonly handsFree: boolean;
  /** No model on this device and the key was pressed: the download is offered. */
  readonly offerModel: boolean;
  readonly failure: VoiceFailure | null;
}

export interface ControllerCallbacks {
  onPhase(phase: VoicePhase): void;
  onTranscript(transcript: PartialTranscript | null): void;
  onInsert(text: string, mode: DictationMode): void;
  onFailure(failure: VoiceFailure): void;
}

export interface Dictation {
  readonly controller: VoiceController;
  view(): DictationView;
  /** The utterance's running hypothesis; null when none is shown. */
  transcript(): LiveTranscript | null;
  /** Calls `listener` whenever the transcript changes; returns the unsubscribe. */
  observeTranscript(listener: () => void): () => void;
  /** The keyboard is visible. */
  attach(): void;
  /** The keyboard hid or the page was hidden: a press still waiting is dropped with the rest. */
  detach(): void;
  /** The dictation key went down under `contact` (a pointer id). */
  press(contact: number): void;
  /** The contact that pressed it ended. */
  release(contact: number, outcome: KeyboardHoldOutcome): void;
  /** Insert what was said. */
  insert(): void;
  cancel(): void;
  dismissOffer(): void;
  dismissFailure(): void;
  /** Answers a failure with the download offer: the models here cannot be used. */
  offerReplacement(): void;
  destroy(): void;
}

/** Before the controller has said anything: whether the models are here is not known. */
export const INITIAL_DICTATION_VIEW: DictationView = {
  phase: 'checking',
  handsFree: false,
  offerModel: false,
  failure: null,
};

function recording(phase: VoicePhase): boolean {
  return phase === 'opening' || phase === 'listening';
}

/** A press waits on these: the controller cannot yet say what the press means. */
function undecided(phase: VoicePhase): boolean {
  return phase === 'checking' || phase === 'failed';
}

/** A press records from these. */
function startable(phase: VoicePhase): boolean {
  return phase === 'loading' || phase === 'idle';
}

function joinText(head: string, rest: string): string {
  if (head.length === 0) return rest;
  return rest.length === 0 ? head : `${head} ${rest}`;
}

/** What the transcript shows of a partial, cleaned as the inserted text will be. */
export function liveTranscript(partial: PartialTranscript): LiveTranscript {
  return {
    settled: joinText(sanitizeDictation(partial.fixed), sanitizeDictation(partial.agreed)),
    tentative: sanitizeDictation(partial.tentative),
  };
}

/** No contact owns a gesture. */
const NO_CONTACT = Number.NaN;

export function createDictation(
  createController: (callbacks: ControllerCallbacks) => VoiceController,
  sink: DictationSink,
  onView: (view: DictationView) => void,
): Dictation {
  let view = INITIAL_DICTATION_VIEW;
  /** The contact whose press started, or is waiting to start, the gesture. */
  let owner = NO_CONTACT;
  /** A press is waiting for the controller to say whether it can record. */
  let waiting = false;
  /** The waiting press's contact ended as a tap: the recording it starts latches. */
  let latchOnStart = false;
  let transcript: LiveTranscript | null = null;
  const transcriptListeners = new Set<() => void>();
  let destroyed = false;

  function update(next: Partial<DictationView>): void {
    // Destroying the controller ends its utterance, which reports a phase. The view it would
    // change goes with the same owner, and Solid refuses a write to that from its cleanup.
    if (destroyed) return;
    view = { ...view, ...next };
    onView(view);
  }

  /** The controller has answered a waiting press: offer the model, or record. */
  function settleWaiting(phase: VoicePhase): void {
    waiting = false;
    const latch = latchOnStart;
    latchOnStart = false;
    if (phase === 'no-model') {
      owner = NO_CONTACT;
      update({ offerModel: true });
      return;
    }
    // A failure is reported on its own; the press ends with it.
    if (!startable(phase)) {
      owner = NO_CONTACT;
      return;
    }
    controller.begin();
    if (!recording(controller.phase())) {
      owner = NO_CONTACT;
      return;
    }
    if (latch) update({ handsFree: true });
  }

  const controller = createController({
    onPhase(phase) {
      // Back at rest, whatever ended the utterance: the panel goes with it.
      const resting = !recording(phase) && phase !== 'transcribing';
      update(resting ? { phase, handsFree: false } : { phase });
      if (waiting && !undecided(phase)) settleWaiting(phase);
    },
    onTranscript(partial) {
      transcript = partial === null ? null : liveTranscript(partial);
      for (const listener of transcriptListeners) listener();
    },
    onInsert(text, mode) {
      sink.insert(text, mode);
    },
    onFailure(failure) {
      update({ failure });
    },
  });

  function commit(): void {
    if (!recording(controller.phase())) return;
    controller.commit();
  }

  function forgetPress(): void {
    waiting = false;
    latchOnStart = false;
    owner = NO_CONTACT;
  }

  return {
    controller,
    view: () => view,
    transcript: () => transcript,
    observeTranscript(listener) {
      transcriptListeners.add(listener);
      return () => transcriptListeners.delete(listener);
    },

    attach() {
      controller.attach();
    },

    detach() {
      forgetPress();
      controller.detach();
    },

    press(contact) {
      // One gesture at a time: a second finger on the key, or a press while a
      // latched dictation or an earlier press is still pending, is not a new one.
      if (!Number.isNaN(owner) || waiting || view.handsFree) return;
      const phase = controller.phase();
      if (phase === 'no-model') {
        update({ offerModel: true });
        return;
      }
      if (undecided(phase)) {
        owner = contact;
        waiting = true;
        if (phase === 'failed') controller.refreshModel();
        return;
      }
      if (!startable(phase)) return;
      controller.begin();
      if (recording(controller.phase())) owner = contact;
    },

    release(contact, outcome) {
      if (contact !== owner) return;
      owner = NO_CONTACT;
      if (waiting) {
        // A hold or a slide-off that ended before anything could be recorded
        // has nothing to insert; a tap still latches once recording starts.
        if (outcome === 'tap') latchOnStart = true;
        else waiting = false;
        return;
      }
      if (!recording(controller.phase())) return;
      if (outcome === 'tap') update({ handsFree: true });
      else if (outcome === 'hold') commit();
      else controller.cancel();
    },

    insert: commit,

    cancel() {
      controller.cancel();
    },

    dismissOffer() {
      update({ offerModel: false });
    },

    dismissFailure() {
      update({ failure: null });
    },

    offerReplacement() {
      update({ failure: null, offerModel: true });
    },

    destroy() {
      destroyed = true;
      forgetPress();
      controller.destroy();
      transcriptListeners.clear();
    },
  };
}
