/**
 * The Cloudflare Worker on `merkur.sh/*` (`infra/site-edge.tf`): passes every
 * request on to the cache and the site unchanged, and reports what it counts
 * (`count.ts`) to Rybbit after the answer has gone, so a visitor never waits
 * on the count and a count that fails costs the visitor nothing.
 *
 * `scripts/tofu.sh` builds it into `infra/.build/site-edge.js`, the module
 * OpenTofu uploads.
 */
import { countOf, trackBody } from './count';

interface SiteEdgeEnvironment {
  /** Rybbit's origin, which takes `/api/track`. */
  readonly RYBBIT_ORIGIN: string;
  /** The website's site in Rybbit. */
  readonly RYBBIT_SITE_ID: string;
  /** A Rybbit API key that may only ingest (`ingest:write`). */
  readonly RYBBIT_INGEST_KEY: string;
}

/** The part of Cloudflare's execution context the Worker uses. */
interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

/** Rybbit answers well under a second; a count is abandoned rather than held open. */
const REPORT_TIMEOUT_MS = 5_000;

export default {
  async fetch(
    request: Request,
    environment: SiteEdgeEnvironment,
    context: ExecutionContext,
  ): Promise<Response> {
    const response = await fetch(request);
    const count = countOf(request, {
      status: response.status,
      contentType: response.headers.get('content-type'),
    });
    if (count !== null) {
      const body = trackBody(request, count, environment.RYBBIT_SITE_ID);
      context.waitUntil(
        fetch(`${environment.RYBBIT_ORIGIN}/api/track`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${environment.RYBBIT_INGEST_KEY}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(REPORT_TIMEOUT_MS),
        }).then(
          // Drained so the connection is released; a refused count is not retried.
          (answer) => answer.arrayBuffer(),
          // A count that never reached Rybbit is lost: the visit is the visitor's, not the count's.
          () => undefined,
        ),
      );
    }
    return response;
  },
};
