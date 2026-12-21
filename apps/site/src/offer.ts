/**
 * The pricing section as the visitor is offered it. The page is built once
 * for everyone and cached at the edge, so it carries every price in dollars
 * and in euros, reads, as built, in dollars with the euro price beside it, and
 * offers every plan. Once loaded it asks the app server what this visitor is
 * offered (`GET /api/billing/offer`): where Paddle bills them, which the
 * server asks Paddle's own pricing preview with the visitor's address and
 * keeps nothing of, and how much box room the hosts still have on sale.
 *
 * The answer sets `data-billed` on the root, `eur` in Europe and `usd`
 * anywhere else, and the stylesheet shows each price in that currency alone
 * (`site.css`, `.price-*`). While the hosts have no room for Ultra's pool it
 * sets `data-sold-out`, `ultra`, or `boxes` once not even a Mini box's room is
 * left, and the stylesheet shows, in place of what cannot be bought, its
 * waitlist (`.sold-out-*`, `waitlist.ts`). A
 * visitor Paddle cannot place, or a lookup that fails, keeps the prices as
 * built; a lookup that cannot reach the server is an error in the console, as
 * the checkout page's token read is.
 *
 * What the visitor pays is still Paddle's to say: its checkout bills the
 * billing address's currency and shows the total before payment. And what is
 * on sale is still the server's: the app refuses room the hosts do not have.
 */

export type Billed = 'eur' | 'usd';

/** What cannot be bought now: Ultra's pool, or every box, Mini boxes too. */
export type SoldOut = 'ultra' | 'boxes';

const COUNTRY = /^[A-Z]{2}$/;
const CURRENCY = /^[A-Z]{3}$/;
/** Quarter pools on sale, as the server counts them: up to Ultra's whole pool. */
const ROOM = /^[0-4]$/;

/** The app server's answer (`BillingOfferResponse`): nulls for a visitor Paddle cannot place. */
export interface OfferAnswer {
  readonly country?: string | null;
  readonly currency?: string | null;
  readonly room?: number | null;
}

/**
 * The currency an answer bills the visitor's prices in, or null for an
 * unplaced visitor. Paddle bills Europe in euros and every other country in
 * dollars, or its conversion of them, which its checkout names; so a price
 * reads in euros only there.
 */
export function billedIn(answer: OfferAnswer): Billed | null {
  // The patterns are the check: a field of any other shape, or none, places nobody.
  const country = String(answer.country ?? '');
  const currency = String(answer.currency ?? '');
  if (!COUNTRY.test(country) || !CURRENCY.test(currency)) return null;
  return currency === 'EUR' ? 'eur' : 'usd';
}

/**
 * What an answer says cannot be bought: Ultra while less than its pool is on
 * sale, every box while none is; null while a whole pool is, or for an answer
 * of another shape, which leaves the page offering everything as built.
 */
export function soldOutIn(answer: OfferAnswer): SoldOut | null {
  const room = String(answer.room ?? '');
  if (!ROOM.test(room)) return null;
  if (room === '0') return 'boxes';
  return room === '4' ? null : 'ultra';
}

/** Asks what this visitor is offered and, once told, shows the pricing section that way. */
export async function showOffer(apiOrigin: string): Promise<void> {
  const response = await fetch(new URL('/api/billing/offer', apiOrigin), {
    credentials: 'omit',
    priority: 'low',
  });
  if (!response.ok) return;
  const answer: OfferAnswer = await response.json();
  const root = document.documentElement.dataset;
  const billed = billedIn(answer);
  if (billed !== null) root.billed = billed;
  const soldOut = soldOutIn(answer);
  if (soldOut === null) return;
  root.soldOut = soldOut;
  // The waitlist forms show only now, so only now is their script fetched.
  const { startWaitlists } = await import('./waitlist');
  startWaitlists(apiOrigin);
}
