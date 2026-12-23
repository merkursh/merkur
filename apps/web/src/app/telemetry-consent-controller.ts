import { action, createOptimistic, createSignal, onCleanup } from 'solid-js';

import { ABANDONED, type Answer, done, refused } from '../lib/submission';

/**
 * 'unknown' until this signed-in lifetime's device-events stream states the
 * account's consent; 'unchosen' while the account has not answered. Only 'on'
 * reports anything.
 */
export type TelemetryConsentState = 'unknown' | 'unchosen' | 'on' | 'off';

/**
 * The account's performance-reporting consent as this page knows it.
 *
 * The server is the only source: the stream states it, and a choice made here
 * takes effect when the PUT answers with what was stored, never before. One
 * choice is in flight at a time, and signing out abandons it.
 */
export function createTelemetryConsentController(options: {
  getAccessToken(): string | null;
  save(token: string, enabled: boolean, signal: AbortSignal): Promise<{ enabled: boolean }>;
  applyEnabled(enabled: boolean): void;
}) {
  const [consent, setConsent] = createSignal<TelemetryConsentState>('unknown');
  /** The answer being saved, from the press until the PUT settles; reverts by itself. */
  const [pending, setPending] = createOptimistic<boolean | null>(null);
  const [lastFailed, setFailed] = createSignal(false);
  // Reporting follows the server's statement in the same turn it arrives, not at
  // the next flush: it is a side effect, not state anything renders.
  let enabled = false;
  /** The choice in flight; signing out abandons it. */
  let request: AbortController | null = null;

  function state(value: boolean | null): void {
    setConsent(value === null ? 'unchosen' : value ? 'on' : 'off');
    apply(value === true);
  }

  function apply(next: boolean): void {
    if (enabled === next) return;
    enabled = next;
    options.applyEnabled(next);
  }

  /** Lets go of the choice in flight and stops reporting. */
  function abandon(): void {
    const previous = request;
    request = null;
    previous?.abort();
    apply(false);
  }

  function reset(): void {
    abandon();
    setFailed(false);
    setConsent('unknown');
  }

  function receive(value: boolean | null | undefined): void {
    if (value === undefined) reset();
    else state(value);
  }

  /** What the server stored, a PUT that did not store it, or one signing out abandoned. */
  async function send(
    token: string,
    next: boolean,
    signal: AbortSignal,
  ): Promise<Answer<'unsaved', boolean>> {
    try {
      return done((await options.save(token, next, signal)).enabled);
    } catch {
      return signal.aborted ? ABANDONED : refused('unsaved');
    }
  }

  const save = action(function* (token: string, next: boolean, current: AbortController) {
    setPending(next);
    const answer: Answer<'unsaved', boolean> = yield send(token, next, current.signal);
    // Signing out took the choice away while it was in flight: nothing to say.
    if (request !== current || answer.kind === 'abandoned') return;
    request = null;
    setFailed(answer.kind === 'refused');
    if (answer.kind === 'done') state(answer.value);
  });

  function choose(next: boolean): Promise<void> {
    if (request !== null) return Promise.resolve();
    const token = options.getAccessToken();
    if (token === null) return Promise.resolve();
    const current = new AbortController();
    request = current;
    return save(token, next, current);
  }

  // The state goes with its owner, and Solid refuses a write to it from here.
  onCleanup(abandon);
  return {
    consent,
    pending,
    /** The last choice failed; not while the next one is in flight. */
    failed: () => pending() === null && lastFailed(),
    isEnabled: () => enabled,
    receive,
    choose,
    reset,
  };
}
