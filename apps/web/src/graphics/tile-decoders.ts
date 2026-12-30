import type { GraphicsWorkerAnswer, TileObject } from './tile-decoder-protocol';

/** Objects one worker holds: the one it decodes, and the one it starts without a round trip. */
const WORKER_DEPTH = 2;

/**
 * How many workers decode at once: half the machine's, as the daemon encodes with half of its
 * own. More than four outrun what one frame may upload.
 */
export function decoderCount(hardwareConcurrency: number): number {
  return Math.min(4, Math.max(1, Math.floor(hardwareConcurrency / 2)));
}

interface DecoderWorker {
  onmessage: ((event: MessageEvent<GraphicsWorkerAnswer>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  postMessage(message: TileObject, transfer: Transferable[]): void;
  terminate(): void;
}

interface Lane {
  readonly worker: DecoderWorker;
  decoding: number;
}

export interface TileDecodersHost<Tile> {
  readonly workers: number;
  startWorker(): DecoderWorker;
  /** Whether the scene still asks for the tile. */
  wanted(tile: Tile): boolean;
  /** How many more decoded tiles the compositor would take. */
  space(): number;
  /** The tile's object left this side: its pixels, or null when it was dropped or codes none. */
  settled(tile: Tile, pixels: Uint8Array<ArrayBuffer> | null): void;
  failed(error: Error): void;
}

/**
 * Verified tiles on their way to the compositor. A tile waits here, still encoded, until a
 * worker and a place in the compositor's upload queue are both free. The compositor reserved
 * texture space for every tile before the viewer asked for one, so what waits is bounded by
 * its atlas, and nothing ahead of this queue has to be held back.
 *
 * The workers start with the first tile and then stay.
 */
export class TileDecoders<Tile extends { readonly bytes: Uint8Array<ArrayBuffer> }> {
  private readonly lanes: Lane[] = [];
  private readonly decoding = new Map<number, Tile>();
  private waiting: Tile[] = [];
  private nextId = 0;

  constructor(private readonly host: TileDecodersHost<Tile>) {}

  push(tile: Tile): void {
    this.waiting.push(tile);
    this.pump();
  }

  /** Start what can start. Called when a tile arrives, a decode ends, or space is freed. */
  pump(): void {
    if (this.waiting.length === 0) return;
    let taken = 0;
    for (const tile of this.waiting) {
      if (this.host.wanted(tile)) {
        if (this.host.space() <= this.decoding.size) break;
        const lane = this.lane();
        if (lane === null) break;
        const id = this.nextId++;
        lane.decoding++;
        this.decoding.set(id, tile);
        lane.worker.postMessage({ id, bytes: tile.bytes }, [tile.bytes.buffer]);
      } else {
        this.drop(tile);
      }
      taken++;
    }
    this.waiting.splice(0, taken);
  }

  /** Drop every tile that has not reached a worker; those that have settle when they return. */
  clear(): void {
    const waiting = this.waiting;
    this.waiting = [];
    for (const tile of waiting) this.drop(tile);
  }

  destroy(): void {
    this.clear();
    for (const lane of this.lanes) lane.worker.terminate();
    this.lanes.length = 0;
    const decoding = [...this.decoding.values()];
    this.decoding.clear();
    for (const tile of decoding) this.host.settled(tile, null);
  }

  private drop(tile: Tile): void {
    tile.bytes.fill(0);
    this.host.settled(tile, null);
  }

  /** The least busy worker with room, or a new one before any works on two. */
  private lane(): Lane | null {
    let best: Lane | null = null;
    for (const lane of this.lanes)
      if (lane.decoding < (best?.decoding ?? WORKER_DEPTH)) best = lane;
    if (best?.decoding === 0 || this.lanes.length === this.host.workers) return best;
    const lane: Lane = { worker: this.host.startWorker(), decoding: 0 };
    lane.worker.onmessage = ({ data }) => {
      if (data.kind === 'failed') {
        this.host.failed(new Error(`graphics worker failed to start: ${data.error}`));
        return;
      }
      lane.decoding--;
      const tile = this.decoding.get(data.id);
      this.decoding.delete(data.id);
      if (tile !== undefined) this.host.settled(tile, data.pixels);
      this.pump();
    };
    lane.worker.onerror = (event) => {
      this.host.failed(new Error(`graphics worker failed: ${event.message}`));
    };
    this.lanes.push(lane);
    return lane;
  }
}
