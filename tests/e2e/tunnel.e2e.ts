import path from 'node:path';
import { nativeProgram } from '../../scripts/native-artifacts';
import { runInteractiveDriver, test } from './fixtures/interactive-client';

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
  const output = await runInteractiveDriver({
    driver: interactiveClientBinary,
    name: 'authenticated_tunnel_forward',
    program: nativeProgram(path.resolve(__dirname, '..', '..'), 'merkur-tui'),
    machine: linkedDaemon,
    baseURL,
    logName: 'tunnel-forward.log',
  });
  for (const line of output.split('\n')) {
    if (line.includes('"benchmark":"tunnel-')) process.stdout.write(`${line}\n`);
  }
});
