/**
 * The context prior the keyboard engine scores taps against: how likely each
 * key is next, given the line typed so far.
 *
 * Two parts. The language model says how likely a character is in English prose
 * and shell commands. The belief says how far to trust it on this line. A
 * password, a hash or an identifier is not language, and there a confident
 * model turns right taps into wrong ones, so every committed character is also
 * evidence: the belief is the posterior probability that the model, rather than
 * an even spread over the alphabet, is producing this line.
 *
 * The line is held in memory while it is typed, as the correction analysis
 * holds it, and dropped at Enter or at any input the keyboard did not make.
 */
import type { ResolvedKeyboardGeometry } from '@merkur/keyboard';
import {
  type KeyboardLanguageModel,
  LINE_START,
  readKeyboardLanguageModel,
} from './keyboard-language-model';

/** Belief in the language model before a line has shown anything. */
const INITIAL_BELIEF = 0.85;
/**
 * Chance per character that the line changes kind, as a command does where a
 * hash is pasted into it by hand. It keeps the belief from ever settling, so a
 * line that turns back into language is believed again within a word.
 */
const BELIEF_SWITCH = 0.03;
/** Symbols kept of a line. The model reads four; the rest is for Backspace. */
const LINE_CAPACITY = 256;

export interface KeyboardPrior {
  /** The keyboard committed this printable character. */
  type(character: string): void;
  /** The keyboard committed Backspace. */
  erase(): void;
  /** Enter: whatever is typed next begins a line. */
  startLine(): void;
  /**
   * Something else changed the line, so what precedes the next key is unknown.
   * True when that dropped any context.
   */
  forget(): boolean;
  /**
   * Log-probability per key of `geometry`, NaN for a key with no character. The
   * array belongs to the geometry and is refilled by the next call for it.
   */
  forGeometry(geometry: ResolvedKeyboardGeometry): Float64Array;
}

let shippedModel: Promise<KeyboardLanguageModel> | null = null;

/**
 * A prior over the shipped model, whose data is a chunk of its own: only a
 * device that shows the on-screen keyboard fetches and decodes it, once a page.
 */
export async function loadKeyboardPrior(): Promise<KeyboardPrior> {
  shippedModel ??= import('./keyboard-language-model-data').then((data) =>
    readKeyboardLanguageModel(
      data.KEYBOARD_LANGUAGE_MODEL_ALPHABET,
      decodeBase64(data.KEYBOARD_LANGUAGE_MODEL_DATA),
    ),
  );
  return createKeyboardPrior(await shippedModel);
}

function decodeBase64(encoded: string): Uint8Array {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

interface GeometryPrior {
  /** Symbol each key types, or -1. */
  readonly symbols: Int16Array;
  readonly logPrior: Float64Array;
}

export function createKeyboardPrior(model: KeyboardLanguageModel): KeyboardPrior {
  const symbolOf = new Map<string, number>();
  for (let index = 1; index < model.alphabet.length; index += 1) {
    symbolOf.set(model.alphabet[index] ?? '', index);
  }
  const uniform = 1 / (model.alphabet.length - 1);
  const line = new Uint8Array(LINE_CAPACITY);
  /** Belief after the first `n` symbols, so Backspace restores it exactly. */
  const beliefs = new Float64Array(LINE_CAPACITY + 1);
  const next = new Float64Array(model.alphabet.length);
  const byGeometry = new WeakMap<ResolvedKeyboardGeometry, GeometryPrior>();
  let length = 0;
  startLine();

  function predict(): void {
    model.predict(line, length, next);
  }

  function startLine(): void {
    line[0] = LINE_START;
    length = 1;
    beliefs[1] = INITIAL_BELIEF;
    predict();
  }

  function forget(): boolean {
    if (length === 0) return false;
    length = 0;
    beliefs[0] = INITIAL_BELIEF;
    predict();
    return true;
  }

  function type(character: string): void {
    const symbol = symbolOf.get(character.toLowerCase());
    if (symbol === undefined) {
      forget();
      return;
    }
    const belief = beliefs[length] ?? INITIAL_BELIEF;
    const byModel = belief * (next[symbol] ?? 0);
    const posterior = byModel / (byModel + (1 - belief) * uniform);
    if (length === LINE_CAPACITY) {
      const kept = LINE_CAPACITY / 2;
      line.copyWithin(0, LINE_CAPACITY - kept);
      beliefs.copyWithin(0, LINE_CAPACITY - kept);
      length = kept;
    }
    line[length] = symbol;
    length += 1;
    beliefs[length] = posterior * (1 - BELIEF_SWITCH) + INITIAL_BELIEF * BELIEF_SWITCH;
    predict();
  }

  function erase(): void {
    // Nothing known to erase: an empty line stays empty, and an unknown one
    // stays unknown.
    if (length === 0 || line[length - 1] === LINE_START) return;
    length -= 1;
    predict();
  }

  function forGeometry(geometry: ResolvedKeyboardGeometry): Float64Array {
    let prior = byGeometry.get(geometry);
    if (prior === undefined) {
      const symbols = new Int16Array(geometry.keys.length).fill(-1);
      for (const key of geometry.keys) {
        const value = key.definition.value;
        if (value?.length === 1) symbols[key.index] = symbolOf.get(value.toLowerCase()) ?? -1;
      }
      prior = { symbols, logPrior: new Float64Array(geometry.keys.length) };
      byGeometry.set(geometry, prior);
    }
    const belief = beliefs[length] ?? INITIAL_BELIEF;
    const floor = (1 - belief) * uniform;
    for (let index = 0; index < prior.symbols.length; index += 1) {
      const symbol = prior.symbols[index] ?? -1;
      prior.logPrior[index] =
        symbol < 0 ? Number.NaN : Math.log(belief * (next[symbol] ?? 0) + floor);
    }
    return prior.logPrior;
  }

  return { type, erase, startLine, forget, forGeometry };
}
