import { describe, expect, test } from 'bun:test';
import type { VoiceController, VoicePhase } from './voice-controller';
import { type ControllerCallbacks, createDictation, type DictationView } from './voice-dictation';
import type { DictationMode } from './voice-text';
import type { PartialTranscript } from './voice-worker-protocol';

/** The finger that presses the key in most tests, and a second one. */
const FINGER = 1;
const OTHER_FINGER = 2;

function harness(initial: VoicePhase = 'idle') {
  let phase: VoicePhase = initial;
  let callbacks: ControllerCallbacks | null = null;
  const calls: string[] = [];
  const out: string[] = [];
  const views: DictationView[] = [];

  const controller: VoiceController = {
    phase: () => phase,
    attach() {
      calls.push('attach');
    },
    detach() {
      calls.push('detach');
      set('checking');
    },
    refreshModel() {
      calls.push('refresh');
      set('checking');
    },
    begin() {
      if (phase !== 'idle' && phase !== 'loading') return;
      calls.push('begin');
      set('opening');
    },
    commit() {
      calls.push('commit');
      set('transcribing');
    },
    cancel() {
      calls.push('cancel');
      set('idle');
    },
    level: () => 0,
    destroy() {
      set('idle');
    },
  };

  function set(next: VoicePhase): void {
    if (phase === next) return;
    phase = next;
    callbacks?.onPhase(next);
  }

  const dictation = createDictation(
    (provided) => {
      callbacks = provided;
      return controller;
    },
    { insert: (text, mode) => out.push(`${mode}:${text}`) },
    (view) => views.push(view),
  );

  return {
    dictation,
    calls,
    out,
    view: () => dictation.view(),
    views,
    set,
    /** The controller inserts, already clean, then rests. */
    final(text: string, mode: DictationMode = 'prose') {
      callbacks?.onInsert(text, mode);
      set('idle');
    },
    partial: (transcript: PartialTranscript | null) => callbacks?.onTranscript(transcript),
  };
}

describe('dictation gesture', () => {
  test('destroyed mid-recording, it reports no view to an owner that is going', () => {
    const h = harness();
    h.dictation.press(FINGER);
    h.set('listening');
    const reported = h.views.length;
    h.dictation.destroy();
    expect(h.views).toHaveLength(reported);
  });

  test('hold to talk: the press records, the lift over the key inserts', () => {
    const h = harness();
    h.dictation.press(FINGER);
    h.set('listening');
    h.dictation.release(FINGER, 'hold');
    expect(h.calls).toEqual(['begin', 'commit']);
    h.final('git status', 'command');
    expect(h.out).toEqual(['command:git status']);
    expect(h.view().handsFree).toBe(false);
  });

  test('a hold lifted off the key cancels', () => {
    const h = harness();
    h.dictation.press(FINGER);
    h.dictation.release(FINGER, 'cancel');
    expect(h.calls).toEqual(['begin', 'cancel']);
  });

  test('a tap latches hands-free, which Insert ends with the text and no Return', () => {
    const h = harness();
    h.dictation.press(FINGER);
    h.dictation.release(FINGER, 'tap');
    expect(h.view().handsFree).toBe(true);
    expect(h.calls).toEqual(['begin']);
    h.set('listening');
    h.dictation.insert();
    // Still up while the final decode runs.
    expect(h.view().handsFree).toBe(true);
    h.final('Rename the module, please.');
    expect(h.out).toEqual(['prose:Rename the module, please.']);
    expect(h.view().handsFree).toBe(false);
  });

  test('a press under a latched dictation starts nothing: the panel ends it', () => {
    const h = harness();
    h.dictation.press(FINGER);
    h.dictation.release(FINGER, 'tap');
    h.dictation.press(FINGER);
    h.dictation.release(FINGER, 'tap');
    expect(h.calls).toEqual(['begin']);
    expect(h.view().handsFree).toBe(true);
  });

  test('a second finger on the key neither latches nor ends the first finger’s hold', () => {
    const h = harness();
    h.dictation.press(FINGER);
    h.set('listening');
    h.dictation.press(OTHER_FINGER);
    h.dictation.release(OTHER_FINGER, 'tap');
    expect(h.view().handsFree).toBe(false);
    expect(h.calls).toEqual(['begin']);
    h.dictation.release(FINGER, 'hold');
    expect(h.calls).toEqual(['begin', 'commit']);
  });

  test('the transcript is cleaned as the inserted text will be, and its observers hear each change', () => {
    const h = harness();
    let changes = 0;
    const stop = h.dictation.observeTranscript(() => {
      changes += 1;
    });
    h.dictation.press(FINGER);
    h.partial({ fixed: ' rm\u001b[201~', agreed: '-rf', tentative: '/\r\n' });
    expect(h.dictation.transcript()).toEqual({ settled: 'rm[201~ -rf', tentative: '/' });
    h.partial({ fixed: '', agreed: '', tentative: 'ls' });
    expect(h.dictation.transcript()).toEqual({ settled: '', tentative: 'ls' });
    h.partial(null);
    expect(h.dictation.transcript()).toBe(null);
    stop();
    h.partial({ fixed: '', agreed: '', tentative: 'cd' });
    expect(changes).toBe(3);
  });

  test('no model on the device: a press offers the download and records nothing', () => {
    const h = harness('no-model');
    h.dictation.press(FINGER);
    expect(h.calls).toEqual([]);
    expect(h.view().offerModel).toBe(true);
    h.dictation.dismissOffer();
    expect(h.view().offerModel).toBe(false);
  });

  test('a model that failed gives way to the offer of another, and nothing records', () => {
    const h = harness('failed');
    h.dictation.offerReplacement();
    expect(h.view()).toMatchObject({ failure: null, offerModel: true });
    expect(h.calls).toEqual([]);
  });

  test('a cancelled latch ends, and the next hold records afresh', () => {
    const h = harness();
    h.dictation.press(FINGER);
    h.dictation.release(FINGER, 'tap');
    h.dictation.cancel();
    expect(h.view().handsFree).toBe(false);
    h.dictation.press(FINGER);
    h.dictation.release(FINGER, 'hold');
    h.final('ls');
    expect(h.out).toEqual(['prose:ls']);
  });
});

