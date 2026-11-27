import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type {
  BoxHostLink,
  ConnectionProvider,
  ConnectionRecord,
  ConnectorJobKind,
  ConnectorJobMessagesResponse,
} from '@merkur/shared/api-schema';
import { isRecord, type JsonRecord, readStringField } from '@merkur/shared/parsing';
import { parseJsonBytes } from '@merkur/shared/secret-entries';
import {
  BoxHostKey,
  type ConnectorChannelHost,
  initSync,
} from '../../../../packages/e2e-wasm/pkg/e2e_wasm.js';

import { decodeBase64Url, encodeBase64Url } from '../auth/encoding';
import { loadE2eWasmModule } from '../lib/e2e-wasm-module';
import { type ConnectionSecret, openConnection, sealConnection } from './connection-records';
import type { ConnectorJobApi, ConnectPrompt } from './connections';

// The API client this module imports reads the page origin when it loads.
if (globalThis.location === undefined) {
  Object.defineProperty(globalThis, 'location', {
    value: { origin: 'https://merkur.test' },
    configurable: true,
  });
}
const { renewable, renewalDue, runConnectorJob, trustedProviderUrl } = await import(
  './connections'
);

const ORIGIN = 'https://app.merkur.test';
const HOST_ID = 'fsn-1';
const JOB_ID = 'a'.repeat(32);
const NOW = 1_800_000_000_000;
const DAY = 86_400_000;

/** Three-part tokens of the shape a box accepts, built here so none is written out. */
const jwt = (part: string) => ['header', part, 'mac'].join('.');

let hostKey: BoxHostKey;

beforeAll(async () => {
  // From the file, not a fetch another test in the run may have replaced.
  initSync({
    module: readFileSync(
      new URL('../../../../packages/e2e-wasm/pkg/e2e_wasm_bg.wasm', import.meta.url),
    ),
  });
  await loadE2eWasmModule();
  hostKey = new BoxHostKey(new Uint8Array(64).fill(5));
});

afterAll(() => {
  hostKey.free();
});

/** What the host's side of the job sends, given the browser's messages so far. */
type HostScript = (received: readonly JsonRecord[]) => readonly JsonRecord[];

/**
 * The server and a box host playing boxd: accepts the browser's channel with
 * the real Wasm host end, opens what it sends and answers the script's
 * messages, sealed, through a long poll.
 */
