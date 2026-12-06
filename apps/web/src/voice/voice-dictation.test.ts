import { describe, expect, test } from 'bun:test';
import type { VoiceController, VoicePhase } from './voice-controller';
import { type ControllerCallbacks, createDictation, type DictationView } from './voice-dictation';
import type { DictationMode } from './voice-text';

function harness(initial: VoicePhase = 'idle') {
  let phase: VoicePhase = initial;
  let callbacks: ControllerCallbacks | null = null;
  const calls: string[] = [];
  const out: string[] = [];
  const views: DictationView[] = [];

  const controller: VoiceController = {
    phase: () => phase,
    attach() {},
    detach() {},
    refreshModel() {},
    begin() {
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
    mode: () => 'prose',
    level: () => 0,
    destroy() {},
  };

  function set(next: VoicePhase): void {
    phase = next;
    callbacks?.onPhase(next);
  }

  const dictation = createDictation(
    (provided) => {
      callbacks = provided;
      return controller;
    },
    {
      preedit: (text) => out.push(`preedit:${text}`),
      insert: (text, mode) => out.push(`${mode}:${text}`),
      enter: () => out.push('enter'),
    },
    (view) => views.push(view),
  );

  return {
    dictation,
    calls,
    out,
    view: () => dictation.view(),
    set,
    final(text: string, mode: DictationMode = 'prose') {
      set('idle');
      callbacks?.onFinal(text, mode);
    },
    partial: (text: string) => callbacks?.onPartial(text),
  };
}

describe('dictation gesture', () => {
  test('hold to talk: the press records, the lift over the key inserts', () => {
    const h = harness();
    h.dictation.press();
    h.set('listening');
    h.dictation.release('hold');
    expect(h.calls).toEqual(['begin', 'commit']);
    h.final(' git status', 'command');
    expect(h.out).toEqual(['command:git status']);
    expect(h.view().handsFree).toBe(false);
  });

  test('a hold lifted off the key cancels', () => {
    const h = harness();
    h.dictation.press();
    h.dictation.release('cancel');
    expect(h.calls).toEqual(['begin', 'cancel']);
  });

  test('a tap latches hands-free, which Insert ↵ ends with Return after the text', () => {
    const h = harness();
    h.dictation.press();
    h.dictation.release('tap');
    expect(h.view().handsFree).toBe(true);
    expect(h.calls).toEqual(['begin']);
    h.set('listening');
    h.dictation.insert(true);
    // Still up while the final decode runs.
    expect(h.view().handsFree).toBe(true);
    h.final(' Rename the module, please.');
    expect(h.out).toEqual(['prose:Rename the module, please.', 'enter']);
    expect(h.view().handsFree).toBe(false);
  });

  test('pressing the key again under a latch inserts, and its own lift does nothing', () => {
    const h = harness();
    h.dictation.press();
    h.dictation.release('tap');
    h.dictation.press();
    h.dictation.release('tap');
    expect(h.calls).toEqual(['begin', 'commit']);
  });

  test('nothing heard inserts nothing and presses no Return', () => {
    const h = harness();
    h.dictation.press();
    h.dictation.release('tap');
    h.dictation.insert(true);
    h.final('  \n ');
    expect(h.out).toEqual([]);
  });

  test('the preedit and the insert are sanitized: speech never presses a key', () => {
    const h = harness();
    h.dictation.press();
    h.partial(' rm\u001b[201~ -rf');
    h.dictation.release('hold');
    h.final('echo hi\r\nrm -rf /', 'command');
    expect(h.out).toEqual(['preedit:rm[201~ -rf', 'command:echo hi rm -rf /']);
  });

  test('no model on the device: a press offers the download and records nothing', () => {
    const h = harness('no-model');
    h.dictation.press();
    expect(h.calls).toEqual([]);
    expect(h.view().offerModel).toBe(true);
    h.dictation.dismissOffer();
    expect(h.view().offerModel).toBe(false);
  });

  test('a cancelled latch drops the pending Return', () => {
    const h = harness();
    h.dictation.press();
    h.dictation.release('tap');
    h.dictation.cancel();
    expect(h.view().handsFree).toBe(false);
    h.dictation.press();
    h.dictation.release('hold');
    h.final('ls');
    expect(h.out).toEqual(['prose:ls']);
  });
});
