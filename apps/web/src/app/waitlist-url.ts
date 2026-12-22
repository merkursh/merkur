import { WAITLIST_ROOM_QUARTERS, type WaitedQuarters } from '@merkur/shared/api-schema';

/** The query parameter the website's waitlist links open the app with: `/?waitlist=ultra`. */
export const WAITLIST_PARAMETER = 'waitlist';

/**
 * Takes the room a website visitor asked to wait for out of the address, once.
 *
 * A sold-out plan's waitlist dialog on the website offers an account in place
 * of a mailed code (`/go/waitlist-<room>`, `apps/site/server/site-server.ts`):
 * the app opens on sign-up or sign-in, and the account joins the waitlist as
 * soon as it is signed in. The parameter is dropped from the address before
 * anything renders, so a reload or a copied link does not ask again.
 */
export function takeWaitlistRoom(
  location: Pick<Location, 'pathname' | 'search' | 'hash'>,
  history: Pick<History, 'replaceState'>,
): WaitedQuarters | null {
  const query = new URLSearchParams(location.search);
  const room = query.get(WAITLIST_PARAMETER);
  if (room === null) return null;
  query.delete(WAITLIST_PARAMETER);
  const rest = query.toString();
  history.replaceState(
    null,
    '',
    `${location.pathname}${rest === '' ? '' : `?${rest}`}${location.hash}`,
  );
  return room === 'ultra' || room === 'mini' ? WAITLIST_ROOM_QUARTERS[room] : null;
}
