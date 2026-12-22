import { dlopen, FFIType } from 'bun:ffi';
import { constants, ftruncateSync, openSync, readFileSync, writeSync } from 'node:fs';

/**
 * One browser harness per host. The edge harness's latency phase asserts GPU-fenced
 * millisecond budgets that assume an otherwise idle machine, and two harnesses at once
 * also share the GPU and the build: overlapping runs failed into timeouts instead of
 * queueing. A second run waits for the first. The lock is the kernel's `flock` on an
 * open descriptor the process never closes, so it is released however the holder
 * exits and a crashed run leaves nothing behind to clean up.
 */
export const HOST_HARNESS_LOCK = '/tmp/merkur-browser-harness.lock';

const LOCK_EX = 2;
const LOCK_NB = 4;
/** `flock` offers no wake-up when a holder exits; a waiting harness re-asks. */
const RETRY_MS = 500;

const libc = dlopen(process.platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6', {
  flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
});

export async function acquireHostHarnessLock(
  label: string,
  lockPath = HOST_HARNESS_LOCK,
): Promise<void> {
  // The name is fixed and its directory is writable by every user, so a link planted there is
  // refused rather than followed, and the holder line is read and written through this one
  // descriptor, never by the name again.
  const descriptor = openSync(
    lockPath,
    constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW,
    0o600,
  );
  let announced = false;
  while (libc.symbols.flock(descriptor, LOCK_EX | LOCK_NB) !== 0) {
    if (!announced) {
      const holder = readFileSync(descriptor, 'utf8').trim();
      process.stderr.write(
        `[harness] waiting for the browser harness this host is running: ${holder}\n`,
      );
      announced = true;
    }
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
  }
  ftruncateSync(descriptor, 0);
  writeSync(descriptor, `pid ${process.pid}: ${label}\n`, 0);
}
