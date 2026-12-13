/**
 * `pageFacts()`: fills every non-figure name in the pages from the file that
 * states it, so no page types a fact that has a source.
 *
 * - `release.fingerprint`: the release key's fingerprint from `SECURITY.md`.
 * - `limit.*`: the machine limit as the server enforces it.
 * - `site.origin`, `site.host`, `app.origin`, `app.host`: the
 *   build's environment (`site-environment.ts`).
 * - `strip.*`: the still of a mock terminal's traffic strip (`link-strip.ts`).
 * - `sim.*`: the commands the "Feels local" terminal types (`sim-script.ts`).
 * - `part.header`, `part.footer`, `part.blogFooter`: the markup pages share
 *   (`src/parts/`).
 * - `blog.link`, `blog.footLink`: the header's and the footer's links to the
 *   blog, in a build that has one.
 * - `legal.privacy`, `legal.terms`: the text of the app's own legal pages.
 * - `color.ground`: the ground token, for the `theme-color` meta.
 * - `retrograde.*`: the still of the sky on the page for an address with
 *   nothing at it (`retrograde-still.ts`).
 * - `codec.squares`: the sides of the codec section's squares, from the `mz`
 *   figure (`content/figures.ts`).
 *
 * A name with no fact stops the build, and so does a fact whose source is
 * missing or malformed. Loaded by Vite's config bundler: relative imports,
 * builtins and the workspace's own packages only.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { COLORS } from '@merkur/quicksilver/tokens';
import type { Plugin } from 'vite';

import { FIGURES, type Figure } from '../content/figures';
import { stripStill } from '../link-strip';
import { simScriptMarkup } from '../sim-script';
import { escapeHtml } from './html';
import { retrogradeStill } from './retrograde-still';
import type { SiteEnvironment } from './site-environment';
import { STRUCTURED_DATA_MARK, structuredData } from './structured-data';

/** A fact is text (escaped where it lands) or markup the build drew itself. */
type Fact = { readonly text: string } | { readonly html: string };

