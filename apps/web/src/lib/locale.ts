/**
 * The locale dates and numbers are written in: English, as every word around
 * them is, so a sentence never carries a month in another language. Which
 * English is the reader's own when the browser lists one, for its order and
 * clock; otherwise the day comes first and the clock has 24 hours.
 */
export function interfaceLocale(languages: readonly string[]): string {
  return languages.find((language) => /^en\b/i.test(language)) ?? 'en-GB';
}

/** Bun, which runs the unit tests, has a `navigator` without languages. */
export const LOCALE = interfaceLocale(navigator.languages ?? []);
