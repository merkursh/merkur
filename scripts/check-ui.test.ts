import { describe, expect, test } from 'bun:test';

import { findHoverViolations, findTsxViolations, openingTags } from './check-ui';

function rules(source: string): string[] {
  return findTsxViolations('fixture.tsx', source).map((violation) => violation.rule);
}

describe('opening tags', () => {
  test('reads attributes through expressions, strings and comments', () => {
    const tags = openingTags(
      `<button class={['btn', { on: a > b }]} onClick={() => run('>')} // a > comment\n disabled>x</button>`,
    );
    expect(tags.map((tag) => tag.name)).toEqual(['button']);
    expect(tags[0]?.text.endsWith('disabled>')).toBe(true);
  });

  test('a comparison is not a tag', () => {
    expect(openingTags('const x = a <b && c;').map((tag) => tag.name)).toEqual([]);
  });
});

describe('disabled', () => {
  test('a button disabled while busy is a violation', () => {
    expect(rules('<button type="button" disabled={pending()}>Save</button>')).toEqual(['disabled']);
  });

  test('aria-disabled is the way', () => {
    expect(rules('<button aria-disabled={ariaBool(pending())}>Save</button>')).toEqual([]);
  });

  test('a reason at the spot excuses it', () => {
    expect(
      rules(
        '// ui-allow disabled: nothing to act on, never reached\n<button disabled={empty()}>Revoke all</button>',
      ),
    ).toEqual([]);
  });
});

describe('truncate', () => {
  test('clipped text with no way to read it whole', () => {
    expect(rules('<span class="block truncate">{name}</span>')).toEqual(['truncate']);
    expect(rules('<p class="row-name">{name}</p>')).toEqual(['truncate']);
    expect(rules("<p class={['line-clamp-2', { on: x }]}>{name}</p>")).toEqual(['truncate']);
  });

  test('watched or tooltipped text passes', () => {
    expect(rules('<span ref={clip.watch} class="truncate">{name}</span>')).toEqual([]);
    expect(rules('<span ref={truncatedTooltip(() => name)} class="truncate">x</span>')).toEqual([]);
  });

  test('a class that merely contains the word does not count', () => {
    expect(rules('<span class="no-truncate-here">x</span>')).toEqual([]);
  });
});

describe('composite widgets', () => {
  test('a tablist without roving focus', () => {
    expect(rules('<div role="tablist" aria-label="Sections">')).toEqual(['composite']);
  });

  test('a tablist with roving focus', () => {
    expect(rules('<div role="tablist" ref={rovingFocus({ axis: \'horizontal\' })}>')).toEqual([]);
  });
});

describe('title and live regions', () => {
  test('a title attribute on an element', () => {
    expect(rules('<button title="Log out">x</button>')).toEqual(['title']);
    expect(rules('<Component title="Sheet" />')).toEqual([]);
  });

  test('role alert with aria-live', () => {
    expect(rules('<p role="alert" aria-live="polite">x</p>')).toEqual(['live-region']);
  });
});

describe('hover', () => {
  test('an ungated hover rule', () => {
    const found = findHoverViolations('a.css', '.x { color: red; }\n.x:hover { color: blue; }');
    expect(found.map((violation) => violation.line)).toEqual([2]);
  });

  test('a hover rule inside the gate', () => {
    expect(
      findHoverViolations(
        'a.css',
        '@media (hover: hover) and (pointer: fine) {\n  .x:hover { color: blue; }\n}',
      ),
    ).toEqual([]);
  });

  test('a hover rule in another media block is still ungated', () => {
    expect(
      findHoverViolations('a.css', '@media (max-width: 700px) {\n  .x:hover { color: blue; }\n}'),
    ).toHaveLength(1);
  });
});
