import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import type { Figure } from '../content/figures';
import {
  codecSquaresStyle,
  fillPageFacts,
  readPlanFacts,
  readReleaseFingerprint,
  readTrial,
} from './page-facts';
import { readSiteApiOrigin, readSiteEnvironment } from './site-environment';

const repo = (path: string): string =>
  fileURLToPath(new URL(`../../../../${path}`, import.meta.url));

describe('the build environment', () => {
  test('the origins default to production', () => {
    expect(readSiteEnvironment({})).toEqual({
      siteOrigin: 'https://merkur.sh',
      appOrigin: 'https://app.merkur.sh',
    });
  });

  test('an origin is a bare https origin, or plain http on loopback', () => {
    const env = {};
    expect(() => readSiteEnvironment({ ...env, MERKUR_SITE_ORIGIN: 'https://merkur.sh/' })).toThrow(
      'bare https origin',
    );
    expect(() =>
      readSiteEnvironment({ ...env, MERKUR_SITE_API_ORIGIN: 'http://app.merkur.sh' }),
    ).toThrow('bare https origin');
    expect(
      readSiteEnvironment({ ...env, MERKUR_SITE_API_ORIGIN: 'http://127.0.0.1:3100' }).appOrigin,
    ).toBe('http://127.0.0.1:3100');
  });

  test('the server build reads the API origin the pages were built against', () => {
    expect(readSiteApiOrigin({})).toBe('https://app.merkur.sh');
    expect(readSiteApiOrigin({ MERKUR_SITE_API_ORIGIN: 'http://127.0.0.1:3100' })).toBe(
      'http://127.0.0.1:3100',
    );
    expect(() => readSiteApiOrigin({ MERKUR_SITE_API_ORIGIN: 'https://app.merkur.sh/' })).toThrow(
      'bare https origin',
    );
  });
});

describe('facts read from their sources', () => {
  test('the release fingerprint is the one SECURITY.md publishes', () => {
    const fingerprint = readReleaseFingerprint(readFileSync(repo('SECURITY.md'), 'utf8'));
    expect(fingerprint).toMatch(/^[0-9a-f]{8}( [0-9a-f]{8}){7}$/);
    expect(() => readReleaseFingerprint('## Release key\n\nnone here\n')).toThrow(
      'no release-key fingerprint',
    );
  });

  test("the trial's machines and days are the server's", () => {
    const schema = readFileSync(repo('packages/shared/src/api-schema.ts'), 'utf8');
    expect(readTrial(schema)).toEqual({ machines: 3, days: 7 });
    const table = [
      'export const TRIAL_MS = 5 * 24 * 60 * 60 * 1000;',
      'export const PLAN_MACHINES: Readonly<Record<BillingPlan, number>> = {\n  trial: 2,',
    ].join('\n');
    expect(readTrial(table)).toEqual({ machines: 2, days: 5 });
    expect(() => readTrial('const PLAN_MACHINES = {\n  trial: 3,')).toThrow('no trial');
  });

  test("the pricing section's figures are the server's own plan table", () => {
    const facts = readPlanFacts(readFileSync(repo('packages/shared/src/api-schema.ts'), 'utf8'));
    expect(facts.machines.pro).toBe(3);
    expect(facts.machines.ultra).toBeGreaterThan(facts.machines.pro);
    for (const price of Object.values(facts.price)) expect(price).toBeGreaterThan(0);
    expect(facts.price.machine).toBeLessThan(facts.price.pro);
    expect(facts.large.vcpus).toBe(2 * facts.standard.vcpus);
    expect(facts.small.vcpus * 2).toBe(facts.standard.vcpus);
    expect(facts.refundDays).toBeGreaterThan(0);
    expect(facts.mini.vcpus * 2).toBe(facts.small.vcpus);
    // Ultra's pool is four quarters, each with its own snapshots.
    expect(facts.price.pro).toBeLessThan(facts.price.ultra);
    expect(facts.snapshots.count % 4).toBe(0);
    expect(facts.snapshots.gigabytes).toBeGreaterThan(0);
    expect(() => readPlanFacts('export const PLAN_MACHINES = {}')).toThrow('PLAN_MACHINES');
  });

  test('the codec squares take their sides from the sizes the mz figure prints', () => {
    const figure = (values: Record<string, string>): Figure => ({
      id: 'mz',
      text: '',
      ledger: '',
      values,
      caption: { measurement: '', environment: 'lab', version: '', sample: '', date: '' },
    });
    // A quarter of raw's bytes is half its side, a ninth a third.
    expect(codecSquaresStyle([figure({ raw: '36.0 MB', zstd: '9.0 MB', mz: '4.0 MB' })])).toBe(
      '<style>.mz-squares{--mz-zstd-side:50.00%;--mz-mz-side:33.33%}</style>',
    );
    expect(() => codecSquaresStyle([figure({ raw: '36.0 MB', zstd: '9.0 MB' })])).toThrow(
      'prints no size as mz',
    );
  });
});

describe('filling a page', () => {
  const facts = new Map([
    ['site.host', { text: 'Mac "home" <1>' }],
    ['site.mark', { html: '<rect/>' }],
  ]);

  test('text is escaped, drawn markup is not', () => {
    expect(fillPageFacts('[[site.host]] [[site.mark]]', facts, '/')).toBe(
      'Mac &quot;home&quot; &lt;1&gt; <rect/>',
    );
  });

  test('a name with no fact, or any name left over, stops the build', () => {
    expect(() => fillPageFacts('[[site.user]]', facts, '/security.html')).toThrow(
      '/security.html names [[site.user]], no such fact',
    );
    expect(() => fillPageFacts('[[ site.host ]]', facts, '/')).toThrow('which is not a fact');
  });
});