describe('a press before the model check answers', () => {
  test('waits, and records once the models are found, the finger still down', () => {
    const h = harness('checking');
    h.dictation.press(FINGER);
    expect(h.calls).toEqual([]);
    expect(h.view().offerModel).toBe(false);
    h.set('loading');
    expect(h.calls).toEqual(['begin']);
    h.set('listening');
    h.dictation.release(FINGER, 'hold');
    expect(h.calls).toEqual(['begin', 'commit']);
  });

  test('offers the download only once the check finds no models', () => {
    const h = harness('checking');
    h.dictation.press(FINGER);
    expect(h.view().offerModel).toBe(false);
    h.set('no-model');
    expect(h.view().offerModel).toBe(true);
    expect(h.calls).toEqual([]);
  });

  test('a tap that ended while waiting latches the recording it starts', () => {
    const h = harness('checking');
    h.dictation.press(FINGER);
    h.dictation.release(FINGER, 'tap');
    h.set('idle');
    expect(h.calls).toEqual(['begin']);
    expect(h.view().handsFree).toBe(true);
  });

  test('a hold or a slide-off that ended while waiting records nothing', () => {
    for (const outcome of ['hold', 'cancel'] as const) {
      const h = harness('checking');
      h.dictation.press(FINGER);
      h.dictation.release(FINGER, outcome);
      h.set('idle');
      expect(h.calls).toEqual([]);
    }
  });

  test('a hidden keyboard drops the waiting press', () => {
    const h = harness('checking');
    h.dictation.press(FINGER);
    h.dictation.release(FINGER, 'tap');
    h.dictation.detach();
    h.dictation.attach();
    h.set('idle');
    expect(h.calls).toEqual(['detach', 'attach']);
    expect(h.view().handsFree).toBe(false);
  });

  test('after a failure a press starts the worker again and then records', () => {
    const h = harness('failed');
    h.dictation.press(FINGER);
    expect(h.calls).toEqual(['refresh']);
    h.set('loading');
    expect(h.calls).toEqual(['refresh', 'begin']);
    expect(h.view().offerModel).toBe(false);
  });
});
