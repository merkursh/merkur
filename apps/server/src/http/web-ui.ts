import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';

import { errorLogContext, type Logger } from '../logger';
import {
  transportWorkerContentSecurityPolicy,
  voiceRealmContentSecurityPolicy,
} from '../middleware/security-headers';

const API_PATH_PREFIX = '/api/';
const API_PATH_ROOT = '/api';
const ACCEPT_ENCODING_HEADER = 'accept-encoding';
const CACHE_CONTROL_HEADER = 'cache-control';
const CONTENT_ENCODING_HEADER = 'content-encoding';
const CONTENT_TYPE_HEADER = 'content-type';
const RANGE_HEADER = 'range';
const VARY_HEADER = 'vary';
const ACCEPT_ENCODING_VARY = 'Accept-Encoding';
const BROTLI_ENCODING = 'br';
const BROTLI_EXTENSION = '.br';
const OCTET_STREAM_CONTENT_TYPE = 'application/octet-stream';
const SLASH = '/';

// Vite emits content-hashed names for main/chunks/css/emitted assets
// (e.g. main.D4x1qGZk.js) — same URL always means same bytes.
const HASHED_ASSET_PATTERN = /\.[A-Za-z0-9_-]{8}\.[a-z0-9]+$/;
const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';
// The HTML shell and the service worker gate deploy rollout; always revalidate.
const NO_CACHE_CONTROL = 'no-cache';
// Unhashed-but-mutable files (manifest, icons): the service
// worker is their real cache; bound browser-cache staleness for non-SW loads.
const SHORT_CACHE_CONTROL = 'public, max-age=300';
const SERVICE_WORKER_PATH = '/sw.js';
const CONTENT_SECURITY_POLICY_HEADER = 'Content-Security-Policy';
const NODE_ENV_PRODUCTION = 'production';
// Vite emits the transport worker as a content-hashed asset entry. It is the
// only realm that dials WebTransport, so it is the only response that carries
// the broader connect-src; the terminal worker does no networking and must keep
// the document policy.
const TRANSPORT_WORKER_ASSET_PATTERN = /^\/assets\/transport-worker-[A-Za-z0-9_-]+\.js$/;
const TRANSPORT_WORKER_CSP = transportWorkerContentSecurityPolicy(
  process.env.NODE_ENV === NODE_ENV_PRODUCTION,
);

// The voice worker and its modules (`whisper-wasm`, and `streaming-wasm` with its relaxed SIMD
// build), each also its pthread workers' script, hold audio and transcripts; their responses
// carry `connect-src 'none'`.
const VOICE_REALM_ASSET_PATTERN =
  /^\/assets\/(?:voice-worker|whisper-wasm|streaming-wasm|streaming-relaxed-wasm)-[A-Za-z0-9_-]+\.js$/;
const VOICE_MODULE_FILE_PATTERN =
  /^(?:whisper|streaming|streaming-relaxed)-wasm-[A-Za-z0-9_-]+\.js$/;
const ASSETS_DIRECTORY = 'assets';

/** The Content-Security-Policy a static asset's response carries, or null for the global one. */
export type AssetPolicy = (requestPath: string) => string | null;

/**
 * The per-response policies for one build. The voice worker may start only the
 * voice modules' pthread workers, so its `worker-src` names the modules'
 * exact URLs under `publicOrigin`, read from the build once; a pthread worker
 * starts none (Emscripten creates every pthread from the voice worker).
 */
export function assetContentSecurityPolicies(
  webDistDirectory: string,
  publicOrigin: string,
): AssetPolicy {
  const production = process.env.NODE_ENV === NODE_ENV_PRODUCTION;
  const assets = path.join(webDistDirectory, ASSETS_DIRECTORY);
  // No build is the dev case: Vite serves the app.
  const voiceModules = existsSync(assets)
    ? readdirSync(assets)
        .filter((name) => VOICE_MODULE_FILE_PATTERN.test(name))
        .map((name) => `${publicOrigin}/${ASSETS_DIRECTORY}/${name}`)
    : [];
  const voiceWorker = voiceRealmContentSecurityPolicy(production, voiceModules);
  const pthreadWorker = voiceRealmContentSecurityPolicy(production, []);
  return (requestPath) => {
    if (isTransportWorkerAssetPath(requestPath)) return TRANSPORT_WORKER_CSP;
    if (!isVoiceRealmAssetPath(requestPath)) return null;
    return VOICE_MODULE_FILE_PATTERN.test(path.posix.basename(requestPath))
      ? pthreadWorker
      : voiceWorker;
  };
}

export function isTransportWorkerAssetPath(requestPath: string): boolean {
  return TRANSPORT_WORKER_ASSET_PATTERN.test(requestPath);
}

export function isVoiceRealmAssetPath(requestPath: string): boolean {
  return VOICE_REALM_ASSET_PATTERN.test(requestPath);
}

