/**
 * The keyd client's connection discipline against a socket that answers what the test says: a
 * request keyd never answers fails at its deadline (in virtual time), the next socket fences
 * before anything else it sends, and a socket keyd closed itself needs no fence.
 */
import { afterEach, describe, expect, jest, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Effect, ManagedRuntime } from 'effect';
import { KeyServiceTag, keydLayer } from './key-service';
import {
  OP_FENCE,
  OP_PUBLIC_KEYS,
  OP_SIGN_CAPABILITY,
  OP_VAPID_JWT,
  STATUS_OK,
  takeFrames,
} from './keyd-protocol';

/**
 * A keyd stand-in that records each connection's requests: it answers fences and the public
 * keys, closes the connection on a VAPID request, and answers nothing else.
 */
async function fakeKeyd() {
  const directory = await mkdtemp(path.join(tmpdir(), 'merkur-keyd-fake-'));
  const socketPath = path.join(directory, 'keyd.sock');
  const connections: number[][] = [];
  const waiters: Array<() => void> = [];
  const field = (bytes: Uint8Array) => {
    const out = new Uint8Array(2 + bytes.byteLength);
    new DataView(out.buffer).setUint16(0, bytes.byteLength, true);
    out.set(bytes, 2);
    return out;
  };
  const frame = (...parts: Uint8Array[]) => {
    const body = Buffer.concat([Uint8Array.of(STATUS_OK), ...parts]);
    const out = new Uint8Array(4 + body.byteLength);
    new DataView(out.buffer).setUint32(0, body.byteLength, true);
    out.set(body, 4);
    return out;
  };
  const listener = Bun.listen<{ index: number; buffered: Uint8Array }>({
    unix: socketPath,
    socket: {
      open(socket) {
        socket.data = { index: connections.length, buffered: new Uint8Array(0) };
        connections.push([]);
      },
      data(socket, chunk) {
        const joined = Buffer.concat([socket.data.buffered, chunk]);
        const { bodies, rest } = takeFrames(joined);
        socket.data.buffered = rest;
        for (const body of bodies) {
          const op = body[0] ?? 0;
          connections[socket.data.index]?.push(op);
          if (op === OP_FENCE) socket.write(frame());
          if (op === OP_VAPID_JWT) socket.end();
          if (op === OP_PUBLIC_KEYS) {
            socket.write(
              frame(
                field(new Uint8Array(32)),
                field(new Uint8Array(2_592)),
                field(new Uint8Array()),
              ),
            );
          }
        }
        for (const wake of waiters.splice(0)) wake();
      },
    },
  });
  /** Resolves once connection `index` has received `count` requests. */
  const received = (index: number, count: number) =>
    new Promise<number[]>((resolve) => {
      const check = () => {
        const requests = connections[index];
        if (requests !== undefined && requests.length >= count) resolve(requests);
        else waiters.push(check);
      };
      check();
    });
  return {
    socketPath,
    received,
    async stop() {
      listener.stop(true);
      await rm(directory, { recursive: true, force: true });
    },
  };
}

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  jest.useRealTimers();
  for (const step of cleanup.splice(0).reverse()) await step();
});

describe('keyd connection', () => {
  test('fails an unanswered request at its deadline and fences before the next socket', async () => {
    const keyd = await fakeKeyd();
    cleanup.push(keyd.stop);
    const runtime = ManagedRuntime.make(keydLayer(keyd.socketPath));
    cleanup.push(() => runtime.dispose());
    const service = await runtime.runPromise(
      Effect.gen(function* () {
        return yield* KeyServiceTag;
      }),
    );
    expect(await keyd.received(0, 1)).toEqual([OP_PUBLIC_KEYS]);

    jest.useFakeTimers();
    const stuck = runtime.runPromise(Effect.flip(service.signCapability('segment')));
    await keyd.received(0, 2);
    jest.advanceTimersByTime(9_999);
    let settled = false;
    void stuck.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    jest.advanceTimersByTime(1);
    expect((await stuck).reason).toBe('unreachable');

    // Given up on: the next socket fences first, and is itself given up on.
    const next = runtime.runPromise(Effect.flip(service.signCapability('segment')));
    expect(await keyd.received(1, 2)).toEqual([OP_FENCE, OP_SIGN_CAPABILITY]);
    jest.advanceTimersByTime(10_000);
    expect((await next).reason).toBe('unreachable');

    // So the third fences too; keyd answers the fence, then closes this socket itself.
    const closedByKeyd = runtime.runPromise(Effect.flip(service.vapidJwt('a', 'b')));
    expect(await keyd.received(2, 2)).toEqual([OP_FENCE, OP_VAPID_JWT]);
    expect((await closedByKeyd).reason).toBe('unreachable');

    // A socket keyd closed has nothing left to write: the fourth sends no fence.
    const fourth = runtime.runPromise(Effect.flip(service.signCapability('segment')));
    expect(await keyd.received(3, 1)).toEqual([OP_SIGN_CAPABILITY]);
    jest.advanceTimersByTime(10_000);
    await fourth;
  });
});
