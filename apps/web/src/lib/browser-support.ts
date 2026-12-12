import type { SessionFeature } from '@merkur/shared/api-schema';

let asked: Promise<readonly SessionFeature[]> | null = null;
let known: readonly SessionFeature[] | null = null;

/**
 * What this browser lacks of what a terminal session needs: a WebGPU adapter,
 * which draws the terminal (`renderer-webgpu.ts`), and WebTransport, which
 * carries it (`client-carrier.ts`). Both run in workers and are asked about
 * here, on the main thread: each interface is exposed to windows and dedicated
 * workers alike, and the adapter is the GPU process's answer whichever realm
 * asks for it.
 *
 * A feature test: the user agent decides nothing here. Asked once a page load,
 * since neither answer changes while the page lives.
 */
export function missingSessionFeatures(): Promise<readonly SessionFeature[]> {
  asked ??= readMissing().then((missing) => {
    known = missing;
    return missing;
  });
  return asked;
}

/**
 * The answer `missingSessionFeatures` has settled on, read in the same turn;
 * null until it has one. Opening a machine reads this, so the press that
 * starts a session waits on nothing once boot has asked.
 */
export function knownMissingSessionFeatures(): readonly SessionFeature[] | null {
  return known;
}

async function readMissing(): Promise<readonly SessionFeature[]> {
  const missing: SessionFeature[] = [];
  if (!(await hasWebGpuAdapter())) missing.push('webgpu');
  if (!('WebTransport' in globalThis)) missing.push('webtransport');
  return missing;
}

async function hasWebGpuAdapter(): Promise<boolean> {
  const gpu = navigator.gpu;
  if (gpu === undefined) return false;
  // A browser that will not hand out an adapter refuses with null, or with a
  // rejection: either way the renderer would get none.
  return gpu.requestAdapter().then(
    (adapter) => adapter !== null,
    () => false,
  );
}

/** The website's list of the browsers, and versions, that open sessions. */
export const SUPPORTED_BROWSERS_URL = 'https://merkur.sh/#which-browsers-work';

/** The features a session needs that the browser lacks, named for a reader. */
export function missingFeaturesText(missing: readonly SessionFeature[]): string {
  const names = missing.map((feature) => (feature === 'webgpu' ? 'WebGPU' : 'WebTransport'));
  return names.join(' and ');
}
