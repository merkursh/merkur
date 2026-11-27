import '@merkur/shared/e2e-wasm-bun';
/**
 * The box-host authority: the owner's offline ML-DSA-87 key that certifies
 * each box host's link key, and whose public half the web build pins
 * (`VITE_MERKUR_BOX_HOST_AUTHORITY_KEY`). Its 32-byte seed lives in the
 * Keychain and is read from standard input, never an argument or the
 * environment, so it stays out of shell history and the process list:
 *
 *   security find-generic-password -s merkur-box-host-authority -w \
 *     | bun run --cwd apps/server box-host-authority public-key
 *   security find-generic-password -s merkur-box-host-authority -w \
 *     | bun run --cwd apps/server box-host-authority certify <host id> <app origin> <link key>
 *
 * `certify` prints the certificate for the host's `box_hosts.link_key_signature`;
 * `<link key>` is what `boxd host-key` prints on that host. The browser
 * encapsulates only to a link key certified for that host and its own origin.
 */

import { e2eWasm } from '@merkur/shared/e2e-wasm-runtime';

const SEED_BYTES = 32;
const LINK_KEY_BYTES = 1_568;
const HOST_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

function fail(message: string): never {
  process.stderr.write(`box-host-authority: ${message}\n`);
  process.exit(1);
}

function canonical(value: string, bytes: number, name: string): Uint8Array {
  const decoded = Buffer.from(value, 'base64url');
  try {
    if (decoded.byteLength !== bytes || decoded.toString('base64url') !== value) {
      fail(`${name} must be canonical base64url for exactly ${bytes} bytes`);
    }
    return new Uint8Array(decoded);
  } finally {
    // The seed's decoded copy; the one returned is wiped by the authority.
    decoded.fill(0);
  }
}

const [command, hostId, appOrigin, linkKey] = process.argv.slice(2);
if (command !== 'public-key' && command !== 'certify') {
  fail('usage: box-host-authority public-key | certify <host id> <app origin> <link key>');
}
const seed = canonical((await Bun.stdin.text()).trim(), SEED_BYTES, 'standard input');
const authority = new (e2eWasm().BoxHostAuthority)(seed);
try {
  if (command === 'public-key') {
    process.stdout.write(`${Buffer.from(authority.publicKey).toString('base64url')}\n`);
  } else {
    if (hostId === undefined || !HOST_ID.test(hostId)) {
      fail('the host id is 1-32 lowercase letters, digits and -');
    }
    if (appOrigin === undefined || new URL(appOrigin).origin !== appOrigin) {
      fail('the app origin is the web app origin, such as https://app.merkur.sh');
    }
    const key = canonical(linkKey ?? '', LINK_KEY_BYTES, 'the link key');
    const signature = authority.certify(
      hostId,
      appOrigin,
      key,
      crypto.getRandomValues(new Uint8Array(32)),
    );
    process.stdout.write(`${Buffer.from(signature).toString('base64url')}\n`);
  }
} finally {
  authority.free();
}
