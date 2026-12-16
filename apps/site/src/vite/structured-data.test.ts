import { describe, expect, test } from 'bun:test';
import { plainText, structuredData } from './structured-data';

const PAGE = `<meta name="description" content="A terminal &amp; more.">
<details id="a" class="q" data-question>
  <summary><span class="q-text">Can it see my <b>terminal</b>?</span><i class="q-mark" aria-hidden="true">+</i></summary>
  <p>No. It forwards <code>sealed</code> frames &lt;only&gt;.</p>
</details>`;

describe('structured data', () => {
  test('describes the page with the page’s own description, questions and answers', () => {
    const script = structuredData(PAGE, 'https://merkur.sh', '10');
    expect(script.startsWith('<script type="application/ld+json">')).toBe(true);
    const graph = JSON.parse(script.slice(script.indexOf('>') + 1, script.lastIndexOf('<'))) as {
      '@graph': Record<string, unknown>[];
    };
    const app = graph['@graph'].find((node) => node['@type'] === 'SoftwareApplication');
    expect(app).toMatchObject({
      url: 'https://merkur.sh/',
      description: 'A terminal & more.',
      offers: { price: '10', priceCurrency: 'USD' },
    });
    const faq = graph['@graph'].find((node) => node['@type'] === 'FAQPage');
    expect(faq).toMatchObject({
      mainEntity: [
        {
          name: 'Can it see my terminal?',
          acceptedAnswer: { text: 'No. It forwards sealed frames <only>.' },
        },
      ],
    });
  });

  test('a price reads as the page shows it before it knows where its visitor is billed', () => {
    expect(
      plainText(
        'Pro is <span class="price"><span class="price-usd">$10</span><span class="price-eur">€10</span></span><span class="price-aside"> (€10 in Europe)</span> a month<span class="plan-eur"><span class="price-aside">€10 in Europe</span><span class="price-local">Your local price</span></span>.',
      ),
    ).toBe('Pro is $10 (€10 in Europe) a month€10 in Europe.');
  });

  test('a plan reads as on sale, as the page offers it before it knows the room left', () => {
    expect(
      plainText(
        'Mini boxes, at $10 a month each<span class="sold-out sold-out-boxes">, sold out for now</span>. <span class="sold-out sold-out-ultra">Sold out for now.</span>Choose Ultra',
      ),
    ).toBe('Mini boxes, at $10 a month each. Choose Ultra');
  });

  test('nothing in an answer can close the script it is written into', () => {
    const body = structuredData(PAGE, 'https://merkur.sh', '10').slice(35, -9);
    expect(body).not.toContain('<');
  });

  test('a page with no description or no questions stops the build', () => {
    expect(() => structuredData('<p>nothing</p>', 'https://merkur.sh', '10')).toThrow(
      'no description',
    );
    expect(() =>
      structuredData('<meta name="description" content="x">', 'https://merkur.sh', '10'),
    ).toThrow('no questions');
  });
});
