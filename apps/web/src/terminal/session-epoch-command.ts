import type { WorkerCommand } from '../terminal-worker-protocol';

type SessionEpochCommand = Extract<WorkerCommand, { kind: 'session_epoch' }>;

const SESSION_EPOCH: SessionEpochCommand = Object.freeze({ kind: 'session_epoch' });

export interface SessionEpochCommandGate<TReport> {
  /**
   * Main's epoch for this fence. Returns the worker's first-display report for
   * the same fence when it arrived first and was held, or null.
   */
  notify(displayRingFenceToken: number | null): TReport | null;
  /** Mark the worker ready and deliver one fence for every epoch it missed. */
  markReady(): void;
  /** The transport's display-ring fence of the newest epoch, which the worker also holds. */
  currentFenceToken(): number | null;
  /**
   * The worker's first display of the lineage `frameFenceToken` fences: true
   * when that is main's current epoch. The worker reads the fence from the
   * display ring and can paint before main hears the same fence from the
   * transport, and it reports each fence's first display once, so a report for
   * a fence main has not reached is held for the `notify` that brings it.
   */
  firstDisplay(frameFenceToken: number, report: TReport): boolean;
}

/**
 * Level-triggered session-epoch fencing for a starting terminal: epochs that
 * arrive before the worker is ready collapse into the one fence it receives
 * once it is, and the transport's fence token is kept for matching the
 * worker's first-display reports.
 */
export function createSessionEpochCommandGate<TReport>(
  post: (command: SessionEpochCommand) => void,
): SessionEpochCommandGate<TReport> {
  let ready = false;
  let pending = false;
  let requestedFenceToken: number | null = null;
  let heldFenceToken: number | null = null;
  let heldReport: TReport | null = null;

  return {
    notify(displayRingFenceToken): TReport | null {
      requestedFenceToken = displayRingFenceToken;
      if (!ready) {
        pending = true;
      } else {
        post(SESSION_EPOCH);
      }
      if (heldFenceToken === null || heldFenceToken !== displayRingFenceToken) return null;
      const report = heldReport;
      heldFenceToken = null;
      heldReport = null;
      return report;
    },

    markReady(): void {
      ready = true;
      if (!pending) return;
      pending = false;
      post(SESSION_EPOCH);
    },

    currentFenceToken(): number | null {
      return requestedFenceToken;
    },

    firstDisplay(frameFenceToken, report): boolean {
      if (frameFenceToken === requestedFenceToken) {
        heldFenceToken = null;
        heldReport = null;
        return true;
      }
      // Fence tokens only grow within a transport: a report behind main's
      // fence is a superseded lineage's and is never shown.
      if (requestedFenceToken !== null && frameFenceToken < requestedFenceToken) return false;
      heldFenceToken = frameFenceToken;
      heldReport = report;
      return false;
    },
  };
}
