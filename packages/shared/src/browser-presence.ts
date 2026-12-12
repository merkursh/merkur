import { isRecord } from './parsing';

export const BROWSER_EVENT_PRESENCE = 'browser-presence';
/** Definitive loss of the event connection's browser delegation; payload is JSON null. */
export const BROWSER_EVENT_SESSION_ENDED = 'browser-session-ended';
/**
 * Another browser of this account signed in or was revoked; payload is JSON
 * null. The list itself is fetched, not carried: the event says only that the
 * one a browser may be showing is no longer current.
 */
export const BROWSER_EVENT_SESSIONS_CHANGED = 'browser-sessions-changed';
/**
 * The account's secret profiles or a box's secret delivery changed (a profile
 * saved, a box's key announced, a delivery applied); payload is JSON null. As
 * with sessions, the state is fetched, not carried.
 */
export const BROWSER_EVENT_SECRETS_CHANGED = 'secrets-changed';
/** The message on a browser's presence channel that becomes `secrets-changed`. */
export const SECRETS_CHANGED_SIGNAL = '{"secretsChanged":true}';
/**
 * Paddle reported something of the account's subscription (a payment, a
 * change, its end); payload is JSON null. The plan is fetched, not carried.
 */
export const BROWSER_EVENT_BILLING_CHANGED = 'billing-changed';
/** The message on a browser's presence channel that becomes `billing-changed`. */
export const BILLING_CHANGED_SIGNAL = '{"billingChanged":true}';
/** Account telemetry consent; payload is JSON true, false or null (not yet chosen). */
export const BROWSER_EVENT_ACCOUNT_TELEMETRY = 'account-telemetry';

/** Absolute, ephemeral browser connectivity; independent of device-list cursors. */
export interface BrowserPresenceFrame {
  readonly activeDelegationIds: readonly string[];
}

export function isBrowserPresenceFrame(value: unknown): value is BrowserPresenceFrame {
  return (
    isRecord(value) &&
    Object.keys(value).length === 1 &&
    Array.isArray(value.activeDelegationIds) &&
    value.activeDelegationIds.length <= 256 &&
    value.activeDelegationIds.every(
      (id) => typeof id === 'string' && id.length > 0 && id.length <= 128,
    ) &&
    new Set(value.activeDelegationIds).size === value.activeDelegationIds.length
  );
}
