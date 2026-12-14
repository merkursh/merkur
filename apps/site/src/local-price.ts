/**
 * Prices as the visitor would pay them. The page is built once for everyone
 * and cached at the edge, so it carries every price in dollars and in euros,
 * and reads, as built, in dollars with the euro price beside it. Once loaded
 * it asks the app server where Paddle bills this visitor
 * (`GET /api/billing/locale`), which asks Paddle's own pricing preview with the
 * visitor's address and keeps nothing.
 *
 * The answer sets `data-billed` on the root, `eur` in Europe and `usd`
 * anywhere else, and the stylesheet shows each price in that currency alone
 * (`site.css`, `.price-*`). A visitor Paddle cannot place, or a lookup that
 * fails, keeps the page as built; a lookup that cannot reach the server is an
 * error in the console, as the checkout page's token read is.
 *
 * What the visitor pays is still Paddle's to say: its checkout bills the
 * billing address's currency and shows the total before payment.
 */

export type Billed = 'eur' | 'usd';

const COUNTRY = /^[A-Z]{2}$/;
const CURRENCY = /^[A-Z]{3}$/;

/** The app server's answer (`BillingLocaleResponse`): nulls for a visitor Paddle cannot place. */
export interface LocaleAnswer {
  readonly country?: string | null;
  readonly currency?: string | null;
}

/**
 * The currency an answer bills the visitor's prices in, or null for an
 * unplaced visitor. Paddle bills Europe in euros and every other country in
 * dollars, or its conversion of them, which its checkout names; so a price
 * reads in euros only there.
 */
export function billedIn(answer: LocaleAnswer): Billed | null {
  // The patterns are the check: a field of any other shape, or none, places nobody.
  const country = String(answer.country ?? '');
  const currency = String(answer.currency ?? '');
  if (!COUNTRY.test(country) || !CURRENCY.test(currency)) return null;
  return currency === 'EUR' ? 'eur' : 'usd';
}

/** Asks where this visitor is billed and, once told, shows the page's prices in that currency. */
export async function showLocalPrices(apiOrigin: string): Promise<void> {
  const response = await fetch(new URL('/api/billing/locale', apiOrigin), {
    credentials: 'omit',
    priority: 'low',
  });
  if (!response.ok) return;
  const answer: LocaleAnswer = await response.json();
  const billed = billedIn(answer);
  if (billed !== null) document.documentElement.dataset.billed = billed;
}
