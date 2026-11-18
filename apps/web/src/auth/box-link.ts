import { decodeBase64Url, decodeBase64UrlExact, encodeBase64Url } from './encoding';

/** FIPS 203 ML-KEM-1024 encapsulation-key size. */
const BOX_HOST_KEY_BYTES = 1_568;
const BOX_HOST_KEY_ENV = 'VITE_MERKUR_BOX_HOST_KEY';

/**
 * A request for a hosted box's link code that only this browser can read.
 * `ciphertext` goes to the server with the create request; `open` reads the
 * box host's sealed answer, once.
 */
export interface BoxLinkRequest {
  readonly ciphertext: string;
  open(sealedLinkCode: string): string;
}

/**
 * Seals a link request to the box host's key this build pins. The server
 * relays the request and the answer and learns neither the code nor any key
 * that opens it, so it cannot answer the box's link claim with a daemon key of
 * its own. A build without the pin cannot create boxes.
 */
export async function requestBoxLink(boxId: string, origin: string): Promise<BoxLinkRequest> {
  // Vite replaces it with the build's string, or leaves it undefined.
  const configured: string | undefined = import.meta.env.VITE_MERKUR_BOX_HOST_KEY;
  if (configured === undefined || configured === '') {
    throw new Error(`${BOX_HOST_KEY_ENV} is required to create boxes`);
  }
  const boxHostKey = decodeBase64UrlExact(configured, BOX_HOST_KEY_BYTES, 'pinned box host key');
  const { BoxLinkRequest } = await import('../../../../packages/e2e-wasm/pkg/e2e_wasm.js');
  const { loadE2eWasmModule } = await import('../lib/e2e-wasm-module');
  await loadE2eWasmModule();
  const randomness = crypto.getRandomValues(new Uint8Array(32));
  const request = new BoxLinkRequest(boxHostKey, boxId, origin, randomness);
  return {
    ciphertext: encodeBase64Url(request.ciphertext),
    open(sealedLinkCode) {
      try {
        return request.open(decodeBase64Url(sealedLinkCode));
      } finally {
        request.free();
      }
    },
  };
}
