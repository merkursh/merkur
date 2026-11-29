/**
 * `merkur-tui`'s `interactive_live` driver: a Rust test that runs a real executable in a
 * controlling PTY against the linked machine and checks what it does.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { bazelTool } from '../../../scripts/bazel-tool';
import { E2E_OPAQUE_PUBLIC_KEY } from '../../../scripts/e2e-opaque-pin';
import { test as daemonTest, expect } from './daemon-process';
import { finishClientFixture, type LinkedMachine } from './headless-client';

const PROJECT_ROOT = path.resolve(__dirname, '..', '..', '..');

/** The daemon test with the driver, built outside the live deadline; Bazel's cache makes an unchanged one free. */
export const test = daemonTest.extend<{ interactiveClientBinary: string }>({
  interactiveClientBinary: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright requires destructured fixture dependencies.
    async ({}, use) => {
      await use(bazelTool('interactive_live', '//apps/tui:interactive_live', PROJECT_ROOT));
    },
    { timeout: 600_000 },
  ],
});

/**
 * Runs the driver's ignored test `name` with `program` as the client under test, signed in to
 * `machine` with the password the browser registered, and answers its output once it exited 0.
 * The output is attached as `logName` to a failing test.
 */
export async function runInteractiveDriver(options: {
  readonly driver: string;
  readonly name: string;
  readonly program: string;
  readonly machine: LinkedMachine;
  readonly baseURL: string | undefined;
  readonly logName: string;
}): Promise<string> {
  const { machine } = options;
  const child = spawn(options.driver, ['--ignored', '--exact', options.name, '--nocapture'], {
    cwd: PROJECT_ROOT,
    env: {
      ...process.env,
      MERKUR_TUI_TEST_BIN: options.program,
      MERKUR_TUI_TEST_ORIGIN: new URL(options.baseURL ?? '').origin,
      MERKUR_TUI_TEST_PIN: E2E_OPAQUE_PUBLIC_KEY,
      MERKUR_TUI_TEST_USERNAME: machine.username,
      MERKUR_TUI_TEST_MACHINE: machine.daemonId,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const logs: string[] = [];
  child.stdout.on('data', (chunk: Buffer) => logs.push(chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => logs.push(chunk.toString()));
  try {
    const exited = new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', resolve);
    });
    child.stdin.end(`${machine.password}\n`);
    expect(await exited, logs.join('')).toBe(0);
    return logs.join('');
  } finally {
    await finishClientFixture(child, options.logName, logs.join(''));
  }
}

export { expect };
