import { execFile } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import path from 'node:path';

/**
 * Reads the delay proxy's wire capture for `wire-plaintext.e2e.ts`.
 *
 * tshark removes QUIC from every connection whose secrets the browser logged; the
 * daemon's connections stay QUIC ciphertext, which only their raw datagrams can be
 * searched in. Each needle is looked for in every raw UDP payload, every decrypted QUIC
 * DATAGRAM, and every stream reassembled from its frames by offset, so a needle a sender
 * split across two packets is still found. A hit names where it was found.
 */

export interface WireCaptureOptions {
  readonly captureDir: string;
  readonly keyLog: string;
  /** Strings that must not appear, by name. */
  readonly needles: Readonly<Record<string, string>>;
  /** A string the plaintext signaling must carry: proof the search reads application bytes. */
  readonly control: string;
}

export interface WireReport {
  readonly captures: number;
  readonly datagrams: number;
  /** Connections tshark decrypted at least one QUIC frame of. */
  readonly decryptedConnections: number;
  readonly decryptedDatagramFrames: number;
  readonly reassembledStreams: number;
  readonly reassembledBytes: number;
  readonly controlFound: boolean;
  readonly hits: readonly string[];
}

/** One packet's fields, as `tshark -T fields` prints them. */
export interface PacketFields {
  readonly connection: string;
  readonly udpPayload: Uint8Array;
  /** Per STREAM frame, in order. */
  readonly streams: readonly StreamFrame[];
  readonly datagrams: readonly Uint8Array[];
}

export interface StreamFrame {
  readonly streamId: string;
  readonly offset: number;
  readonly data: Uint8Array;
}

const FIELDS = [
  'frame.number',
  'ipv6.src',
  'udp.srcport',
  'ipv6.dst',
  'udp.dstport',
  'udp.payload',
  'quic.stream.stream_id',
  'quic.stream.off',
  'quic.stream.offset',
  'quic.stream_data',
  'quic.dg',
] as const;

function hex(text: string): Uint8Array {
  return Uint8Array.from(Buffer.from(text.replaceAll(':', ''), 'hex'));
}

function list(text: string | undefined): string[] {
  return text === undefined || text === '' ? [] : text.split(',');
}

/**
 * Parses one `tshark -T fields -E occurrence=a -E aggregator=,` line of `FIELDS`. A
 * STREAM frame states its offset only when its OFF bit is set, so offsets are matched
 * to frames through that bit; a frame without one starts at zero.
 */
export function parsePacketLine(line: string): PacketFields | null {
  const columns = line.split('\t');
  if (columns.length !== FIELDS.length) return null;
  const [, src, srcPort, dst, dstPort, udp, ids, offFlags, offsets, data, datagrams] = columns;
  const a = `[${src}]:${srcPort}`;
  const b = `[${dst}]:${dstPort}`;
  const connection = a < b ? `${a}-${b}` : `${b}-${a}`;
  const streamIds = list(ids);
  const flags = list(offFlags);
  const offsetValues = list(offsets);
  const payloads = list(data);
  if (flags.length !== streamIds.length || payloads.length > streamIds.length) {
    throw new Error(`tshark line has unaligned STREAM fields: ${line.slice(0, 200)}`);
  }
  let nextOffset = 0;
  const streams: StreamFrame[] = streamIds.map((streamId, index) => {
    const hasOffset = flags[index] === '1' || flags[index] === 'True';
    const offset = hasOffset ? Number(offsetValues[nextOffset++]) : 0;
    if (!Number.isSafeInteger(offset)) throw new Error(`bad STREAM offset in: ${line}`);
    return { streamId, offset, data: hex(payloads[index] ?? '') };
  });
  if (nextOffset !== offsetValues.length) {
    throw new Error(`tshark line has unaligned STREAM offsets: ${line.slice(0, 200)}`);
  }
  return {
    connection,
    udpPayload: hex(udp ?? ''),
    streams,
    datagrams: list(datagrams).map(hex),
  };
}

function indexOf(haystack: Uint8Array, needle: Uint8Array): number {
  return Buffer.from(haystack.buffer, haystack.byteOffset, haystack.byteLength).indexOf(needle);
}

