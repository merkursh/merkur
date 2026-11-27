import type { AppPhase, Route, SettingsTab } from './navigation';

/**
 * The browser tab's title, derived from navigation state.
 *
 * A terminal that lives in a tab competes for the tab strip with every other
 * page the user has open, and a title that is always "Merkur" makes the one
 * they want unfindable among them. Which machine, or which screen, leads —
 * tabs truncate from the end, so the distinguishing half has to come first.
 *
 * Pure and DOM-free for the same reason `navigation.ts` is: what is worth
 * testing here is the wording and the fallbacks, and neither needs a document.
 *
 * Connection status is deliberately absent. It transitions several times
 * across a rebind the app works hard to keep invisible — that is what the
 * overlay grace timers in the controller are for — and a title flickering
 * through "Reconnecting…" would announce in the tab strip exactly what they
 * exist to hide.
 */

const APP_NAME = 'Merkur';

/**
 * A machine is selected but its name has not resolved yet — the terminal route
 * is pushed from the command palette before the device record is in hand.
 */
const UNNAMED_TERMINAL = 'Terminal';

/** The tab bar's own words, so the title and the tab cannot drift apart. */
const SETTINGS_TAB_LABEL: Record<SettingsTab, string> = {
  terminal: 'Terminal',
  keyboard: 'Keyboard',
  sessions: 'Sessions',
  boxes: 'Boxes',
  connections: 'Connections',
  secrets: 'Secrets',
  billing: 'Billing',
  account: 'Account',
};

/** Which card the auth phase is showing. */
export type AuthPage = 'sign-in' | 'code' | 'reset';

/**
 * The pages the auth phase holds besides sign-in, named by what the card asks
 * for. The code step is where a user leaves for their mailbox and comes back,
 * so its tab has to be findable among the others; the reset page is a page of
 * its own with its own heading, and the title repeats it.
 */
const AUTH_PAGE_LABEL: Record<Exclude<AuthPage, 'sign-in'>, string> = {
  code: 'Check your email',
  reset: 'Reset password',
};

export function documentTitle(
  phase: AppPhase,
  authPage: AuthPage,
  route: Route,
  deviceName: string,
): string {
  // Splash and sign-in are the whole page rather than a place within it: the
  // mark is the name.
  if (phase === 'bootstrapping') return APP_NAME;
  if (phase === 'auth') {
    return authPage === 'sign-in' ? APP_NAME : `${AUTH_PAGE_LABEL[authPage]} — ${APP_NAME}`;
  }
  return `${routeLabel(route, deviceName)} — ${APP_NAME}`;
}

/**
 * The same words the "Go to" keybinds in `App.tsx` use for these routes. One
 * vocabulary: a screen the palette calls "Machines" must not be "Devices" in
 * the tab.
 */
function routeLabel(route: Route, deviceName: string): string {
  switch (route.k) {
    case 'devices':
      return 'Machines';
    // The tab names the settings tab, not just "Settings": four tabs open in
    // four browser tabs would otherwise be four identical titles.
    case 'settings':
      return `${SETTINGS_TAB_LABEL[route.tab]} settings`;
    case 'terminal': {
      // Never truncated here. The browser already elides a long tab title, and
      // it does so knowing the width this one actually got.
      const name = deviceName.trim();
      return name.length === 0 ? UNNAMED_TERMINAL : name;
    }
  }
}
