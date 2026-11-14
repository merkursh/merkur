import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

import { type Entry, gzip, tar } from './release-archive';
import { runTestProcess } from './test-process';

const text = new TextEncoder();
const field = (archive: Uint8Array, at: number, length: number) =>
  new TextDecoder().decode(archive.subarray(at, at + length)).replace(/\0.*$/s, '');

const ENTRIES: Entry[] = [
  { name: 'merkur-tui', mode: 0o755, body: text.encode('tui') },
  { name: 'merkur', mode: 0o755, body: new Uint8Array(513).fill(7) },
];

describe('tar', () => {
  test('entries in path order, owner root, no dates, zero-filled to a record', () => {
    const archive = tar(ENTRIES);
    expect(archive.length).toBe(10_240);
    expect(field(archive, 0, 100)).toBe('merkur');
    expect(field(archive, 100, 8)).toBe('0000755');
    expect(field(archive, 108, 8)).toBe('0000000');
    expect(field(archive, 116, 8)).toBe('0000000');
    expect(field(archive, 124, 12)).toBe('00000001001');
    expect(field(archive, 136, 12)).toBe('00000000000');
    expect(field(archive, 257, 6)).toBe('ustar');
    // A 513-byte body takes two blocks, so the next header starts three blocks in.
    expect(field(archive, 3 * 512, 100)).toBe('merkur-tui');
    expect(archive.subarray(5 * 512).every((byte) => byte === 0)).toBe(true);
  });

  test('the same entries are the same bytes, whatever order they come in', () => {
    const digest = (archive: Uint8Array) =>
      new Bun.CryptoHasher('sha256').update(archive).digest('hex');
    expect(digest(tar([...ENTRIES].reverse()))).toBe(digest(tar(ENTRIES)));
    // The bytes Python's `tarfile` writes for these entries in its ustar format.
    expect(digest(tar(ENTRIES))).toBe(
      '6003e2f553d4e4e552c212d21165b88c72306a97b9432d00df98d2b0a77efeb7',
    );
  });

  test('a path longer than a name divides at a slash, and one that cannot is refused', () => {
    const long = `./${'a'.repeat(90)}/${'b'.repeat(40)}`;
    const archive = tar([{ name: long, mode: 0o644, body: new Uint8Array() }]);
    expect(field(archive, 0, 100)).toBe('b'.repeat(40));
    expect(field(archive, 345, 155)).toBe(`./${'a'.repeat(90)}`);
    expect(() => tar([{ name: 'c'.repeat(101), mode: 0o644, body: new Uint8Array() }])).toThrow(
      'too long',
    );
  });
});

describe('gzip', () => {
  test('a header of the format alone, around what inflates to the input', () => {
    const data = tar(ENTRIES);
    const member = gzip(data);
    expect([...member.subarray(0, 10)]).toEqual([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 255]);
    expect(Buffer.compare(gunzipSync(member), data)).toBe(0);
  });
});

describe('the host tar', () => {
  test('reads the archive back: names, modes and contents', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'release-archive-'));
    try {
      const archive = path.join(directory, 'a.tar.gz');
      writeFileSync(archive, gzip(tar(ENTRIES)));
      const listing = await runTestProcess(['tar', '-tvzf', archive]);
      expect(listing.exitCode).toBe(0);
      const lines = listing.stdout.trim().split('\n');
      expect(lines.map((line) => line.split(/\s+/).at(-1))).toEqual(['merkur', 'merkur-tui']);
      expect(lines.every((line) => line.startsWith('-rwxr-xr-x'))).toBe(true);
      const body = await runTestProcess(['tar', '-xOzf', archive, 'merkur-tui']);
      expect(body.stdout).toBe('tui');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
