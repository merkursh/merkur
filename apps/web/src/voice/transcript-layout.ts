/**
 * Line breaking for the dictation transcript, which is drawn on an
 * OffscreenCanvas (the UI contract keeps text off the DOM over the terminal).
 * Words wrap at spaces; a word wider than a line (a long path in command mode)
 * breaks between characters.
 */

export interface TranscriptRun {
  readonly text: string;
  /** Still free to change: drawn dimmer. */
  readonly tentative: boolean;
}

export interface PlacedRun extends TranscriptRun {
  /** Left edge in the line, CSS px. */
  readonly x: number;
}

export type TranscriptLine = readonly PlacedRun[];

/**
 * Lines of `settled` then `tentative` text no wider than `width`, each word
 * placed at its x. `measure` is the canvas's text width in CSS px.
 */
export function layoutTranscript(
  settled: string,
  tentative: string,
  width: number,
  measure: (text: string) => number,
): TranscriptLine[] {
  const space = measure(' ');
  const lines: PlacedRun[][] = [];
  let line: PlacedRun[] = [];
  let x = 0;

  function place(text: string, textWidth: number, isTentative: boolean): void {
    const start = line.length === 0 ? 0 : x + space;
    if (line.length > 0 && start + textWidth > width) {
      lines.push(line);
      line = [];
      x = 0;
      place(text, textWidth, isTentative);
      return;
    }
    line.push({ text, tentative: isTentative, x: start });
    x = start + textWidth;
  }

  function placeWord(word: string, isTentative: boolean): void {
    const wordWidth = measure(word);
    if (wordWidth <= width) {
      place(word, wordWidth, isTentative);
      return;
    }
    // Longer than a line: the longest prefixes that fit, one line each, cut
    // between code points.
    let rest = Array.from(word);
    while (rest.length > 0) {
      let take = rest.length;
      while (take > 1 && measure(rest.slice(0, take).join('')) > width) take -= 1;
      const piece = rest.slice(0, take).join('');
      if (line.length > 0) {
        lines.push(line);
        line = [];
        x = 0;
      }
      place(piece, measure(piece), isTentative);
      rest = rest.slice(take);
    }
  }

  for (const word of settled.split(' ')) if (word.length > 0) placeWord(word, false);
  for (const word of tentative.split(' ')) if (word.length > 0) placeWord(word, true);
  if (line.length > 0) lines.push(line);
  return lines;
}
