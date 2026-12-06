/**
 * The dictation gesture and where its text goes, over a {@link VoiceController}.
 *
 * One key, two gestures, both recording from touch-down so nothing said while
 * the gesture is still being told apart is lost:
 *
 * - a hold is hold-to-talk: the lift inserts, a lift off the key cancels;
 * - a tap latches hands-free dictation, ended by the panel's Insert, Insert ↵
 *   or Cancel, or by the key itself, which inserts.
 *
 * The keyboard engine draws the tap/hold line (`ROLLOVER_HOLD_MS`) and the
 * slide-off test, so this module adds no threshold of its own. The running
 * hypothesis is the terminal's preedit; nothing reaches the PTY until a commit,
 * and only an explicit Insert ↵ presses Enter after it.
 */

import type { KeyboardHoldOutcome } from '@merkur/keyboard';
import type { VoiceController, VoiceFailure, VoicePhase } from './voice-controller';
import { type DictationMode, sanitizeDictation } from './voice-text';

export interface DictationSink {
  /** Show the running hypothesis at the cursor; empty clears it. */
  preedit(text: string): void;
  insert(text: string, mode: DictationMode): void;
  enter(): void;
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
  onPartial(text: string): void;
  onFinal(text: string, mode: DictationMode): void;
  onFailure(failure: VoiceFailure): void;
}

export interface Dictation {
  readonly controller: VoiceController;
  view(): DictationView;
  /** The dictation key went down. */
  press(): void;
  /** The contact that pressed it ended. */
  release(outcome: KeyboardHoldOutcome): void;
  /** Insert what was said; `enter` presses Return after it. */
  insert(enter: boolean): void;
  cancel(): void;
  dismissOffer(): void;
  dismissFailure(): void;
  destroy(): void;
}

/** Before the controller has said anything: no model is known to be loaded. */
export const INITIAL_DICTATION_VIEW: DictationView = {
  phase: 'no-model',
  handsFree: false,
  offerModel: false,
  failure: null,
};

function recording(phase: VoicePhase): boolean {
  return phase === 'opening' || phase === 'listening';
}

export function createDictation(
  createController: (callbacks: ControllerCallbacks) => VoiceController,
  sink: DictationSink,
  onView: (view: DictationView) => void,
): Dictation {
  let view = INITIAL_DICTATION_VIEW;
  let enterAfter = false;

  function update(next: Partial<DictationView>): void {
    view = { ...view, ...next };
    onView(view);
  }

  const controller = createController({
    onPhase(phase) {
      // Back at rest, whatever ended the utterance: the panel goes with it.
      // The controller rests before it delivers the final, so the pending
      // Return is the final's to spend, not this transition's to drop.
      const resting = !recording(phase) && phase !== 'transcribing';
      update(resting ? { phase, handsFree: false } : { phase });
    },
    onPartial(text) {
      sink.preedit(sanitizeDictation(text));
    },
    onFinal(text, mode) {
      const enter = enterAfter;
      enterAfter = false;
      const clean = sanitizeDictation(text);
      // Nothing heard is nothing inserted, and no Return either: a Return on
      // its own would run whatever was already on the line.
      if (clean.length === 0) return;
      sink.insert(clean, mode);
      if (enter) sink.enter();
    },
    onFailure(failure) {
      update({ failure });
    },
  });

  function commit(enter: boolean): void {
    if (!recording(controller.phase())) return;
    enterAfter = enter;
    controller.commit();
  }

  return {
    controller,
    view: () => view,

    press() {
      const phase = controller.phase();
      if (phase === 'no-model') {
        update({ offerModel: true });
        return;
      }
      // The key under a latched dictation inserts, as the panel's Insert does.
      if (view.handsFree) {
        commit(false);
        return;
      }
      enterAfter = false;
      controller.begin();
    },

    release(outcome) {
      if (view.handsFree || !recording(controller.phase())) return;
      if (outcome === 'tap') update({ handsFree: true });
      else if (outcome === 'hold') commit(false);
      else controller.cancel();
    },

    insert: commit,

    cancel() {
      enterAfter = false;
      controller.cancel();
    },

    dismissOffer() {
      update({ offerModel: false });
    },

    dismissFailure() {
      update({ failure: null });
    },

    destroy() {
      controller.destroy();
    },
  };
}
