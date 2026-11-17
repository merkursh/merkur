import { describe, expect, test } from 'bun:test';

import { labelLines, middleEllipsis } from './link-hover-layer';

describe('middleEllipsis', () => {
  test('a URL that fits is left whole', () => {
    expect(middleEllipsis('https://example.com/a', 40)).toBe('https://example.com/a');
  });

  test('keeps scheme, host and the last segment, cutting the path between', () => {
    const url = `https://example.com/${'dir/'.repeat(20)}final-segment`;
    const cut = middleEllipsis(url, 50);
    expect(cut).toHaveLength(50);
    expect(cut.startsWith('https://example.com/')).toBe(true);
    expect(cut.endsWith('…/final-segment')).toBe(true);
  });

  test('cuts a long query before it gives up the last segment', () => {
    const url = `https://example.com/${'dir/'.repeat(20)}callback?code=${'x'.repeat(80)}`;
    const cut = middleEllipsis(url, 50);
    expect(cut).toHaveLength(50);
    expect(cut.startsWith('https://example.com/')).toBe(true);
    expect(cut.endsWith('…/callback…')).toBe(true);
  });

  test('a short path keeps all of itself and the start of its query', () => {
    const url = `https://example.com/short?${'y'.repeat(100)}`;
    expect(middleEllipsis(url, 50)).toBe(`${url.slice(0, 49)}…`);
  });

  test('a URL with no host keeps its start', () => {
    const url = `mailto:someone@example.com?body=${'w'.repeat(60)}`;
    expect(middleEllipsis(url, 30)).toBe(`${url.slice(0, 29)}…`);
  });
});

describe('labelLines', () => {
  test('hard-wraps a target that fits in three lines', () => {
    expect(labelLines('https://links.e2e.invalid/osc8-target', 20)).toEqual([
      'https://links.e2e.in',
      'valid/osc8-target',
    ]);
  });

  test('never draws more than three lines', () => {
    const lines = labelLines(`https://example.com/${'p'.repeat(400)}/end`, 20);
    expect(lines).toHaveLength(3);
    expect(lines.join('')).toHaveLength(60);
  });
});