function fakeJob(provider: ConnectionProvider, kind: ConnectorJobKind, script: HostScript) {
  const log: string[] = [];
  const received: JsonRecord[] = [];
  const outbox: { index: number; sealed: string }[] = [];
  let done = false;
  let host: ConnectorChannelHost | null = null;
  let wake: (() => void) | null = null;

  const push = () => {
    if (host === null) return;
    const channel = host;
    for (const message of script(received)) {
      const sealed = channel.seal(new TextEncoder().encode(JSON.stringify(message)));
      outbox.push({ index: outbox.length + 1, sealed: encodeBase64Url(sealed) });
      const type = readStringField(message, 't');
      if (type === 'credential' || type === 'failed') done = true;
    }
    wake?.();
  };

  const api: ConnectorJobApi = {
    async reserve(reservedProvider, reservedKind) {
      log.push(`reserve ${reservedProvider} ${reservedKind}`);
      return { jobId: JOB_ID, hostId: HOST_ID };
    },
    async hosts(): Promise<readonly BoxHostLink[]> {
      return [{ id: HOST_ID, linkKey: '', linkKeySignature: '' }];
    },
    async start(jobId, ciphertext) {
      log.push('start');
      host = hostKey.acceptConnectorChannel(
        decodeBase64Url(ciphertext),
        jobId,
        HOST_ID,
        ORIGIN,
        provider,
        kind,
        crypto.getRandomValues(new Uint8Array(32)),
      );
      const hostNonce = encodeBase64Url(host.hostNonce);
      // A renewal waits for the refresh token; a sign-in speaks first.
      if (kind === 'sign-in') queueMicrotask(push);
      return { hostNonce };
    },
    async send(_jobId, sealed) {
      if (host === null) throw new Error('not started');
      const opened = host.open(decodeBase64Url(sealed));
      const parsed = parseJsonBytes(opened);
      if (parsed === null || !isRecord(parsed.value)) throw new Error('not a message');
      log.push(`sent ${readStringField(parsed.value, 't')}`);
      received.push(parsed.value);
      push();
    },
    async poll(_jobId, after, signal): Promise<ConnectorJobMessagesResponse> {
      while (outbox.length <= after && !done) {
        signal.throwIfAborted();
        await new Promise<void>((resolve, reject) => {
          wake = resolve;
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
      return { messages: outbox.filter((message) => message.index > after), done };
    },
    async cancel() {
      log.push('cancel');
    },
  };
  return { api, log };
}

const certified = () => hostKey.encapsulationKey;

describe('a sign-in job, sealed end to end through the real channel', () => {
  test('Claude: the link is shown, the pasted code reaches the host, the token comes back', async () => {
    const { api, log } = fakeJob('claude', 'sign-in', (received) =>
      received.length === 0
        ? [{ t: 'link', url: 'https://claude.ai/oauth/authorize?code=true' }]
        : received[0]?.code === 'pasted-code#state'
          ? [{ t: 'credential', token: 'claude-box-credential' }]
          : [{ t: 'failed', reason: 'unauthorized' }],
    );
    const prompts: ConnectPrompt[] = [];
    const secret = await runConnectorJob({
      api,
      certified,
      origin: ORIGIN,
      provider: 'claude',
      kind: 'sign-in',
      signal: new AbortController().signal,
      now: () => NOW,
      onPrompt(prompt, job) {
        prompts.push(prompt);
        void job.sendCode('  pasted-code#state\n');
      },
    });
    expect(prompts).toEqual([{ kind: 'link', url: 'https://claude.ai/oauth/authorize?code=true' }]);
    expect(secret).toEqual({
      provider: 'claude',
      token: 'claude-box-credential',
      expiresAt: NOW + 365 * DAY,
    });
    // The job ended on its host: nothing to cancel.
    expect(log).toEqual(['reserve claude sign-in', 'start', 'sent code']);
  });

  test('Codex renewal: the refresh token goes first, the rotated credential comes back', async () => {
    const credential = {
      t: 'credential',
      accessToken: jwt('access'),
      idToken: jwt('identity'),
      accountId: 'account-1',
      refreshToken: 'rotated',
      refreshedAt: NOW,
      expiresAt: NOW + 10 * DAY,
    };
    const { api, log } = fakeJob('codex', 'renew', (received) =>
      received[0]?.t === 'refresh' && received[0].refreshToken === 'stored'
        ? [credential]
        : [{ t: 'failed', reason: 'refused' }],
    );
    const secret = await runConnectorJob({
      api,
      certified,
      origin: ORIGIN,
      provider: 'codex',
      kind: 'renew',
      signal: new AbortController().signal,
      opening: { t: 'refresh', refreshToken: 'stored' },
    });
    const { t: _t, ...fields } = credential;
    expect(secret).toEqual({ provider: 'codex', ...fields });
    expect(log).toEqual(['reserve codex renew', 'start', 'sent refresh']);
  });

  test('a renewal whose lease ran short never sends the refresh token, and the job is cancelled', async () => {
    const { api, log } = fakeJob('codex', 'renew', () => []);
    await expect(
      runConnectorJob({
        api,
        certified,
        origin: ORIGIN,
        provider: 'codex',
        kind: 'renew',
        signal: new AbortController().signal,
        opening: { t: 'refresh', refreshToken: 'stored' },
        now: () => NOW,
        openingBy: NOW - 1,
      }),
    ).rejects.toThrow('lease_expired');
    expect(log).not.toContain('sent refresh');
    expect(log.at(-1)).toBe('cancel');
  });

  test('Codex sign-in shows the device code and its page', async () => {
    const { api } = fakeJob('codex', 'sign-in', () => [
      { t: 'device', url: 'https://auth.openai.com/codex/device', code: 'ABCD-1234' },
      { t: 'failed', reason: 'timeout' },
    ]);
    const prompts: ConnectPrompt[] = [];
    await expect(
      runConnectorJob({
        api,
        certified,
        origin: ORIGIN,
        provider: 'codex',
        kind: 'sign-in',
        signal: new AbortController().signal,
        onPrompt: (prompt) => prompts.push(prompt),
      }),
    ).rejects.toThrow('timeout');
    expect(prompts).toEqual([
      { kind: 'device', url: 'https://auth.openai.com/codex/device', code: 'ABCD-1234' },
    ]);
  });

  test('a link off the provider hosts is never shown, and the job is cancelled', async () => {
    const { api, log } = fakeJob('claude', 'sign-in', () => [
      { t: 'link', url: 'https://claude.ai.evil.test/oauth' },
    ]);
    const prompts: ConnectPrompt[] = [];
    await expect(
      runConnectorJob({
        api,
        certified,
        origin: ORIGIN,
        provider: 'claude',
        kind: 'sign-in',
        signal: new AbortController().signal,
        onPrompt: (prompt) => prompts.push(prompt),
      }),
    ).rejects.toThrow('untrusted_link');
    expect(prompts).toEqual([]);
    expect(log.at(-1)).toBe('cancel');
  });

  test('a host whose key is not certified is never sealed to', async () => {
    const { api, log } = fakeJob('claude', 'sign-in', () => []);
    await expect(
      runConnectorJob({
        api,
        certified: () => null,
        origin: ORIGIN,
        provider: 'claude',
        kind: 'sign-in',
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('uncertified');
    expect(log).toEqual(['reserve claude sign-in', 'cancel']);
  });

  test('a channel bound to another origin opens nothing', async () => {
    const { api } = fakeJob('claude', 'sign-in', () => [
      { t: 'link', url: 'https://claude.ai/oauth/authorize' },
    ]);
    await expect(
      runConnectorJob({
        api,
        certified,
        origin: 'https://other.merkur.test',
        provider: 'claude',
        kind: 'sign-in',
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow();
  });

  test('aborting while the host waits for the user cancels the job', async () => {
    const { api, log } = fakeJob('codex', 'sign-in', () => [
      { t: 'device', url: 'https://auth.openai.com/codex/device', code: 'ABCD-1234' },
    ]);
    const abort = new AbortController();
    const running = runConnectorJob({
      api,
      certified,
      origin: ORIGIN,
      provider: 'codex',
      kind: 'sign-in',
      signal: abort.signal,
      onPrompt: () => abort.abort(),
    });
    await expect(running).rejects.toThrow('aborted');
    expect(log.at(-1)).toBe('cancel');
  });
});

describe('provider pages', () => {
  test("only https pages on the provider's own hosts are shown", () => {
    expect(trustedProviderUrl('claude', 'https://claude.ai/oauth/authorize?x=1')).toBe(
      'https://claude.ai/oauth/authorize?x=1',
    );
    expect(trustedProviderUrl('claude', 'https://platform.claude.com/x')).not.toBeNull();
    expect(trustedProviderUrl('codex', 'https://auth.openai.com/codex/device')).not.toBeNull();
    for (const [provider, url] of [
      ['claude', 'http://claude.ai/oauth'],
      ['claude', 'https://auth.openai.com/codex/device'],
      ['codex', 'https://claude.ai/oauth'],
      ['claude', 'https://claude.ai.evil.test/'],
      ['claude', 'https://user@claude.ai/'],
      ['claude', 'https://claude.ai:8443/'],
      ['codex', 'javascript:alert(1)'],
      ['codex', 'not a url'],
    ] as const) {
      expect(trustedProviderUrl(provider, url)).toBeNull();
    }
  });
});

describe('renewal', () => {
  const codex = {
    provider: 'codex' as const,
    active: true,
    renewAt: NOW,
    renewingUntil: null,
  };

  test('Codex is renewed once its renewal is due and no browser holds the lease', () => {
    expect(renewalDue(codex, NOW - 1)).toBe(false);
    expect(renewalDue(codex, NOW)).toBe(true);
    expect(renewalDue({ ...codex, renewingUntil: NOW + 60_000 }, NOW)).toBe(false);
    expect(renewalDue({ ...codex, renewingUntil: NOW - 1 }, NOW)).toBe(true);
    expect(renewalDue({ ...codex, active: false }, NOW)).toBe(false);
    // Claude is signed in again by the user, never renewed.
    expect(renewalDue({ ...codex, provider: 'claude' }, NOW)).toBe(false);
  });

  test('Renew pressed renews Codex before it is due, but never under another browser’s lease', () => {
    expect(renewable(codex, NOW - 1)).toBe(true);
    expect(renewable({ ...codex, renewingUntil: NOW + 60_000 }, NOW)).toBe(false);
    expect(renewable({ ...codex, active: false }, NOW)).toBe(false);
    expect(renewable({ ...codex, provider: 'claude' }, NOW)).toBe(false);
  });
});

describe('connection records', () => {
  const secret: ConnectionSecret = {
    provider: 'codex',
    accessToken: jwt('access'),
    idToken: jwt('identity'),
    accountId: 'account-1',
    refreshToken: 'stored',
    refreshedAt: NOW,
    expiresAt: NOW + 10 * DAY,
  };

  async function sealed(id: string, version: number): Promise<ConnectionRecord> {
    const key = await vaultKey;
    return {
      id,
      provider: 'codex',
      label: 'Codex',
      version,
      active: true,
      renewAt: NOW,
      expiresAt: NOW,
      renewingUntil: null,
      createdAt: NOW,
      ...(await sealConnection(key, 'user-1', id, version, secret)),
    };
  }

  const vaultKey = crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
    'encrypt',
    'decrypt',
  ]);

  test('a record opens as the connection and version it was sealed as, and as nothing else', async () => {
    const key = await vaultKey;
    const record = await sealed('c'.repeat(32), 2);
    expect(await openConnection(key, 'user-1', record)).toEqual(secret);
    expect(await openConnection(key, 'user-2', record)).toBeNull();
    expect(await openConnection(key, 'user-1', { ...record, version: 3 })).toBeNull();
    expect(await openConnection(key, 'user-1', { ...record, id: 'd'.repeat(32) })).toBeNull();
    expect(await openConnection(key, 'user-1', { ...record, provider: 'claude' })).toBeNull();
    const other = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
      'encrypt',
      'decrypt',
    ]);
    expect(await openConnection(other, 'user-1', record)).toBeNull();
  });
});
