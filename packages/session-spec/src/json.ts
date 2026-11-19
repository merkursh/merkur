/**
 * A strict JSON reader for §3.3: it keeps each number's source text, so "no fraction or
 * exponent" is checkable, and it refuses duplicate object keys, on which the spec is silent.
 */

import { refuse } from './bytes';

export type JsonValue =
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'number'; readonly raw: string }
  | { readonly kind: 'bool'; readonly value: boolean }
  | { readonly kind: 'null' }
  | { readonly kind: 'array'; readonly items: readonly JsonValue[] }
  | { readonly kind: 'object'; readonly entries: ReadonlyMap<string, JsonValue> };

export function parseStrictJson(text: string): JsonValue {
  let index = 0;
  const whitespace = (): void => {
    while (index < text.length && ' \t\n\r'.includes(text.charAt(index))) index += 1;
  };
  const value = (depth: number): JsonValue => {
    if (depth > 16) refuse('json depth');
    whitespace();
    const char = text.charAt(index);
    if (char === '{') {
      index += 1;
      const entries = new Map<string, JsonValue>();
      whitespace();
      if (text.charAt(index) === '}') {
        index += 1;
        return { kind: 'object', entries };
      }
      for (;;) {
        whitespace();
        if (text.charAt(index) !== '"') refuse('json key');
        const key = string();
        whitespace();
        if (text.charAt(index) !== ':') refuse('json colon');
        index += 1;
        if (entries.has(key)) refuse('json duplicate key');
        entries.set(key, value(depth + 1));
        whitespace();
        const next = text.charAt(index);
        index += 1;
        if (next === '}') return { kind: 'object', entries };
        if (next !== ',') refuse('json object');
      }
    }
    if (char === '[') {
      index += 1;
      const items: JsonValue[] = [];
      whitespace();
      if (text.charAt(index) === ']') {
        index += 1;
        return { kind: 'array', items };
      }
      for (;;) {
        items.push(value(depth + 1));
        whitespace();
        const next = text.charAt(index);
        index += 1;
        if (next === ']') return { kind: 'array', items };
        if (next !== ',') refuse('json array');
      }
    }
    if (char === '"') return { kind: 'string', value: string() };
    for (const [literal, parsed] of [
      ['true', { kind: 'bool', value: true }],
      ['false', { kind: 'bool', value: false }],
      ['null', { kind: 'null' }],
    ] as const) {
      if (text.startsWith(literal, index)) {
        index += literal.length;
        return parsed;
      }
    }
    const match = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(text.slice(index));
    if (match === null) refuse('json value');
    index += match[0].length;
    return { kind: 'number', raw: match[0] };
  };
  const string = (): string => {
    const start = index;
    index += 1;
    for (;;) {
      if (index >= text.length) refuse('json string');
      const char = text.charAt(index);
      if (char === '"') break;
      if (char === '\\') index += 1;
      else if (char.charCodeAt(0) < 0x20) refuse('json control');
      index += 1;
    }
    index += 1;
    try {
      // A scanned `"…"` literal parses to a string or throws on a bad escape.
      return String(JSON.parse(text.slice(start, index)));
    } catch (error) {
      if (error instanceof SyntaxError) refuse('json escape');
      throw error;
    }
  };
  const result = value(0);
  whitespace();
  if (index !== text.length) refuse('json trailing');
  return result;
}

export const MAX_SAFE = Number.MAX_SAFE_INTEGER;

/** A non-negative JSON integer with no fraction or exponent, `≤ 2^53 − 1`. */
export function jsonInteger(value: JsonValue | undefined): number {
  if (value?.kind !== 'number' || !/^(?:0|[1-9][0-9]*)$/.test(value.raw)) refuse('json integer');
  const parsed = Number(value.raw);
  if (!Number.isSafeInteger(parsed)) refuse('json integer range');
  return parsed;
}

export function jsonString(value: JsonValue | undefined): string {
  if (value?.kind !== 'string') refuse('json string type');
  return value.value;
}

export function jsonBool(value: JsonValue | undefined): boolean {
  if (value?.kind !== 'bool') refuse('json bool type');
  return value.value;
}

export function jsonObject(value: JsonValue | undefined): ReadonlyMap<string, JsonValue> {
  if (value?.kind !== 'object') refuse('json object type');
  return value.entries;
}

/** Requires exactly `keys`, in any order. */
export function exactKeys(entries: ReadonlyMap<string, JsonValue>, keys: readonly string[]): void {
  if (entries.size !== keys.length) refuse('json key set');
  for (const key of keys) if (!entries.has(key)) refuse('json key set');
}