function cacheControlForPath(requestPath: string): string {
  if (
    requestPath.startsWith('/fonts/') ||
    // The voice model's file name carries its digest.
    requestPath.startsWith('/models/') ||
    requestPath.startsWith('/chunks/') ||
    requestPath.startsWith('/assets/') ||
    HASHED_ASSET_PATTERN.test(requestPath)
  ) {
    return IMMUTABLE_CACHE_CONTROL;
  }
  if (
    requestPath === SLASH ||
    requestPath.endsWith('.html') ||
    requestPath === SERVICE_WORKER_PATH
  ) {
    return NO_CACHE_CONTROL;
  }
  return SHORT_CACHE_CONTROL;
}

export function isReservedBackendPath(requestPath: string): boolean {
  return requestPath.startsWith(API_PATH_PREFIX) || requestPath === API_PATH_ROOT;
}

export function resolveStaticAssetPath(
  requestPath: string,
  webDistDirectory: string,
): string | null {
  const trimmedPath = requestPath.startsWith(SLASH) ? requestPath.slice(1) : requestPath;
  if (trimmedPath.length === 0 || path.extname(trimmedPath).length === 0) {
    return null;
  }

  const resolvedAssetPath = path.resolve(webDistDirectory, trimmedPath);
  const webDistDirectoryPrefix = `${webDistDirectory}${path.sep}`;
  if (
    resolvedAssetPath !== webDistDirectory &&
    !resolvedAssetPath.startsWith(webDistDirectoryPrefix)
  ) {
    return null;
  }

  if (!existsSync(resolvedAssetPath)) {
    return null;
  }

  return resolvedAssetPath;
}

export function serveStaticAsset(
  request: Request,
  sourceFile: string,
  policy: AssetPolicy,
): Response {
  return serveWebFile(request, sourceFile, policy);
}

export function serveWebIndex(webIndexFile: string, logger: Logger, request: Request): Response {
  try {
    return serveWebFile(
      request,
      webIndexFile,
      () => null,
      'text/html; charset=utf-8',
      NO_CACHE_CONTROL,
    );
  } catch (error) {
    logger.error('web_index_unavailable', {
      path: webIndexFile,
      ...errorLogContext(error),
    });
    return new Response('Web UI unavailable', {
      status: 503,
      headers: {
        [CONTENT_TYPE_HEADER]: 'text/plain; charset=utf-8',
      },
    });
  }
}

function serveWebFile(
  request: Request,
  sourceFile: string,
  policy: AssetPolicy,
  contentTypeOverride?: string,
  cacheControlOverride?: string,
): Response {
  const source = Bun.file(sourceFile);
  const brotliFile = getBrotliFile(sourceFile);
  // A range is of the file's own bytes: a voice model's download continues from
  // the bytes it has (`voice-model-download.ts`), which the encoded twin's are not.
  const serveBrotli =
    !request.headers.has(RANGE_HEADER) &&
    requestAcceptsEncoding(request, BROTLI_ENCODING) &&
    existsSync(brotliFile);
  const requestPath = new URL(request.url).pathname;
  const headers: Record<string, string> = {
    [CONTENT_TYPE_HEADER]: contentTypeOverride ?? (source.type || OCTET_STREAM_CONTENT_TYPE),
    [VARY_HEADER]: ACCEPT_ENCODING_VARY,
    [CACHE_CONTROL_HEADER]: cacheControlOverride ?? cacheControlForPath(requestPath),
  };

  // Set here rather than in the global middleware because a header already on
  // the returned Response wins: Elysia's mergeHeaders only fills in absent keys.
  const contentSecurityPolicy = policy(requestPath);
  if (contentSecurityPolicy !== null) {
    headers[CONTENT_SECURITY_POLICY_HEADER] = contentSecurityPolicy;
  }

  if (serveBrotli) {
    headers[CONTENT_ENCODING_HEADER] = BROTLI_ENCODING;
  }

  return new Response(serveBrotli ? Bun.file(brotliFile) : source, { headers });
}

function getBrotliFile(sourceFile: string): string {
  return `${sourceFile}${BROTLI_EXTENSION}`;
}

function requestAcceptsEncoding(request: Request, encoding: string): boolean {
  const acceptEncoding = request.headers.get(ACCEPT_ENCODING_HEADER);
  if (acceptEncoding === null) {
    return false;
  }

  return acceptEncoding
    .split(',')
    .map(parseAcceptedEncoding)
    .some((accepted) => accepted.encoding === encoding && accepted.quality > 0);
}

function parseAcceptedEncoding(value: string): { encoding: string; quality: number } {
  const [encoding = '', ...parameters] = value.trim().toLowerCase().split(';');
  const qualityParameter = parameters.find((parameter) => parameter.trim().startsWith('q='));
  if (qualityParameter === undefined) {
    return { encoding, quality: 1 };
  }

  const quality = Number.parseFloat(qualityParameter.trim().slice(2));
  return { encoding, quality: Number.isNaN(quality) ? 0 : quality };
}
