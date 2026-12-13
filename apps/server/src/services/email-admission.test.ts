import { describe, expect, test } from 'bun:test';
import fakefilter from 'fakefilter/dist/json/data.json';

import { canonicalMailbox, isDisposableAddress, trialMailboxDigest } from './email-admission';

describe('canonicalMailbox', () => {
  test('drops a subaddress tag on any domain', () => {
    expect(canonicalMailbox('someone+merkur@example.com')).toBe('someone@example.com');
    expect(canonicalMailbox('someone+a+b@example.com')).toBe('someone@example.com');
  });

  test('keeps dots everywhere but Gmail', () => {
    expect(canonicalMailbox('first.last@example.com')).toBe('first.last@example.com');
    expect(canonicalMailbox('f.i.r.s.t+x@gmail.com')).toBe('first@gmail.com');
    expect(canonicalMailbox('first.last@googlemail.com')).toBe('firstlast@gmail.com');
  });

  test('leaves a leading plus alone, since there is no mailbox before it', () => {
    expect(canonicalMailbox('+tag@example.com')).toBe('+tag@example.com');
  });
});

describe('trialMailboxDigest', () => {
  test('is one digest for every spelling of a mailbox, and keeps no address', () => {
    const digest = trialMailboxDigest('first.last@gmail.com');
    expect(trialMailboxDigest('firstlast+again@googlemail.com')).toBe(digest);
    expect(trialMailboxDigest('other@gmail.com')).not.toBe(digest);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(trialMailboxDigest('plain-username')).not.toBe(trialMailboxDigest('plain-username2'));
  });
});

describe('isDisposableAddress', () => {
  test('matches a listed domain and its subdomains, not a lookalike', () => {
    expect(isDisposableAddress('someone@mailinator.com')).toBe(true);
    expect(isDisposableAddress('someone@inbox.mailinator.com')).toBe(true);
    expect(isDisposableAddress('someone@mailinator.com.example.org')).toBe(false);
    expect(isDisposableAddress('someone@gmail.com')).toBe(false);
  });

  test('includes the domains FakeFilter crawled, not only the submitted list', () => {
    const crawled = Object.keys(fakefilter.domains)[0];
    if (crawled === undefined) throw new Error('the FakeFilter dataset is empty');
    expect(isDisposableAddress(`someone@${crawled}`)).toBe(true);
  });

  test('leaves forwarding relays alone: they deliver to a real mailbox', () => {
    for (const relay of ['duck.com', 'simplelogin.com', 'mozmail.com', 'passmail.net']) {
      expect(isDisposableAddress(`someone@${relay}`)).toBe(false);
    }
  });
});