/** Every stream's bytes in offset order; a byte no frame carried stays zero. */
export function reassemble(packets: readonly PacketFields[]): Map<string, Uint8Array> {
  const frames = new Map<string, StreamFrame[]>();
  for (const packet of packets) {
    for (const frame of packet.streams) {
      const key = `${packet.connection}#${frame.streamId}`;
      const held = frames.get(key);
      if (held === undefined) frames.set(key, [frame]);
      else held.push(frame);
    }
  }
  const streams = new Map<string, Uint8Array>();
  for (const [key, held] of frames) {
    const length = Math.max(...held.map((frame) => frame.offset + frame.data.length));
    const bytes = new Uint8Array(length);
    for (const frame of held) bytes.set(frame.data, frame.offset);
    streams.set(key, bytes);
  }
  return streams;
}

export function searchPackets(
  packets: readonly PacketFields[],
  needles: Readonly<Record<string, string>>,
  control: string,
): Omit<WireReport, 'captures'> {
  const encoded = Object.entries(needles).map(
    ([name, value]) => [name, new TextEncoder().encode(value)] as const,
  );
  const controlBytes = new TextEncoder().encode(control);
  const hits: string[] = [];
  const decrypted = new Set<string>();
  let decryptedDatagramFrames = 0;
  let controlFound = false;
  packets.forEach((packet, index) => {
    if (packet.streams.length > 0 || packet.datagrams.length > 0) decrypted.add(packet.connection);
    for (const [name, needle] of encoded) {
      if (indexOf(packet.udpPayload, needle) >= 0) {
        hits.push(`${name} in raw UDP payload ${index + 1} on ${packet.connection}`);
      }
      for (const datagram of packet.datagrams) {
        if (indexOf(datagram, needle) >= 0) {
          hits.push(`${name} in QUIC DATAGRAM of packet ${index + 1} on ${packet.connection}`);
        }
      }
    }
    for (const datagram of packet.datagrams) {
      decryptedDatagramFrames += 1;
      if (indexOf(datagram, controlBytes) >= 0) controlFound = true;
    }
  });
  const streams = reassemble(packets);
  let reassembledBytes = 0;
  for (const [key, bytes] of streams) {
    reassembledBytes += bytes.length;
    if (indexOf(bytes, controlBytes) >= 0) controlFound = true;
    for (const [name, needle] of encoded) {
      if (indexOf(bytes, needle) >= 0) hits.push(`${name} in QUIC stream ${key}`);
    }
  }
  return {
    datagrams: packets.length,
    decryptedConnections: decrypted.size,
    decryptedDatagramFrames,
    reassembledStreams: streams.size,
    reassembledBytes,
    controlFound,
    hits,
  };
}

/** tshark's fields for every packet of one capture; Playwright's workers run under Node. */
async function tsharkPackets(capture: string, keyLog: string): Promise<PacketFields[]> {
  const args = [
    '-n',
    '-r',
    capture,
    '-o',
    `tls.keylog_file:${keyLog}`,
    '-T',
    'fields',
    '-E',
    'separator=/t',
    '-E',
    'occurrence=a',
    '-E',
    'aggregator=,',
    ...FIELDS.flatMap((field) => ['-e', field]),
  ];
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile('tshark', args, { maxBuffer: 1 << 30 }, (error, out, err) => {
      if (error === null) resolve(out);
      else reject(new Error(`tshark ${capture} failed: ${error.message} ${err}`));
    });
  });
  const packets: PacketFields[] = [];
  for (const line of stdout.split('\n')) {
    if (line === '') continue;
    const packet = parsePacketLine(line);
    if (packet === null) throw new Error(`unexpected tshark line: ${line.slice(0, 200)}`);
    packets.push(packet);
  }
  return packets;
}

export async function analyzeWireCapture(options: WireCaptureOptions): Promise<WireReport> {
  const captures = (await readdir(options.captureDir))
    .filter((name) => name.endsWith('.pcap'))
    .map((name) => path.join(options.captureDir, name));
  const packets: PacketFields[] = [];
  for (const capture of captures) packets.push(...(await tsharkPackets(capture, options.keyLog)));
  return { captures: captures.length, ...searchPackets(packets, options.needles, options.control) };
}