/** The release key's fingerprint, the one `SECURITY.md` asks a first install to compare. */
export function readReleaseFingerprint(securityMarkdown: string): string {
  const section = securityMarkdown.split(/^## /m).find((part) => part.startsWith('Release key'));
  const fingerprint =
    section === undefined ? undefined : /```\n([0-9a-f ]+)\n```/.exec(section)?.[1];
  if (fingerprint === undefined || !/^[0-9a-f]{8}( [0-9a-f]{8}){7}$/.test(fingerprint)) {
    throw new Error(
      'page facts: SECURITY.md has no release-key fingerprint under "## Release key"',
    );
  }
  return fingerprint;
}

const NUMBER_WORDS = [
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
];

/** The free plan's machine limit, read from the table the server enforces plans with. */
export function readMachineLimit(schemaSource: string): {
  line: string;
  value: number;
  word: string;
} {
  const match = /^export const PLAN_MACHINES\b[^{]*\{\n {2}free: (\d+),$/m.exec(schemaSource);
  const value = match === null ? undefined : Number(match[1]);
  const word = value === undefined ? undefined : NUMBER_WORDS[value];
  if (match === null || value === undefined || word === undefined) {
    throw new Error('page facts: no single-digit free plan in PLAN_MACHINES in api-schema.ts');
  }
  return { line: match[0], value, word };
}

/** The plans, prices and box sizes the pricing section states, read from the server's own table. */
export interface PlanFacts {
  readonly machines: { readonly free: number; readonly pro: number; readonly ultra: number };
  /** The monthly price, the same figure in US dollars and, in Europe, in euros. */
  readonly price: { readonly pro: number; readonly ultra: number; readonly pool: number };
  readonly mini: BoxSpec;
  readonly small: BoxSpec;
  readonly standard: BoxSpec;
  readonly large: BoxSpec;
  readonly refundDays: number;
  /** What each plan's room includes, in quarter pools (`PLAN_QUARTER_POOLS`), and its snapshots. */
  readonly snapshots: {
    readonly pro: { readonly count: number; readonly gigabytes: number };
    readonly ultra: { readonly count: number; readonly gigabytes: number };
  };
}

interface BoxSpec {
  readonly vcpus: number;
  readonly memoryGiB: number;
  readonly diskGiB: number;
}

/** The first match of `pattern` in `source` as numbers, or the build stops naming what it missed. */
function numbers(source: string, pattern: RegExp, what: string): number[] {
  const match = pattern.exec(source);
  if (match === null) throw new Error(`page facts: no ${what} in api-schema.ts`);
  return match.slice(1).map((value) => Number(value.replaceAll('_', '')));
}

export function readPlanFacts(schemaSource: string): PlanFacts {
  const [free = 0, pro = 0, ultra = 0] = numbers(
    schemaSource,
    /^export const PLAN_MACHINES\b[^{]*\{\n {2}free: (\d+),\n {2}pro: (\d+),\n {2}ultra: (\d+),$/m,
    'PLAN_MACHINES',
  );
  const [pricePro = 0, priceUltra = 0, pricePool = 0] = numbers(
    schemaSource,
    /^export const MONTHLY_PRICE = \{ pro: (\d+), ultra: (\d+), pool: (\d+) \} as const;$/m,
    'MONTHLY_PRICE',
  );
  const size = (name: string) => {
    const [vcpus = 0, memoryGiB = 0, diskGiB = 0] = numbers(
      schemaSource,
      new RegExp(`^ {2}${name}: \\{ vcpus: (\\d+), memoryGiB: (\\d+), diskGiB: (\\d+) \\},$`, 'm'),
      `${name} in BOX_SIZE_SPECS`,
    );
    return { vcpus, memoryGiB, diskGiB };
  };
  const [refundDays = 0] = numbers(
    schemaSource,
    /^export const REFUND_WINDOW_MS = (\d+) \* 24 \* 60 \* 60 \* 1000;$/m,
    'REFUND_WINDOW_MS',
  );
  const [, quartersPro = 0, quartersUltra = 0] = numbers(
    schemaSource,
    /^export const PLAN_QUARTER_POOLS\b[^{]*\{\n {2}free: (\d+),\n {2}pro: (\d+),\n {2}ultra: (\d+),$/m,
    'PLAN_QUARTER_POOLS',
  );
  const [count = 0] = numbers(
    schemaSource,
    /^export const SNAPSHOTS_PER_QUARTER_POOL = (\d+);$/m,
    'SNAPSHOTS_PER_QUARTER_POOL',
  );
  const [bytes = 0] = numbers(
    schemaSource,
    /^export const SNAPSHOT_BYTES_PER_QUARTER_POOL = ([\d_]+);$/m,
    'SNAPSHOT_BYTES_PER_QUARTER_POOL',
  );
  const snapshotsOf = (quarters: number) => ({
    count: quarters * count,
    gigabytes: (quarters * bytes) / 1e9,
  });
  return {
    machines: { free, pro, ultra },
    price: { pro: pricePro, ultra: priceUltra, pool: pricePool },
    mini: size('mini'),
    small: size('small'),
    standard: size('standard'),
    large: size('large'),
    refundDays,
    snapshots: { pro: snapshotsOf(quartersPro), ultra: snapshotsOf(quartersUltra) },
  };
}

/**
 * The text of one of the app's legal pages: its `<main>`, less that page's own
 * footer. The app serves these pages to its users; the site sets the same text
 * in its own layout, so the two cannot say different things.
 */
export function readLegalBody(html: string): string {
  const main = /<main>([\s\S]*?)<\/main>/.exec(html)?.[1];
  if (main === undefined) throw new Error('page facts: a legal page has no <main>');
  return main.replace(/<footer>[\s\S]*?<\/footer>/, '').trim();
}

/**
 * The codec section's squares as a stylesheet. Raw's square is the box, and
 * zstd's and MZ's sides are the roots of their shares of raw, read from the
 * sizes the `mz` figure prints, so the picture moves with the numbers it draws.
 */
export function codecSquaresStyle(figures: readonly Figure[]): string {
  const values = figures.find((figure) => figure.id === 'mz')?.values;
  const megabytes = (key: string): number => {
    const size = Number.parseFloat(values?.[key] ?? '');
    if (!(size > 0)) throw new Error(`page facts: the mz figure prints no size as ${key}`);
    return size;
  };
  const side = (key: string): string =>
    `${(Math.sqrt(megabytes(key) / megabytes('raw')) * 100).toFixed(2)}%`;
  return `<style>.mz-squares{--mz-zstd-side:${side('zstd')};--mz-mz-side:${side('mz')}}</style>`;
}

export interface PageFactPaths {
  /** `apps/site`. */
  readonly siteRoot: string;
  /** The repository root. */
  readonly repoRoot: string;
  /** Whether the build has a blog, so the header and the footer link to it. */
  readonly blog: boolean;
}

/** The markup pages share, by the name a page asks for it with, to its file in `src/parts/`. */
const PARTS = {
  header: 'header.html',
  footer: 'footer.html',
  blogFooter: 'blog-footer.html',
} as const;

/**
 * The header's link to the blog, in its row of links and again in its narrow
 * menu; a build with no blog has nothing to link to.
 */
const BLOG_LINK = '<a href="/blog">Blog</a>';
/** The footer's link to the blog. */
const BLOG_FOOT_LINK = '<a href="/blog">Blog</a>';

/** The contact page, and the footer's link to it as `src/parts/footer.html` opens it. */
const CONTACT_PAGE = '/contact.html';
const CONTACT_LINK = '<a href="/contact">';

export function collectPageFacts(
  paths: PageFactPaths,
  environment: SiteEnvironment,
): Map<string, Fact> {
  const fingerprint = readReleaseFingerprint(
    readFileSync(join(paths.repoRoot, 'SECURITY.md'), 'utf8'),
  );
  const schema = readFileSync(join(paths.repoRoot, 'packages/shared/src/api-schema.ts'), 'utf8');
  const limit = readMachineLimit(schema);
  const plans = readPlanFacts(schema);
  const legal = (page: string): Fact => ({
    html: readLegalBody(
      readFileSync(join(paths.repoRoot, 'apps/web/public/legal', `${page}.html`), 'utf8'),
    ),
  });
  const sky = retrogradeStill();
  const facts = new Map<string, Fact>([
    ['retrograde.stars', { html: sky.stars }],
    ['retrograde.line', { text: sky.line }],
    ['retrograde.lit', { text: sky.lit }],
    ['retrograde.tail', { html: sky.tail }],
    ['legal.privacy', legal('privacy')],
    ['legal.terms', legal('terms')],
    ['site.origin', { text: environment.siteOrigin }],
    ['site.host', { text: new URL(environment.siteOrigin).host }],
    ['app.origin', { text: environment.appOrigin }],
    ['app.host', { text: new URL(environment.appOrigin).host }],
    ['strip.desk', { html: stripStill('Mac.bbrouter', 104, 22) }],
    ['strip.phone', { html: stripStill('phone', 72, 22) }],
    ['sim.wide', { html: simScriptMarkup('wide') }],
    ['sim.narrow', { html: simScriptMarkup('narrow') }],
    ['color.ground', { text: COLORS.ground }],
    ['release.fingerprint', { text: fingerprint }],
    ['limit.line', { text: limit.line }],
    ['limit.value', { text: String(limit.value) }],
    ['limit.word', { text: limit.word }],
    ['plan.pro.machines', { text: String(plans.machines.pro) }],
    ['plan.ultra.machines', { text: String(plans.machines.ultra) }],
    ['plan.pro.price', { text: String(plans.price.pro) }],
    ['plan.ultra.price', { text: String(plans.price.ultra) }],
    ['plan.pool.price', { text: String(plans.price.pool) }],
    [
      'plan.pool.spec',
      {
        text: `${plans.standard.vcpus} vCPU · ${plans.standard.memoryGiB} GB · ${plans.standard.diskGiB} GB`,
      },
    ],
    [
      'plan.large.spec',
      {
        text: `${plans.large.vcpus} vCPU · ${plans.large.memoryGiB} GB · ${plans.large.diskGiB} GB`,
      },
    ],
    ['plan.refund.days', { text: String(plans.refundDays) }],
    [
      'plan.mini.spec',
      {
        text: `${plans.mini.vcpus} vCPU · ${plans.mini.memoryGiB} GB · ${plans.mini.diskGiB} GB`,
      },
    ],
    [
      'plan.small.spec',
      {
        text: `${plans.small.vcpus} vCPU · ${plans.small.memoryGiB} GB · ${plans.small.diskGiB} GB`,
      },
    ],
    [
      'plan.pro.snapshots',
      {
        text: `${plans.snapshots.pro.count} snapshots, up to ${plans.snapshots.pro.gigabytes} GB`,
      },
    ],
    [
      'plan.ultra.snapshots',
      {
        text: `${plans.snapshots.ultra.count} snapshots, up to ${plans.snapshots.ultra.gigabytes} GB`,
      },
    ],
    ['blog.link', { html: paths.blog ? BLOG_LINK : '' }],
    ['blog.footLink', { html: paths.blog ? BLOG_FOOT_LINK : '' }],
    ['codec.squares', { html: codecSquaresStyle(FIGURES) }],
  ]);
  // A part names facts of its own, so it is filled before any page asks for it.
  for (const [part, name] of Object.entries(PARTS)) {
    const file = `src/parts/${name}`;
    facts.set(`part.${part}`, {
      html: fillPageFacts(readFileSync(join(paths.siteRoot, file), 'utf8'), facts, file),
    });
  }
  return facts;
}

const FACT_NAME = /\[\[([a-z]+(?:\.[A-Za-z0-9]+)+)\]\]/g;

/** Fills every fact name in `html`; any name left over, known or not, stops the build. */
export function fillPageFacts(
  html: string,
  facts: ReadonlyMap<string, Fact>,
  page: string,
): string {
  const filled = html.replace(FACT_NAME, (whole, name: string) => {
    const fact = facts.get(name);
    if (fact === undefined) throw new Error(`page facts: ${page} names ${whole}, no such fact`);
    return 'html' in fact ? fact.html : escapeHtml(fact.text);
  });
  const leftover = /\[\[[^\]]*\]\]/.exec(filled);
  if (leftover !== null)
    throw new Error(`page facts: ${page} names ${leftover[0]}, which is not a fact`);
  return filled;
}

/** `link` (one opening `<a …>` tag and its text) marked as the current page's. */
function currentLink(link: string): string {
  const end = link.indexOf('>');
  return `${link.slice(0, end)} aria-current="page"${link.slice(end)}`;
}

export function pageFacts(paths: PageFactPaths, environment: SiteEnvironment): Plugin {
  let facts: Map<string, Fact> | null = null;
  return {
    name: 'merkur-site-page-facts',
    buildStart() {
      facts = null;
    },
    transformIndexHtml: {
      order: 'pre',
      handler(html, context) {
        facts ??= collectPageFacts(paths, environment);
        const named = fillPageFacts(html, facts, context.path);
        // On a page of the blog the header's links to it are the current ones,
        // and on the contact page the footer's.
        const filled = context.path.startsWith('/blog')
          ? named.replaceAll(BLOG_LINK, currentLink(BLOG_LINK))
          : context.path === CONTACT_PAGE
            ? named.replace(CONTACT_LINK, currentLink(CONTACT_LINK))
            : named;
        return filled.includes(STRUCTURED_DATA_MARK)
          ? filled.replace(STRUCTURED_DATA_MARK, structuredData(filled, environment.siteOrigin))
          : filled;
      },
    },
  };
}
