/**
 * Reads the generated character model: the probability of every character the
 * keyboard can type, given the characters before it on the line.
 *
 * The model is an interpolated n-gram stored as a trie over the history read
 * backwards. The root is the context-free distribution, its children are the
 * contexts of one preceding character, and so on. A node adds its own
 * probabilities to its parent's distribution scaled by the node's weight, so a
 * walk from the root down the history ends at the longest context the training
 * text supported, already smoothed by every shorter one.
 */

/** Symbol 0: the start of a line. It is only ever context, never predicted. */
export const LINE_START = 0;

/** Bytes per node: preceding symbol, inherited weight, entry count, child count. */
const NODE_BYTES = 4;
/** Bytes per entry: symbol, probability. */
const ENTRY_BYTES = 2;
/** Probabilities and weights are stored as `-ln(p)` in sixteenths of a nat. */
export const LOG_STEPS_PER_NAT = 16;

export interface KeyboardLanguageModel {
  /** Every symbol in index order. Index 0 is the line start. */
  readonly alphabet: string;
  /**
   * Writes p(next symbol | history) for every symbol into `out`. `history`
   * holds the symbols typed so far, oldest first. The walk stops at a line
   * start, so a history without one is context whose beginning is unknown.
   */
  predict(history: Uint8Array, length: number, out: Float64Array): void;
}

/** `bytes` is a little-endian u32 node count, the nodes breadth first, then their entries. */
export function readKeyboardLanguageModel(
  alphabet: string,
  bytes: Uint8Array,
): KeyboardLanguageModel {
  const nodeCount = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true);
  const nodes = bytes.subarray(4, 4 + nodeCount * NODE_BYTES);
  const entries = bytes.subarray(4 + nodeCount * NODE_BYTES);
  const entryStart = new Uint32Array(nodeCount + 1);
  const childStart = new Uint32Array(nodeCount + 1);
  childStart[0] = 1;
  for (let node = 0; node < nodeCount; node += 1) {
    entryStart[node + 1] = (entryStart[node] ?? 0) + (nodes[node * NODE_BYTES + 2] ?? 0);
    childStart[node + 1] = (childStart[node] ?? 0) + (nodes[node * NODE_BYTES + 3] ?? 0);
  }
  if (
    childStart[nodeCount] !== nodeCount ||
    (entryStart[nodeCount] ?? 0) * ENTRY_BYTES !== entries.length
  ) {
    throw new Error('Keyboard language model is malformed');
  }
  const probability = Float64Array.from({ length: 256 }, (_, step) =>
    Math.exp(-step / LOG_STEPS_PER_NAT),
  );
  const symbolCount = alphabet.length;
  const uniform = 1 / (symbolCount - 1);

  /** The child of `node` for `symbol`, or -1. Children are sorted by symbol. */
  function childOf(node: number, symbol: number): number {
    let low = childStart[node] ?? 0;
    let high = (childStart[node + 1] ?? 0) - 1;
    while (low <= high) {
      const middle = (low + high) >> 1;
      const candidate = nodes[middle * NODE_BYTES] ?? 0;
      if (candidate === symbol) return middle;
      if (candidate < symbol) low = middle + 1;
      else high = middle - 1;
    }
    return -1;
  }

  return {
    alphabet,
    predict(history: Uint8Array, length: number, out: Float64Array): void {
      out.fill(uniform);
      out[LINE_START] = 0;
      let node = 0;
      let position = length;
      while (node >= 0) {
        const inherited = probability[nodes[node * NODE_BYTES + 1] ?? 0] ?? 0;
        for (let symbol = 1; symbol < symbolCount; symbol += 1) {
          out[symbol] = (out[symbol] ?? 0) * inherited;
        }
        const end = (entryStart[node + 1] ?? 0) * ENTRY_BYTES;
        for (let at = (entryStart[node] ?? 0) * ENTRY_BYTES; at < end; at += ENTRY_BYTES) {
          const symbol = entries[at] ?? 0;
          out[symbol] = (out[symbol] ?? 0) + (probability[entries[at + 1] ?? 0] ?? 0);
        }
        position -= 1;
        node = position < 0 ? -1 : childOf(node, history[position] ?? 0);
      }
    },
  };
}
