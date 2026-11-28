//! Open-ended, attachment-bound blind forwarding of tunnel flow segments.
//!
//! Ingress: [lifecycle/tag:u8 with `FLOW_STREAM_FLAG`][opaque bytes…][FIN]. Egress adds the
//! registry's source attachment u64 before that prefix. Only the prefix is read: a segment has
//! no length the edge could check, so it ends only on its FIN, a RESET, the destination's
//! STOP_SENDING, or a change of either attachment. It never rotates onto a successor: the
//! endpoints continue the flow on a new segment over the successor carrier.
//!
//! Credit is hop by hop, as for finite streams: the relay reads a source batch only once its
//! write to the destination returns, so it holds at most one read batch per segment, and
//! `SourceCredit` keeps a segment that cannot move from holding the credit its connection's
//! other segments need.

use bytes::Bytes;

use super::finite::{SourceCredit, upstream, write_parking};
use super::{RELIABLE_READ_MAX_BYTES, RELIABLE_READ_MAX_CHUNKS};
use crate::splice::{ReliableOpenRequest, RoutedReliableLane, StreamClass};
use wtransport::{SendStream, VarInt};

/// The least a flow segment's stream window is: a whole relay read batch and its pipeline,
/// so a slow destination still moves the segment.
const WINDOW_FLOOR: u64 = 64 * 1024;
/// Resource bound on what one segment buffers unread at the edge: quinn's 1.25 MB stream
/// window, which every stream is granted before the edge reads its class (terminal lanes keep
/// it). A smaller window takes effect as reads catch up, so this is also a segment's worst
/// case, and with `MAX_FLOW_STREAMS_PER_PEER` it bounds an attachment's flows.
const WINDOW_CEILING: u64 = 1_250_000;

/// A segment's stream window: what its destination drains in one round trip of its source,
/// the destination's pacing rate times the source hop's smoothed RTT, between the floor and
/// the ceiling. Recomputed after each completed write.
pub(super) fn window(pacing_rate: u64, srtt: std::time::Duration) -> u64 {
    let product = u128::from(pacing_rate).saturating_mul(srtt.as_nanos()) / 1_000_000_000;
    u64::try_from(product)
        .unwrap_or(u64::MAX)
        .clamp(WINDOW_FLOOR, WINDOW_CEILING)
}

/// Size the source segment's stream to what `destination` drains. A source already gone has
/// nothing left to size.
fn size(
    source: &wtransport::quinn::Connection,
    stream: wtransport::quinn::StreamId,
    destination: &wtransport::quinn::Connection,
) {
    let pacing = destination
        .egress_group()
        .map_or(0, |group| group.stats().pacing_rate);
    let bytes = window(pacing, source.delivery_state().rtt);
    if let Ok(bytes) = wtransport::quinn::VarInt::from_u64(bytes)
        && source.set_stream_receive_window(stream, bytes).is_err()
    {}
}

/// Dropping an unfinished writer must send RESET, not Quinn's implicit FIN: a segment cut
/// short is never presented as complete.
struct Output {
    stream: SendStream,
    finished: bool,
}

impl Drop for Output {
    fn drop(&mut self) {
        // A stream already closed by its peer has nothing left to cancel.
        if !self.finished && self.stream.reset(VarInt::from_u32(0)).is_err() {}
    }
}

/// The segment's egress prefix: the source attachment, then the stream class byte.
fn header(source_attachment: u64, prefix: [u8; 1]) -> [u8; 9] {
    let mut header = [0; 9];
    let (attachment, tag) = header.split_at_mut(8);
    attachment.copy_from_slice(&source_attachment.to_be_bytes());
    tag.copy_from_slice(&prefix);
    header
}

/// Copy the segment to `output` until the source's FIN, sizing the source's stream window
/// after each completed write. `None` on any incomplete end: the caller's `Output` resets.
async fn copy(
    recv: &mut wtransport::RecvStream,
    output: &mut Output,
    destination: &wtransport::Connection,
    source: &wtransport::quinn::Connection,
    credit: &mut SourceCredit,
    header: [u8; 9],
) -> Option<()> {
    let stream = recv.quic_stream().id();
    upstream(recv, output.stream.write_all(&header))
        .await?
        .ok()?;
    loop {
        let mut chunks = [const { Bytes::new() }; RELIABLE_READ_MAX_CHUNKS];
        let Some(count) = recv
            .quic_stream_mut()
            .read_chunks_bounded(&mut chunks, RELIABLE_READ_MAX_BYTES)
            .await
            .ok()?
        else {
            // The source's FIN: the segment is whole, and so is its copy.
            output.stream.quic_stream_mut().finish().ok()?;
            output.finished = true;
            return Some(());
        };
        upstream(
            recv,
            write_parking(
                output.stream.quic_stream_mut(),
                destination.quic_connection(),
                chunks.get_mut(..count)?,
                credit,
            ),
        )
        .await?
        .ok()?;
        size(source, stream, destination.quic_connection());
    }
}

pub(super) async fn forward(lane: RoutedReliableLane, prefix: [u8; 1]) {
    let RoutedReliableLane {
        source_attachment_id,
        mut recv,
        source_connection,
        _lane_permit,
        reliable_budgets: _,
        finite_budgets: _,
        mut destinations,
    } = lane;

    // Pin to the exact current attachment before any wait. A segment opened without a
    // destination is refused rather than replayed after a rebind.
    let Some(destination) = destinations.borrow_and_update().clone() else {
        return;
    };
    let Some(requests) = destination.upgrade() else {
        return;
    };

    let mut credit = SourceCredit::new(std::sync::Arc::clone(&source_connection), &recv, false);
    // Every wait ends on an exact event: the source's RESET or close, a destination
    // replacement, the destination's STOP_SENDING or close, or the source's FIN.
    let segment = async {
        let (reply, opened) = tokio::sync::oneshot::channel();
        let (waiting, out_of_streams) = tokio::sync::oneshot::channel();
        upstream(
            &mut recv,
            requests.send(ReliableOpenRequest {
                class: StreamClass::Flow,
                reply,
                waiting: Some(waiting),
            }),
        )
        .await?
        .ok()?;
        let opened = upstream(&mut recv, async {
            tokio::pin!(opened);
            tokio::select! {
                biased;
                opened = &mut opened => return opened,
                // The destination has no stream credit left: another segment's stream has
                // to close first.
                Ok(()) = out_of_streams => credit.park(true),
            }
            opened.await
        })
        .await?
        .ok()??;
        credit.park(false);
        let destination = opened.connection;
        let stream = recv.quic_stream().id();
        size(
            source_connection.quic_connection(),
            stream,
            destination.quic_connection(),
        );
        let mut output = Output {
            stream: opened.send,
            finished: false,
        };
        // Created once per stream, never once per read.
        let stopped = output.stream.quic_stream().stopped();
        tokio::pin!(stopped);
        let pipe = copy(
            &mut recv,
            &mut output,
            &destination,
            source_connection.quic_connection(),
            &mut credit,
            header(source_attachment_id.as_u64(), prefix),
        );
        tokio::select! {
            biased;
            _ = &mut stopped => None,
            complete = pipe => complete,
        }
    };
    tokio::select! {
        biased;
        _ = source_connection.closed() => {},
        _ = destinations.changed() => {},
        _ = segment => {},
    }
    // RecvStream drop propagates STOP_SENDING upstream on every incomplete exit.
}
