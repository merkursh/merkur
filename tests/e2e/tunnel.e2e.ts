import { spawn } from 'node:child_process';
import path from 'node:path';
import { bazelTool } from '../../scripts/bazel-tool';
import { E2E_OPAQUE_PUBLIC_KEY } from '../../scripts/e2e-opaque-pin';
import { nativeProgram } from '../../scripts/native-artifacts';
import { test as daemonTest, expect } from './fixtures/daemon-process';
import { finishClientFixture } from './fixtures/headless-client';

// The PTY driver (`merkur-tui`'s `interactive_live` test) is built outside the live deadline;
// Bazel's cache makes an unchanged one free.
const test = daemonTest.extend<{ interactiveClientBinary: string }>({
  interactiveClientBinary: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright requires destructured fixture dependencies.
    async ({}, use) => {
      await use(
        bazelTool(
          'interactive_live',
          '//apps/tui:interactive_live',
          path.resolve(__dirname, '../..'),
        ),
      );
    },
    { timeout: 600_000 },
  ],
});

/**
 * The native client signs in, its agent opens a tunnel session to the linked machine, and
 * `merkur-tui forward` serves a local port that reaches an echo listener on the machine's
 * loopback: eight MiB come back intact over each loopback. `merkur-tui exec` then runs commands
 * there, with their output, errors, input and status apart, and a forward started right after
 * the agent stops starts its own.
 */
test('forwards and commands reach the machine through the tunnel session', async ({
  interactiveClientBinary,
  linkedDaemon,
  baseURL,
}) => {
  test.setTimeout(180_000);
  const root = path.resolve(__dirname, '..', '..');
  const child = spawn(
    interactiveClientBinary,
    ['--ignored', '--exact', 'authenticated_tunnel_forward', '--nocapture'],
    {
      cwd: root,
      env: {
        ...process.env,
        MERKUR_TUI_TEST_BIN: nativeProgram(root, 'merkur-tui'),
        MERKUR_TUI_TEST_ORIGIN: new URL(baseURL ?? '').origin,
        MERKUR_TUI_TEST_PIN: E2E_OPAQUE_PUBLIC_KEY,
        MERKUR_TUI_TEST_USERNAME: linkedDaemon.username,
        MERKUR_TUI_TEST_MACHINE: linkedDaemon.daemonId,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  const logs: string[] = [];
  child.stdout.on('data', (chunk: Buffer) => logs.push(chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => logs.push(chunk.toString()));
  try {
    const exited = new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', resolve);
    });
    child.stdin.end(`${linkedDaemon.password}\n`);
    expect(await exited, logs.join('')).toBe(0);
    for (const line of logs.join('').split('\n')) {
      if (!line.includes('"benchmark":"tunnel-')) continue;
      process.stdout.write(`${line}\n`);
    }
  } finally {
    await finishClientFixture(child, 'tunnel-forward.log', logs.join(''));
  }
});
