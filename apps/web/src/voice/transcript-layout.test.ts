import { describe, expect, test } from 'bun:test';
import { layoutTranscript } from './transcript-layout';

/** Every character is 10 px wide. */
const measure = (text: string): number => Array.from(text).length * 10;

function text(lines: ReturnType<typeof layoutTranscript>): string[] {
  return lines.map((line) =>
    line.map((run) => (run.tentative ? `(${run.text})` : run.text)).join(' '),
  );
}

describe('transcript layout', () => {
  test('settled words come first, tentative after, wrapped at spaces', () => {
    const lines = layoutTranscript('git commit', 'dash m fix', 90, measure);
    expect(text(lines)).toEqual(['git', 'commit', '(dash) (m)', '(fix)']);
    expect(lines[2]?.map((run) => run.x)).toEqual([0, 50]);
  });

  test('a word wider than a line breaks between code points', () => {
    const lines = layoutTranscript('cd', '~/src/merkür/apps', 60, measure);
    expect(text(lines)).toEqual(['cd', '(~/src/)', '(merkür)', '(/apps)']);
  });

  test('no text is no lines', () => {
    expect(layoutTranscript('', '', 100, measure)).toEqual([]);
  });
});
