/**
 * Prints the bearer token a box host accepts, for its `BOXD_API_TOKEN`.
 *
 * Each host's token is derived from the deployment's `BOX_HOST_TOKEN_KEY` and
 * the host's id, the same way the server derives it for every request, so
 * adding a host is its `box_hosts` row and this token in its own environment:
 * nothing about the server changes.
 *
 *   BOX_HOST_TOKEN_KEY=... bun run --cwd apps/server box-host-token <host id>
 */

import { boxHostToken } from '../src/services/box-host-service';

const HOST_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
const KEY_BYTES = 64;

function fail(message: string): never {
  process.stderr.write(`box-host-token: ${message}\n`);
  process.exit(1);
}

const [hostId] = process.argv.slice(2);
if (hostId === undefined || !HOST_ID.test(hostId)) {
  fail('usage: box-host-token <host id>, 1-32 lowercase letters, digits and -');
}
const encoded = process.env.BOX_HOST_TOKEN_KEY ?? '';
const key = Buffer.from(encoded, 'base64url');
if (key.byteLength !== KEY_BYTES || key.toString('base64url') !== encoded) {
  fail(`BOX_HOST_TOKEN_KEY must be canonical base64url for exactly ${KEY_BYTES} bytes`);
}
process.stdout.write(`${boxHostToken(key, hostId)}\n`);
key.fill(0);
