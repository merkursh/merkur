import { describe, expect, test } from 'bun:test';
import { type PacketFields, parsePacketLine, reassemble, searchPackets } from './wire-plaintext';

function hexOf(text: string): string {
  return Buffer.from(text).toString('hex');
}

function line(fields: {
  readonly src?: string;
  readonly dst?: string;
  readonly udp?: string;
  readonly ids?: string;
  readonly off?: string;
  readonly offsets?: string;
  readonly data?: string;
  readonly datagrams?: string;
}): string {
  return [
    '1',
    fields.src ?? '::1',
    '50000',
    fields.dst ?? '::1',
    '4433',
    fields.udp ?? 'c0ffee',
    fields.ids ?? '',
    fields.off ?? '',
    fields.offsets ?? '',
    fields.data ?? '',
    fields.datagrams ?? '',
  ].join('\t');
}

function packet(fields: Parameters<typeof line>[0]): PacketFields {
  const parsed = parsePacketLine(line(fields));
  if (parsed === null) throw new Error('unparsed');
  return parsed;
}

describe('wire plaintext search', () => {
  test('matches offsets to the STREAM frames whose OFF bit is set', () => {
    const parsed = packet({
      ids: '0,4,4',
      off: 'False,True,True',
      offsets: '10,13',
      data: `${hexOf('aa')},${hexOf('bbb')},${hexOf('cc')}`,
    });
    expect(parsed.streams.map((frame) => [frame.streamId, frame.offset])).toEqual([
      ['0', 0],
      ['4', 10],
      ['4', 13],
    ]);
  });

  test('refuses a line whose offsets do not match its OFF bits', () => {
    expect(() =>
      parsePacketLine(line({ ids: '0', off: 'False', offsets: '7', data: hexOf('x') })),
    ).toThrow('unaligned');
  });

  test('names one connection for both directions', () => {
    const up = parsePacketLine(
      ['1', '::1', '50000', '::1', '4433', '', '', '', '', '', ''].join('\t'),
    );
    const down = parsePacketLine(
      ['2', '::1', '4433', '::1', '50000', '', '', '', '', '', ''].join('\t'),
    );
    const other = parsePacketLine(
      ['3', '::1', '50001', '::1', '4433', '', '', '', '', '', ''].join('\t'),
    );
    expect(up?.connection).toBe(down?.connection);
    expect(other?.connection).not.toBe(up?.connection);
  });

  test('finds a needle a sender split across two packets, delivered out of order', () => {
    const second = packet({ ids: '8', off: 'True', offsets: '6', data: hexOf('cret!') });
    const first = packet({ ids: '8', off: 'False', data: hexOf('xx-se') });
    const gap = packet({ ids: '8', off: 'True', offsets: '5', data: hexOf('-') });
    expect(
      Buffer.from(reassemble([second, first, gap]).values().next().value ?? []).toString(),
    ).toBe('xx-se-cret!');
    const report = searchPackets([second, first, gap], { marker: 'se-cret' }, 'absent');
    expect(report.hits).toEqual([expect.stringContaining('marker in QUIC stream')]);
  });

  test('finds a needle in a datagram and in a raw payload, and the control in a stream', () => {
    const report = searchPackets(
      [
        packet({ udp: hexOf('..marker..'), datagrams: hexOf('marker') }),
        packet({ ids: '0', off: 'False', data: hexOf('{"type":"session_auth"}') }),
      ],
      { m: 'marker' },
      '"type":"session_auth"',
    );
    expect(report.hits).toHaveLength(2);
    expect(report.controlFound).toBe(true);
    expect(report.decryptedConnections).toBe(1);
    expect(report.decryptedDatagramFrames).toBe(1);
  });

  test('reports a clean capture as clean', () => {
    const report = searchPackets(
      [packet({ ids: '0', off: 'False', data: hexOf('sealed') })],
      { m: 'marker' },
      'sealed',
    );
    expect(report.hits).toEqual([]);
    expect(report.controlFound).toBe(true);
  });
});
