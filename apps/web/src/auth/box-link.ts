import type { BoxHostLink } from '@merkur/shared/api-schema';
import { decodeBase64Url, decodeBase64UrlExact, encodeBase64Url } from './encoding';

/** FIPS 204 ML-DSA-87 public key size: the box-host authority this build pins. */
const AUTHORITY_KEY_BYTES = 2_592;
const AUTHORITY_KEY_ENV = 'VITE_MERKUR_BOX_HOST_AUTHORITY_KEY';
/** FIPS 203 ML-KEM-1024 encapsulation-key size. */
const LINK_KEY_BYTES = 1_568;
/** FIPS 204 ML-DSA-87 signature size. */
const SIGNATURE_BYTES = 4_627;

/**
 * Link requests for a hosted box's code that only this browser can read, one
 * per host the box may be placed on. `links` go to the server with the create
 * request; `open` reads the sealed answer of the host that made the box, once.
 */
export interface BoxLinkRequests {
  readonly links: readonly { readonly hostId: string; readonly ciphertext: string }[];
  /** Opens the answering host's sealed code; every request is wiped either way. */
  open(hostId: string, sealedLinkCode: string): string;
  /** Wipes every request unopened, for a create that failed. Idempotent. */
  dispose(): void;
}

/** A host's link key once its certificate verifies, else null. */
export type CertifiedLinkKey = (host: BoxHostLink, origin: string) => Uint8Array | null;

/**
 * Loads the Wasm module and answers which hosts' link keys the box-host
 * authority this build pins certified, for that host and the app origin. The
 * server serves the keys and cannot forge a certificate, so a key that
 * verifies is the host's own. Throws on a build without the pin.
 */
export async function certifiedLinkKeys(): Promise<CertifiedLinkKey> {
  // Vite replaces it with the build's string, or leaves it undefined.
  const configured: string | undefined = import.meta.env.VITE_MERKUR_BOX_HOST_AUTHORITY_KEY;
  if (configured === undefined || configured === '') {
    throw new Error(`${AUTHORITY_KEY_ENV} is required to reach box hosts`);
  }
  const authority = decodeBase64UrlExact(
    configured,
    AUTHORITY_KEY_BYTES,
    'pinned box host authority',
  );
  const { verifyBoxHostLinkKey } = await import('../../../../packages/e2e-wasm/pkg/e2e_wasm.js');
  const { loadE2eWasmModule } = await import('../lib/e2e-wasm-module');
  await loadE2eWasmModule();
  /** Whether the authority certified `linkKey` for this host and origin; Wasm throws when not. */
  const certifies = (
    hostId: string,
    origin: string,
    linkKey: Uint8Array,
    signature: Uint8Array,
  ): boolean => {
    try {
      verifyBoxHostLinkKey(authority, hostId, origin, linkKey, signature);
      return true;
    } catch {
      return false;
    }
  };
  return (host, origin) => {
    const linkKey = decodeBase64UrlExact(host.linkKey, LINK_KEY_BYTES, 'box host link key');
    const signature = decodeBase64UrlExact(
      host.linkKeySignature,
      SIGNATURE_BYTES,
      'box host link key certificate',
    );
    return certifies(host.id, origin, linkKey, signature) ? linkKey : null;
  };
}

/**
 * Seals a link request to each host whose link key the box-host authority this
 * build pins certified for that host and `origin`. The server serves the keys
 * and relays the requests and the answer, and can neither forge a certificate
 * nor read the code, so it cannot answer the box's link claim with a daemon
 * key of its own. A host whose certificate does not verify is left out; with
 * none left, or a build without the pin, no box can be created.
 */
export async function requestBoxLinks(
  hosts: readonly BoxHostLink[],
  boxId: string,
  origin: string,
  onUncertified: (hostId: string) => void,
): Promise<BoxLinkRequests> {
  const certified = await certifiedLinkKeys();
  const { BoxLinkRequest } = await import('../../../../packages/e2e-wasm/pkg/e2e_wasm.js');
  const requests = new Map<string, InstanceType<typeof BoxLinkRequest>>();
  const free = () => {
    for (const request of requests.values()) request.free();
    requests.clear();
  };
  // A host listed twice is a server out of contract: nothing is sealed for it.
  if (new Set(hosts.map((host) => host.id)).size !== hosts.length) {
    throw new Error('the box host list names a host twice');
  }
  try {
    for (const host of hosts) {
      const linkKey = certified(host, origin);
      if (linkKey === null) {
        onUncertified(host.id);
        continue;
      }
      const randomness = crypto.getRandomValues(new Uint8Array(32));
      requests.set(host.id, new BoxLinkRequest(linkKey, boxId, origin, randomness));
    }
  } catch (error) {
    free();
    throw error;
  }
  if (requests.size === 0) throw new Error('no box host has a certified link key');
  return {
    links: Array.from(requests, ([hostId, request]) => ({
      hostId,
      ciphertext: encodeBase64Url(request.ciphertext),
    })),
    open(hostId, sealedLinkCode) {
      try {
        const request = requests.get(hostId);
        if (request === undefined) throw new Error('the box came from a host it was not asked of');
        return request.open(decodeBase64Url(sealedLinkCode));
      } finally {
        free();
      }
    },
    dispose: free,
  };
}
