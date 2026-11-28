import '@merkur/shared/e2e-wasm-bun';
/**
 * Prints the bearer token a box host accepts, for its `BOXD_API_TOKEN`.
 *
 * The token is derived the way the server derives it for every call: from the
 * deployment's `BOX_HOST_TOKEN_KEY` over the host's id, origin and TLS
 * certificate, exactly as its `box_hosts` row will hold them. The key is read
 * from standard input, never an argument or the environment, so it stays out
 * of shell history and the process list:
 *
 *   security find-generic-password -s merkur-box-host-token-key -w \
 *     | bun run --cwd apps/server box-host-token <id> <origin> <certificate.pem>
 */

import { readFile } from 'node:fs/promises';

import { boxHostToken } from '../src/services/box-host-service';

const HOST_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
// The same origins `box_hosts` admits: HTTPS, a lowercase host or IP literal, an optional port.
const ORIGIN = /^https:\/\/[a-z0-9.:[\]-]+$/;
const KEY_BYTES = 64;

function fail(message: string): never {
  process.stderr.write(`box-host-token: ${message}\n`);
  process.exit(1);
}

const [id, origin, certificatePath] = process.argv.slice(2);
if (id === undefined || origin === undefined || certificatePath === undefined) {
  fail('usage: box-host-token <host id> <origin> <certificate.pem>, the key on standard input');
}
if (!HOST_ID.test(id)) fail('the host id is 1-32 lowercase letters, digits and -');
if (!ORIGIN.test(origin)) fail('the origin is https:// and a lowercase host, with no path');
const certificate = await readFile(certificatePath, 'utf8');
const encoded = (await Bun.stdin.text()).trim();
const key = Buffer.from(encoded, 'base64url');
try {
  if (key.byteLength !== KEY_BYTES || key.toString('base64url') !== encoded) {
    fail(`standard input must be canonical base64url for exactly ${KEY_BYTES} bytes`);
  }
  let token: string;
  try {
    token = boxHostToken(key, { id, origin, certificate });
  } catch {
    fail(`${certificatePath} is not a PEM certificate`);
  }
  process.stdout.write(`${token}\n`);
} finally {
  key.fill(0);
}
