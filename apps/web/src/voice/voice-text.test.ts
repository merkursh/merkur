import { describe, expect, test } from 'bun:test';
import { TERMINAL_MODE_ALT_SCREEN, TERMINAL_MODE_PREDICTION_SAFE } from '@merkur/shared';
import {
  COMMAND_STYLE_PROMPT,
  dictationMode,
  dictationPrompt,
  sanitizeDictation,
  screenVocabulary,
} from './voice-text';

describe('dictationMode', () => {
  test('a shell prompt boundary makes a command', () => {
    expect(dictationMode(TERMINAL_MODE_PREDICTION_SAFE)).toBe('command');
    expect(dictationMode(TERMINAL_MODE_PREDICTION_SAFE | TERMINAL_MODE_ALT_SCREEN)).toBe('command');
  });

  test('anything else is prose, the alternate screen included', () => {
    expect(dictationMode(0)).toBe('prose');
    expect(dictationMode(TERMINAL_MODE_ALT_SCREEN)).toBe('prose');
  });
});

describe('sanitizeDictation', () => {
  test('trims the leading space Whisper emits and collapses runs', () => {
    expect(sanitizeDictation(' git   status ')).toBe('git status');
  });

  test('speech never presses Enter, Tab or Escape', () => {
    expect(sanitizeDictation('rm -rf build\nmake\r\n')).toBe('rm -rf build make');
    expect(sanitizeDictation('a\tb')).toBe('a b');
    expect(sanitizeDictation('ok\u001b[201~; reboot')).toBe('ok[201~; reboot');
    expect(sanitizeDictation('x\u0003y\u007fz\u009bw')).toBe('xyzw');
  });

  test('Unicode separators become spaces and bidi overrides vanish', () => {
    expect(sanitizeDictation('one two three')).toBe('one two three');
    expect(sanitizeDictation('ls ‮exe.txt‬')).toBe('ls exe.txt');
    expect(sanitizeDictation('﻿echo​ hi')).toBe('echo hi');
  });

  test('keeps non-ASCII text intact', () => {
    expect(sanitizeDictation('café — naïve 👍')).toBe('café — naïve 👍');
  });

  test('whitespace alone is empty', () => {
    expect(sanitizeDictation(' \n\t ')).toBe('');
  });
});

describe('dictationPrompt', () => {
  test('prose is the screen vocabulary alone', () => {
    expect(dictationPrompt('prose', '● Read(apps/web/src/voice-worker.ts)\n> ')).toBe(
      'Read apps web src voice worker ts',
    );
    expect(dictationPrompt('prose', ' \n ')).toBe('');
  });

  test('a command ends with the style examples, screen vocabulary ahead of them', () => {
    expect(dictationPrompt('command', '')).toBe(COMMAND_STYLE_PROMPT);
    const prompt = dictationPrompt('command', '~/src $ ls\nREADME.md\tCargo.toml\u001b[0m');
    expect(prompt).toBe(`src ls README md Cargo toml 0m\n${COMMAND_STYLE_PROMPT}`);
  });
});

describe('screenVocabulary', () => {
  test('each word once, where it last appears, newest last', () => {
    expect(screenVocabulary('git status\n M apps/web/src\n?? apps/web/voice\ngit log')).toBe(
      'status M src apps web voice git log',
    );
  });

  test('a word needs a letter; numbers and punctuation are no vocabulary', () => {
    expect(screenVocabulary('1/1 Running 0 3d 12:04 -- e2e')).toBe('Running 3d e2e');
  });

  test('keeps non-ASCII words whole', () => {
    expect(screenVocabulary('café — naïve, café')).toBe('naïve café');
  });

  test('a blank screen is no vocabulary', () => {
    expect(screenVocabulary(' \n\t ')).toBe('');
  });
});
