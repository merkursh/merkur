import { describe, expect, test } from 'bun:test';
import { interfaceLocale } from './locale';

describe('the interface locale', () => {
  test('is the first English the reader lists', () => {
    expect(interfaceLocale(['ru-RU', 'en-US', 'en-GB'])).toBe('en-US');
    expect(interfaceLocale(['en'])).toBe('en');
  });

  test('is day-first English for a reader who lists none', () => {
    expect(interfaceLocale(['ru-RU', 'es'])).toBe('en-GB');
    expect(interfaceLocale([])).toBe('en-GB');
  });

  test('takes no other language for English', () => {
    expect(interfaceLocale(['enm'])).toBe('en-GB');
  });
});
