/**
 * Runs Merkur's memory-arithmetic unsafe code under Miri, the interpreter that checks every
 * load, store and borrow a test performs against Rust's rules, on a pinned nightly.
 *
 *   bun run setup:miri   installs the nightly with Miri and builds its standard library
 *   bun run test:miri    every target this machine's architecture can interpret
 *
 * Miri checks the code a test executes, so a target is the tests of a module whose unsafe code
 * is arithmetic on memory: raw loads and stores, unchecked indexing, an allocator. Unsafe code
 * that is a call into the operating system is not here, because Miri models no such call: the
 * PTY, the sockets and the process handoff of the dataplane, the page locking of keyd and the
 * identity seal, the sandbox and libdeflate of the image worker, the edge's interface
 * counters. The kernel is what checks those, in the tests that run them natively.
 *
 * The image worker's fixed heap is not here either. Its executable's allocator is dlmalloc,
 * which keeps its bins inside its own state and reaches them through pointers it stored in
 * freed chunks on an earlier call: Stacked Borrows rejects that on the allocator's second
 * call, inside the crate, before any test of Merkur's runs.
 */
import path from 'node:path';

const root = path.resolve(import.meta.dir, '..');

/** The nightly whose Miri runs the targets. */
const toolchain = 'nightly-2026-11-13';

interface Target {
  readonly package: string;
  /** The `cargo miri test` arguments that select the module's tests. */
  readonly select: readonly string[];
  /** The architectures whose code Miri can interpret; both when absent. */
  readonly architectures?: readonly NodeJS.Architecture[];
  /** The operating systems whose code Miri can interpret; both when absent. */
  readonly systems?: readonly NodeJS.Platform[];
}

const targets: readonly Target[] = [
  // The GF(256) lanes: every load and store of a shard is a raw pointer, per architecture.
  { package: 'merkur-fec', select: ['--lib'] },
  // The MZ model's unchecked tables and its nibble lane, by their own tests: a whole-frame
  // test takes Miri longer than the job has. The NEON lane shifts with `vshlq_s16`, an LLVM
  // intrinsic Miri has no model of; the SSE2 lane runs.
  {
    package: 'merkur-codec',
    select: ['--lib', '--', 'mz::nibble::', 'mz::model::'],
    architectures: ['x64'],
  },
  // The span recorder's rings: raw allocation, claims and reads across threads. A span's time
  // is `clock_gettime` on Linux; on macOS it is the CPU's counter, read with inline assembly,
  // which Miri does not interpret.
  { package: 'merkur-trace', select: ['--lib', 'recorder::'], systems: ['linux'] },
  // The terminal client's input storage reads a retired allocation whole before freeing it.
  { package: 'merkur-tui', select: ['--lib', 'sensitive::'] },
];

async function exec(command: readonly string[]): Promise<string> {
  const child = Bun.spawn([...command], { cwd: root, stdout: 'pipe', stderr: 'inherit' });
  let output = '';
  const decoder = new TextDecoder();
  for await (const chunk of child.stdout) {
    process.stdout.write(chunk);
    output += decoder.decode(chunk, { stream: true });
  }
  const code = await child.exited;
  if (code !== 0) throw new Error(`${command.join(' ')} failed (${code})`);
  return output;
}

async function setup(): Promise<void> {
  await exec([
    'rustup',
    'toolchain',
    'install',
    toolchain,
    '--profile',
    'minimal',
    '--component',
    'miri',
    '--component',
    'rust-src',
  ]);
  await exec(['cargo', `+${toolchain}`, 'miri', 'setup']);
}

async function test(): Promise<void> {
  for (const target of targets) {
    if (
      target.architectures?.includes(process.arch) === false ||
      target.systems?.includes(process.platform) === false
    ) {
      process.stdout.write(
        `${target.package}: not interpreted on ${process.platform} ${process.arch}\n`,
      );
      continue;
    }
    const output = await exec([
      'cargo',
      `+${toolchain}`,
      'miri',
      'test',
      '-p',
      target.package,
      ...target.select,
    ]);
    // A selection that names no test passes without interpreting anything.
    const passed = [...output.matchAll(/^test result: ok\. (\d+) passed/gm)].reduce(
      (sum, [, count]) => sum + Number(count),
      0,
    );
    if (passed === 0)
      throw new Error(`${target.package} ${target.select.join(' ')} selects no test`);
  }
}

if (import.meta.main) {
  const [mode, ...rest] = process.argv.slice(2);
  if (rest.length > 0 || (mode !== 'setup' && mode !== 'test'))
    throw new Error('Usage: bun scripts/miri-tests.ts setup | test');
  await (mode === 'setup' ? setup() : test());
}
