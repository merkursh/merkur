/**
 * `merkur-tui`'s `interactive_live` driver: a Rust test that runs a real executable in a
 * controlling PTY against the linked machine and checks what it does.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { E2E_OPAQUE_PUBLIC_KEY } from '../../../scripts/e2e-opaque-pin';
import { nativeProgram } from '../../../scripts/native-artifacts';
import { expect, test } from './daemon-process';
import { finishClientFixture, type LinkedMachine } from './headless-client';

const PROJECT_ROOT = path.resolve(__dirname, '..', '..', '..');

/**
 * Runs the driver's ignored test `name` with `program` as the client under test, signed in to
 * `machine` with the password the browser registered, and answers its output once it exited 0.
 * The output is attached as `logName` to a failing test.
 */
export async function runInteractiveDriver(options: {
  readonly name: string;
  readonly program: string;
  readonly machine: LinkedMachine;
  readonly baseURL: string | undefined;
  readonly logName: string;
}): Promise<string> {
  const { machine } = options;
  const driver = nativeProgram(PROJECT_ROOT, 'interactive_live');
  const child = spawn(driver, ['--ignored', '--exact', options.name, '--nocapture'], {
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

export { expect, test };
