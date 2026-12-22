import { sessionValue } from '@merkur/browser-storage';
import { APP_BILLING_PARAMETER, type WaitlistRoom } from '@merkur/shared/api-schema';

import { STORAGE_NAMES } from '../lib/storage-names';

/** The query parameter the website's waitlist links open the app with: `/?waitlist=ultra`. */
export const WAITLIST_PARAMETER = 'waitlist';

/**
 * What an address opened from outside the app asks of the account once it is
 * signed in: the website's waitlist dialog asks to join a sold-out room's
 * waitlist (`/go/waitlist-<room>`, `apps/site/server/site-server.ts`), and
 * the waitlist's email, once that room is held, asks for Billing
 * (`/?billing`, `room-waitlist.ts`).
 */
export type Arrival = WaitlistRoom | 'billing';

/** Where this tab keeps an arrival until it is signed in. */
export interface ArrivalKeeper {
  read(): Arrival | null;
  write(arrival: Arrival): boolean;
}

/**
 * The arrival this tab has not acted on yet. Session storage, so a reload
 * before the account is signed in (the update prompt taken mid-sign-up) still
 * has it, and the tab's end forgets it.
 */
export const pendingArrival: ArrivalKeeper & { remove(): void } = sessionValue<Arrival>(
  STORAGE_NAMES.pending_arrival,
  (value) => (value === 'ultra' || value === 'mini' || value === 'billing' ? value : null),
);

/**
 * Takes what the address asks for out of it, once, and keeps it (`kept`)
 * until it is acted on: the parameters are dropped from the address before
 * anything renders, so a copied link does not carry them. Returns the
 * arrival this tab holds: the address's, or the one kept from before a reload.
 */
export function takeArrival(
  location: Pick<Location, 'pathname' | 'search' | 'hash'>,
  history: Pick<History, 'replaceState'>,
  kept: ArrivalKeeper,
): Arrival | null {
  const query = new URLSearchParams(location.search);
  const room = query.get(WAITLIST_PARAMETER);
  const billing = query.has(APP_BILLING_PARAMETER);
  if (room === null && !billing) return kept.read();
  query.delete(WAITLIST_PARAMETER);
  query.delete(APP_BILLING_PARAMETER);
  const rest = query.toString();
  history.replaceState(
    null,
    '',
    `${location.pathname}${rest === '' ? '' : `?${rest}`}${location.hash}`,
  );
  const asked = room === 'ultra' || room === 'mini' ? room : null;
  const arrival = asked ?? (billing ? 'billing' : null);
  if (arrival === null) return kept.read();
  kept.write(arrival);
  return arrival;
}
