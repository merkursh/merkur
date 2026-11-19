import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { analyzeWireCapture } from '../../scripts/wire-plaintext';
import { expect, test } from './fixtures/daemon-process';
import { dispatchWindowPaste, primeTerminal, waitForTerminalLog } from './terminal-e2e-helpers';

/**
 * No terminal plaintext crosses the wire (`test:e2e:plaintext`).
 *
 * A random marker goes through the session three ways: pasted as input (an input record,
 * browser to daemon), printed by the shell (display, daemon to browser), and set as the
 * window title (a control event, daemon to browser). The delay proxy records every UDP
 * datagram either peer exchanges with the edge (`WIRE_CAPTURE_DIR`), and Chromium logs its
 * TLS secrets (`SSLKEYLOGFILE`), so tshark can remove QUIC from the browser's connections
 * and read exactly what the edge received and forwarded. The marker must appear nowhere:
 * not in a raw datagram, a decrypted QUIC packet, or a reassembled stream.
 *
 * Two controls keep the check from passing on a capture it cannot read: the browser's
 * connections must decrypt, and the session authentication the browser sends on the
 * plaintext signaling channel must be found in what they decrypt to. Encryption whose
 * output was never used would put the pasted marker in the input channel's records
 * verbatim, and the title in the control channel's.
 */

const CAPTURE_DIR = process.env.WIRE_CAPTURE_DIR;
const KEY_LOG = process.env.SSLKEYLOGFILE;

test.skip(
  CAPTURE_DIR === undefined || KEY_LOG === undefined,
  'needs WIRE_CAPTURE_DIR and SSLKEYLOGFILE (bun run test:e2e:plaintext)',
);

function randomMarker() {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return { head: 'wpt', tail: hex } as const;
}

test('no terminal plaintext crosses the wire', async ({ page, linkedDaemon }, testInfo) => {
  test.setTimeout(180_000);
  if (CAPTURE_DIR === undefined || KEY_LOG === undefined) return;
  await mkdir(CAPTURE_DIR, { recursive: true });
  const { head, tail } = randomMarker();
  const marker = `${head}${tail}`;

  await primeTerminal(page, linkedDaemon.daemonName);

  // Input: the whole marker in one paste record. `:` discards it.
  await dispatchWindowPaste(page, `: ${marker}`);
  await page.keyboard.press('Enter');
  await waitForTerminalLog(page, `: ${marker}`, 'text', 15_000);

  // Display and title: printf assembles the marker, so the typed command never holds it.
  await page.keyboard.type(`printf '%s%s\\n' ${head} ${tail}\n`);
  await waitForTerminalLog(page, marker, 'line', 15_000);
  await page.keyboard.type(`printf '\\033]2;%s%s\\007' ${head} ${tail}\n`);
  await expect(page).toHaveTitle(`${marker} · Merkur`, { timeout: 15_000 });

  // Closing the page ends the session; the proxy writes each datagram as it arrives.
  await page.close();

  const report = await analyzeWireCapture({
    captureDir: CAPTURE_DIR,
    keyLog: KEY_LOG,
    needles: { marker },
    control: '"type":"session_auth"',
  });
  await testInfo.attach('wire-plaintext.json', {
    body: JSON.stringify(report, null, 2),
    contentType: 'application/json',
  });
  expect(report.captures, `pcap files in ${path.resolve(CAPTURE_DIR)}`).toBeGreaterThan(0);
  expect(report.decryptedConnections, 'browser QUIC connections decrypted').toBeGreaterThan(0);
  expect(report.controlFound, 'session_auth found in decrypted signaling').toBe(true);
  expect(report.hits).toEqual([]);
});
