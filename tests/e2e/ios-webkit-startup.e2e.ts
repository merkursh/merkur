import { spawn } from 'node:child_process';

import type { ConnectionStatus } from '../../apps/web/src/app/navigation';
import { expect, test } from './fixtures/daemon-process';

test.skip(process.platform !== 'darwin', 'The real iOS Safari harness requires macOS');

test('real iOS WebKit cold and repeat startup trace', async ({
  baseURL,
  linkedDaemon,
}, testInfo) => {
  if (typeof baseURL !== 'string') throw new Error('iOS WebKit harness requires baseURL');
  const child = spawn(
    'bun',
    [
      'run',
      'scripts/run-ios-webkit-harness.ts',
      '--url',
      baseURL,
      '--username',
      linkedDaemon.username,
      '--password',
      linkedDaemon.password,
      '--daemon-name',
      linkedDaemon.daemonName,
    ],
    { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] },
  );
  // The harness persists nothing: each artifact arrives as one stdout line and
  // is attached here, a failed run's included; the last other line is the summary.
  const artifacts = new Map<string, Buffer>();
  const lines: string[] = [];
  let pending = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    pending += chunk;
    const complete = pending.split('\n');
    pending = complete.pop() ?? '';
    lines.push(...complete.filter((line) => line.length > 0));
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });
  const status = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  if (pending.length > 0) lines.push(pending);
  let summaryLine = '{}';
  for (const line of lines) {
    // SAFETY: every stdout line is one the harness wrote with JSON.stringify:
    // an artifact record or the summary, and only artifact records name `artifact`.
    const record = JSON.parse(line) as {
      artifact?: { name: string; contentType: string; base64: string };
    };
    if (record.artifact === undefined) {
      summaryLine = line;
      continue;
    }
    const body = Buffer.from(record.artifact.base64, 'base64');
    artifacts.set(record.artifact.name, body);
    await testInfo.attach(`ios-webkit-${record.artifact.name}`, {
      body,
      contentType: record.artifact.contentType,
    });
  }
  expect(status, stderr || summaryLine).toBe(0);
  const summary = JSON.parse(summaryLine) as {
    device?: string;
    reason?: string;
    sampleCount?: number;
  };
  test.skip(
    summary.reason === 'no-webgpu-adapter',
    `${summary.device ?? 'The simulated device'}'s Safari exposes no WebGPU adapter, and the terminal renders only through WebGPU`,
  );
  expect(summary.reason).toBe('complete');
  expect(summary.sampleCount ?? 0).toBeGreaterThan(20);
  const traceBody = artifacts.get('trace.json');
  if (traceBody === undefined) throw new Error('iOS trace artifact missing');
  const artifact = JSON.parse(traceBody.toString('utf8')) as {
    trace?: {
      samples?: Array<{
        phase?: string;
        connection?: string;
        dpr?: number;
        canvas?: {
          width?: number;
          height?: number;
          backingWidth?: number;
          backingHeight?: number;
          cssWidth?: string;
        } | null;
      }>;
    };
  };
  const firstConnectionSurfaces =
    artifact.trace?.samples?.filter(
      (sample) =>
        sample.phase === 'first' &&
        sample.connection === ('connected' satisfies ConnectionStatus) &&
        typeof sample.canvas?.cssWidth === 'string' &&
        sample.canvas.cssWidth.length > 0,
    ) ?? [];
  expect(firstConnectionSurfaces.length).toBeGreaterThanOrEqual(8);
  for (const sample of firstConnectionSurfaces) {
    const canvas = sample.canvas;
    const dpr = sample.dpr;
    if (
      canvas === null ||
      canvas === undefined ||
      dpr === undefined ||
      canvas.width === undefined ||
      canvas.height === undefined ||
      canvas.backingWidth === undefined ||
      canvas.backingHeight === undefined
    ) {
      throw new Error('Incomplete iOS canvas sample');
    }
    expect(Math.abs(canvas.backingWidth - canvas.width * dpr)).toBeLessThanOrEqual(3);
    expect(Math.abs(canvas.backingHeight - canvas.height * dpr)).toBeLessThanOrEqual(3);
  }
});
