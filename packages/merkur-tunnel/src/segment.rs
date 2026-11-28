//! Segment framing (`session-wire-spec.md` §13.2): the prefix byte, the flow and segment
//! numbers, then each record behind its `u16be` length.

use std::io;

use merkur_e2e::{FLOW_RECORD_PLAINTEXT_MAX_BYTES, FLOW_START_RECORD_BYTES, FLOW_TAG_BYTES};
use merkur_wire::protocol::CHANNEL_TUNNEL_FLOW;
use tokio::io::{AsyncRead, AsyncReadExt};

/// Wire fact: the first byte of every segment stream, the edge's flow stream class.
pub const FLOW_SEGMENT_PREFIX: u8 = 0x40 | CHANNEL_TUNNEL_FLOW;
/// Wire fact: the shortest record, an empty plaintext's tag.
pub const RECORD_MIN_BYTES: usize = FLOW_TAG_BYTES;
/// Wire fact: the longest record.
pub const RECORD_MAX_BYTES: usize = FLOW_RECORD_PLAINTEXT_MAX_BYTES + FLOW_TAG_BYTES;
/// Wire fact: the prefix, the flow and segment numbers, and record 0 behind its length.
pub const SEGMENT_HEADER_BYTES: usize = 1 + 8 + 8 + 2 + FLOW_START_RECORD_BYTES;

/// Record 0's length prefix, a wire fact.
const START_RECORD_LENGTH: [u8; 2] = [0, 24];
const _: () = assert!(FLOW_START_RECORD_BYTES == 24);

/// What follows a segment's prefix byte up to record 1.
pub struct SegmentHeader {
    pub flow: u64,
    pub segment: u64,
    pub first: [u8; FLOW_START_RECORD_BYTES],
}

/// A segment's header, prefix included, sealing `first` as record 0.
pub fn encode_header(
    flow: u64,
    segment: u64,
    first: &[u8; FLOW_START_RECORD_BYTES],
) -> [u8; SEGMENT_HEADER_BYTES] {
    let mut header = [0; SEGMENT_HEADER_BYTES];
    let (prefix, rest) = header.split_at_mut(1);
    prefix.copy_from_slice(&[FLOW_SEGMENT_PREFIX]);
    let (flow_bytes, rest) = rest.split_at_mut(8);
    flow_bytes.copy_from_slice(&flow.to_be_bytes());
    let (segment_bytes, rest) = rest.split_at_mut(8);
    segment_bytes.copy_from_slice(&segment.to_be_bytes());
    let (length, record) = rest.split_at_mut(2);
    length.copy_from_slice(&START_RECORD_LENGTH);
    record.copy_from_slice(first);
    header
}

/// Reads a segment's header from a stream whose prefix byte was already read.
pub async fn read_header(source: &mut (impl AsyncRead + Unpin)) -> io::Result<SegmentHeader> {
    let mut header = [0; SEGMENT_HEADER_BYTES - 1];
    source.read_exact(&mut header).await?;
    let (flow, rest) = split::<8>(&header)?;
    let (segment, rest) = split::<8>(rest)?;
    let (length, rest) = split::<2>(rest)?;
    let first: [u8; FLOW_START_RECORD_BYTES] = rest.try_into().map_err(|_short| invalid())?;
    if usize::from(u16::from_be_bytes(length)) != FLOW_START_RECORD_BYTES {
        return Err(invalid());
    }
    Ok(SegmentHeader {
        flow: u64::from_be_bytes(flow),
        segment: u64::from_be_bytes(segment),
        first,
    })
}

/// Reads the segment's next record into `record`. `false` at a FIN between records; a FIN
/// inside one, or a length outside the record bounds, is an error.
pub async fn read_record(
    source: &mut (impl AsyncRead + Unpin),
    record: &mut Vec<u8>,
) -> io::Result<bool> {
    let mut length = [0; 2];
    let first = source.read(&mut length[..1]).await?;
    if first == 0 {
        return Ok(false);
    }
    source.read_exact(&mut length[1..]).await?;
    let length = usize::from(u16::from_be_bytes(length));
    if !(RECORD_MIN_BYTES..=RECORD_MAX_BYTES).contains(&length) {
        return Err(invalid());
    }
    record.resize(length, 0);
    source.read_exact(record).await?;
    Ok(true)
}

fn split<const N: usize>(bytes: &[u8]) -> io::Result<([u8; N], &[u8])> {
    let (head, rest) = bytes.split_first_chunk::<N>().ok_or_else(invalid)?;
    Ok((*head, rest))
}

fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "malformed flow segment")
}
