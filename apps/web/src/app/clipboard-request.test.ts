import { expect, test } from 'bun:test';
import { flush } from 'solid-js';

import { clipboardPreview, clipboardSize, createClipboardRequests } from './clipboard-request';

// Built from code points so no control or direction override sits in this file.
const ESC = String.fromCodePoint(0x1b);
const CSI = String.fromCodePoint(0x9b);
const RIGHT_TO_LEFT_OVERRIDE = String.fromCodePoint(0x202e);
const REPLACED = String.fromCodePoint(0xfffd);

test('a program asking writes nothing; the click copies the newest request once', async () => {
  const written: string[] = [];
  const requests = createClipboardRequests(
    async (text) => {
      written.push(text);
    },
    (errorName) => {
      throw new Error(`unexpected refusal: ${errorName}`);
    },
  );

  requests.offer('first');
  requests.offer('second');
  flush();
  expect(written).toEqual([]);
  expect(requests.pending()).toBe('second');

  requests.copy();
  requests.copy();
  await Promise.resolve();
  flush();
  expect(written).toEqual(['second']);
  expect(requests.pending()).toBeNull();

  requests.offer('dismissed');
  requests.dismiss();
  requests.copy();
  await Promise.resolve();
  expect(written).toEqual(['second']);
});

test('a refused write is reported, spent, and never retried', async () => {
  const refusals: string[] = [];
  let attempts = 0;
  const requests = createClipboardRequests(
    () => {
      attempts += 1;
      return Promise.reject(new DOMException('Document is not focused.', 'NotAllowedError'));
    },
    (errorName) => refusals.push(errorName),
  );
  requests.offer('text');
  requests.copy();
  await Promise.resolve();
  await Promise.resolve();
  flush();
  expect(refusals).toEqual(['NotAllowedError']);
  expect(requests.pending()).toBeNull();
  requests.copy();
  expect(attempts).toBe(1);
});

test('the preview shows the first line with text, every control replaced', () => {
  expect(clipboardPreview(`\n  \nrm -rf ~${ESC}[2J\nsecond`)).toBe(`rm -rf ~${REPLACED}[2J`);
  expect(clipboardPreview(`abc${RIGHT_TO_LEFT_OVERRIDE}dcba`)).toBe(`abc${REPLACED}dcba`);
  expect(clipboardPreview(`${CSI}31m`)).toBe(`${REPLACED}31m`);
  expect(clipboardPreview('')).toBe('');
});

test('the size counts lines, or characters on one line', () => {
  expect(clipboardSize('a\nb\r\nc')).toBe('3 lines');
  expect(clipboardSize(`e${String.fromCodePoint(0x1f600)}`)).toBe('2 characters');
  expect(clipboardSize('x')).toBe('1 character');
});
