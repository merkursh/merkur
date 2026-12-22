import { describe, expect, test } from 'bun:test';
import {
  CUPERTINO_PORTRAIT_PROFILE,
  classifyKeyboardTouch,
  createKeyboardSpatialPrior,
  type ResolvedKeyboardGeometry,
  solveKeyboardGeometry,
} from '@merkur/keyboard';
import { TERMINAL_US_LAYOUT } from '@merkur/keyboard/layouts/terminal-us';
import { readKeyboardLanguageModel } from './keyboard-language-model';
import { type KeyboardPrior, loadKeyboardPrior } from './keyboard-prior';

function layer(id: string): ResolvedKeyboardGeometry {
  return solveKeyboardGeometry(TERMINAL_US_LAYOUT, id, 402, 3, CUPERTINO_PORTRAIT_PROFILE);
}

const alpha = layer('alpha');
const numbers = layer('numbers');

function typeText(prior: KeyboardPrior, text: string): void {
  for (const character of text) prior.type(character);
}

function logPrior(prior: KeyboardPrior, id: string, geometry = alpha): number {
  const key = geometry.keys.find((candidate) => candidate.definition.id === id);
  if (key === undefined) throw new Error(`missing key ${id}`);
  return prior.forGeometry(geometry)[key.index] ?? Number.NaN;
}

/** The key a tap `share` of the way from one key's centre to another's types. */
function tapBetween(
  prior: KeyboardPrior,
  geometry: ResolvedKeyboardGeometry,
  from: string,
  to: string,
  share: number,
): string | undefined {
  const centre = (id: string) => {
    const rect = geometry.keys.find((key) => key.definition.id === id)?.rect;
    if (rect === undefined) throw new Error(`missing key ${id}`);
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  };
  const start = centre(from);
  const end = centre(to);
  const x = start.x + (end.x - start.x) * share;
  const y = start.y + (end.y - start.y) * share;
  const index = classifyKeyboardTouch(
    geometry,
    createKeyboardSpatialPrior(geometry),
    x,
    y,
    x,
    y,
    x,
    y,
    0,
    prior.forGeometry(geometry),
    CUPERTINO_PORTRAIT_PROFILE.priorWeight,
  );
  return index === null ? undefined : geometry.keys[index]?.definition.id;
}

/** Difference between the likeliest and the least likely letter, in nats. */
function spread(prior: KeyboardPrior): number {
  const letters = [...prior.forGeometry(alpha)].filter((value) => !Number.isNaN(value));
  return Math.max(...letters) - Math.min(...letters);
}

describe('keyboard prior', () => {
  test('a tap that slips past the boundary types the letter the text calls for', async () => {
    const prior = await loadKeyboardPrior();
    typeText(prior, 'can yo');
    expect(tapBetween(prior, alpha, 'key-u', 'key-i', 0.54)).toBe('key-u');
    prior.startLine();
    typeText(prior, 'git comm');
    expect(tapBetween(prior, alpha, 'key-i', 'key-u', 0.54)).toBe('key-i');
  });

  test('a question mark after a question is not read as the comma beside it', async () => {
    const prior = await loadKeyboardPrior();
    typeText(prior, 'how are you');
    expect(tapBetween(prior, numbers, 'question', 'comma', 0.45)).toBe('question');
  });

  test('Backspace returns to exactly the context before the erased letters', async () => {
    const prior = await loadKeyboardPrior();
    typeText(prior, 'please ch');
    const before = [...prior.forGeometry(alpha)];
    typeText(prior, 'rx');
    expect([...prior.forGeometry(alpha)]).not.toEqual(before);
    prior.erase();
    prior.erase();
    expect([...prior.forGeometry(alpha)]).toEqual(before);
  });

  test('a capital is the same context as its letter', async () => {
    const lower = await loadKeyboardPrior();
    const upper = await loadKeyboardPrior();
    typeText(lower, 'yo');
    typeText(upper, 'Yo');
    expect([...upper.forGeometry(alpha)]).toEqual([...lower.forGeometry(alpha)]);
  });

  test('a line that is not language stops being second-guessed, and one that is again is', async () => {
    const prior = await loadKeyboardPrior();
    typeText(prior, 'the quic');
    const language = spread(prior);
    prior.startLine();
    typeText(prior, 'x7qz2kvw9j');
    expect(spread(prior)).toBeLessThan(language / 2);
    typeText(prior, ' and then the quic');
    expect(spread(prior)).toBeGreaterThan(language * 0.8);
  });

  test('forgetting leaves no trace of the line, and says whether there was one', async () => {
    const prior = await loadKeyboardPrior();
    const other = await loadKeyboardPrior();
    typeText(prior, 'secret');
    typeText(other, 'pw');
    expect(prior.forget()).toBe(true);
    expect(other.forget()).toBe(true);
    expect([...prior.forGeometry(alpha)]).toEqual([...other.forGeometry(alpha)]);
    expect(prior.forget()).toBe(false);
    // Nothing is known to be left to erase.
    prior.erase();
    expect([...prior.forGeometry(alpha)]).toEqual([...other.forGeometry(alpha)]);
  });

  test('a line longer than the buffer keeps its context', async () => {
    const long = await loadKeyboardPrior();
    typeText(long, 'and so on '.repeat(60));
    typeText(long, 'please ch');
    const short = await loadKeyboardPrior();
    typeText(short, 'and so on please ch');
    expect(logPrior(long, 'key-e')).toBeCloseTo(logPrior(short, 'key-e'), 1);
  });

  test('a key that types no character has no probability', async () => {
    const prior = await loadKeyboardPrior();
    for (const id of ['backspace', 'shift', 'enter', 'layer-numbers', 'voice']) {
      expect(logPrior(prior, id)).toBeNaN();
    }
    expect(logPrior(prior, 'space')).toBeLessThan(0);
  });
});

test('a truncated language model is refused', () => {
  // One node that claims an entry the data does not hold.
  const bytes = Uint8Array.from([1, 0, 0, 0, 0, 0, 1, 0]);
  expect(() => readKeyboardLanguageModel(' ab', bytes)).toThrow('malformed');
});
