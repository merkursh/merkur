/** §3.1 channel lanes and §7 transport records. */

import { concat, refuse } from './bytes';
import type { NoiseKeys, Role } from './noise';
import { aeadOpen, aeadSeal, noiseNonce } from './primitives';

export const CHANNEL = {
  signaling: 0x00,
  pty: 0x01,
  ctrl: 0x02,
  displayDatagram: 0x03,
  displayCommit: 0x04,
  displayAck: 0x05,
  dataHello: 0x06,
  graphicsContent: 0x07,
  tunnelFlow: 0x08,
} as const;

/** Channel id to Noise lane, or `undefined` outside `0x01..0x05`. */
export function laneForChannel(channel: number): number | undefined {
  return Number.isInteger(channel) && channel >= 0x01 && channel <= 0x05 ? channel - 1 : undefined;
}

export const COUNTER_MAX = 2n ** 40n - 1n;
export const RECORD_MIN = 21;
export const RECORD_MAX = 8_388_608;
export const PLAINTEXT_MAX = RECORD_MAX - RECORD_MIN;
export const REPLAY_WINDOW = 1024;

export type SubLane = 'stream' | 'datagram';

export function laneId(lane: number, subLane: SubLane): number {
  return 2 * lane + (subLane === 'datagram' ? 1 : 0);
}

/** `n = (laneId << 56) | counter`, encoded as the Noise nonce. */
export function laneNonce(lane: number, subLane: SubLane, counter: bigint): Uint8Array {
  return noiseNonce((BigInt(laneId(lane, subLane)) << 56n) | counter);
}

export type OpenResult =
  | { readonly ok: true; readonly plaintext: Uint8Array; readonly counter: bigint }
  | { readonly ok: false; readonly reason: 'Auth' | 'Replay' };

/** §7.4 per-sub-lane replay window, `W = 1024`; §13.1 admits segment numbers through it. */
export class ReplayWindow {
  private any = false;
  private highest = 0n;
  /** Bit `i` is counter `highest - i`. */
  private bitmap = 0n;
  private static readonly MASK = (1n << BigInt(REPLAY_WINDOW)) - 1n;

  admits(counter: bigint): boolean {
    if (!this.any || counter > this.highest) return true;
    const age = this.highest - counter;
    return age < BigInt(REPLAY_WINDOW) && ((this.bitmap >> age) & 1n) === 0n;
  }

  accept(counter: bigint): void {
    if (!this.any) {
      this.any = true;
      this.highest = counter;
      this.bitmap = 1n;
      return;
    }
    if (counter > this.highest) {
      const shift = counter - this.highest;
      this.bitmap =
        shift >= BigInt(REPLAY_WINDOW) ? 0n : (this.bitmap << shift) & ReplayWindow.MASK;
      this.highest = counter;
      this.bitmap |= 1n;
    } else {
      this.bitmap |= 1n << (this.highest - counter);
    }
  }
}

/** One side's installed transport (§5.4 key assignment, §7 lanes). */
export class NoiseTransport {
  private readonly sendKey: Uint8Array;
  private readonly receiveKey: Uint8Array;
  private readonly sendCounters = new Array<bigint>(10).fill(0n);
  private readonly windows = Array.from({ length: 10 }, () => new ReplayWindow());

  constructor(role: Role, keys: Pick<NoiseKeys, 'k1' | 'k2'>) {
    this.sendKey = (role === 'initiator' ? keys.k1 : keys.k2).slice();
    this.receiveKey = (role === 'initiator' ? keys.k2 : keys.k1).slice();
  }

  /** Test hook for §7.3's exhaustion rule: sets a sub-lane's next counter. */
  setSendCounter(channel: number, subLane: SubLane, counter: bigint): void {
    const lane = laneForChannel(channel);
    if (lane === undefined) refuse('no lane');
    this.sendCounters[laneId(lane, subLane)] = counter;
  }

  seal(channel: number, subLane: SubLane, plaintext: Uint8Array): Uint8Array {
    const lane = laneForChannel(channel);
    if (lane === undefined) refuse('no lane');
    if (plaintext.length > PLAINTEXT_MAX) refuse('record too large');
    const id = laneId(lane, subLane);
    const counter = this.sendCounters[id] ?? 0n;
    if (counter > COUNTER_MAX) refuse('lane exhausted');
    const sealed = aeadSeal(
      this.sendKey,
      laneNonce(lane, subLane, counter),
      new Uint8Array(0),
      plaintext,
    );
    this.sendCounters[id] = counter + 1n;
    const header = new Uint8Array(5);
    let rest = counter;
    for (let index = 4; index >= 0; index -= 1) {
      header[index] = Number(rest & 0xffn);
      rest >>= 8n;
    }
    return concat(header, sealed);
  }

  open(channel: number, subLane: SubLane, record: Uint8Array): OpenResult {
    const lane = laneForChannel(channel);
    if (lane === undefined || record.length < RECORD_MIN || record.length > RECORD_MAX) {
      return { ok: false, reason: 'Auth' };
    }
    let counter = 0n;
    for (let index = 0; index < 5; index += 1)
      counter = (counter << 8n) | BigInt(record[index] ?? 0);
    const window = this.windows[laneId(lane, subLane)];
    if (window === undefined) return { ok: false, reason: 'Auth' };
    if (!window.admits(counter)) return { ok: false, reason: 'Replay' };
    const plaintext = aeadOpen(
      this.receiveKey,
      laneNonce(lane, subLane, counter),
      new Uint8Array(0),
      record.subarray(5),
    );
    if (plaintext === undefined) return { ok: false, reason: 'Auth' };
    window.accept(counter);
    return { ok: true, plaintext, counter };
  }
}
