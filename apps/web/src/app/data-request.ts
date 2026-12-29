import { createLogger } from '@merkur/logger';
import type { AccountExport, DataRequestStatus } from '@merkur/shared/api-schema';
import { type Accessor, createOptimistic, refresh } from 'solid-js';

import {
  completeDataRequest,
  dataExportLink,
  extendDataRequest,
  fetchAccountExport,
  fetchDataRequest,
  startDataRequest,
} from '../api';
import { isApiError } from '../lib/api-error';
import { readForAccount, rememberAnswer, screenLifetime, startingFrom } from '../lib/skeleton-hold';
import type { BoxSnapshotsSource } from './box-snapshots';

const logger = createLogger('data-request');

const NONE: DataRequestStatus = {
  requestedAt: null,
  transitionEndsAt: null,
  transitionExtended: false,
  infeasibleReason: null,
  retrievalEndsAt: null,
  completedAt: null,
  items: [],
};

const lastStatus = rememberAnswer<DataRequestStatus>();

export interface DataRequest {
  /** The transfer, as an async read: under `<Loading>` until it first lands. */
  readonly status: Accessor<DataRequestStatus>;
  refresh(): void;
  /**
   * Opens a transfer; resolves `started`, `no_plan` when the account has no
   * running plan to transfer from, or `failed`.
   */
  start(): Promise<'started' | 'no_plan' | 'failed'>;
  /** Extends the transition, once, to `until`; resolves whether the server took it. */
  extend(until: number): Promise<boolean>;
  /** Tells the server the switch is done, which ends the plan; resolves whether it took it. */
  complete(): Promise<boolean>;
  /** A short-lived link that downloads one ready disk image, or null if none was given. */
  link(exportId: string): Promise<string | null>;
  /** The account document, or null if it could not be read. */
  accountDocument(): Promise<AccountExport | null>;
}

/**
 * The account's data transfer, for the account screen that shows it and warns
 * before a deletion would end it: read while that screen is mounted, and read
 * again on every change it makes, since the server decides every date in it. The account's snapshot source supplies
 * the account and its token: the transfer covers exactly those snapshots.
 */
export function createDataRequest(source: () => BoxSnapshotsSource): DataRequest {
  const [status, setStatus] = createOptimistic<DataRequestStatus>(
    (previous) => {
      const { account, authorize } = source();
      return readForAccount(
        previous,
        account(),
        NONE,
        (_current, signal) => authorize(signal, (token) => fetchDataRequest(token, signal)),
        lastStatus,
      );
    },
    startingFrom(lastStatus, () => source().account()),
  );

  const lifetime = {
    signal: screenLifetime(
      (listener) => source().onChanged(listener),
      () => refresh(status),
    ),
  };

  /**
   * Runs one change and shows the server's answer; resolves null when it was
   * taken, else the code the server refused it with (`request_failed` when it
   * gave none).
   */
  const change = async (
    event: string,
    request: (token: string, signal: AbortSignal) => Promise<DataRequestStatus>,
  ): Promise<string | null> => {
    lastStatus.forget();
    try {
      const next = await source().authorize(lifetime.signal, (token) =>
        request(token, lifetime.signal),
      );
      setStatus(next);
      refresh(status);
      return null;
    } catch (error) {
      logger.warn(event, { error: String(error) });
      return isApiError(error) ? error.code : 'request_failed';
    }
  };

  return {
    status,
    refresh: () => refresh(status),
    async start() {
      const refusal = await change('data_request_failed', startDataRequest);
      if (refusal === null) return 'started';
      return refusal === 'no_plan' ? 'no_plan' : 'failed';
    },
    extend: async (until) =>
      (await change('data_request_extend_failed', (token, signal) =>
        extendDataRequest(token, until, signal),
      )) === null,
    complete: async () =>
      (await change('data_request_complete_failed', completeDataRequest)) === null,
    async link(exportId) {
      try {
        return await source().authorize(lifetime.signal, (token) =>
          dataExportLink(token, exportId, lifetime.signal),
        );
      } catch (error) {
        logger.warn('data_export_link_failed', { error: String(error) });
        return null;
      }
    },
    async accountDocument() {
      try {
        return await source().authorize(lifetime.signal, (token) =>
          fetchAccountExport(token, lifetime.signal),
        );
      } catch (error) {
        logger.warn('account_export_failed', { error: String(error) });
        return null;
      }
    },
  };
}
