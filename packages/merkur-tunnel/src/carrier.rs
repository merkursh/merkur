//! The pump's carrier traits on WebTransport connections and streams.

use std::future::Future;
use std::io;
use std::sync::Arc;

use wtransport::{Connection, RecvStream, SendStream, VarInt};

use crate::pump::{Carrier, SegmentSink, SegmentSource};

/// The least window a flow is granted: a few full records in flight on any path.
pub const WINDOW_FLOOR: u32 = 256 * 1024;
/// Resource bound on what one flow may have outstanding toward this end.
pub const WINDOW_CEILING: u32 = 64 * 1024 * 1024;

impl SegmentSink for SendStream {
    async fn stopped(&mut self) {
        let _ended = SendStream::stopped(self).await;
    }

    fn reset(&mut self) {
        // A stream already closed has nothing left to abandon.
        if SendStream::reset(self, VarInt::from_u32(0)).is_err() {}
    }
}

impl SegmentSource for RecvStream {
    fn stop(&mut self) {
        // A stream the peer already finished has nothing left to refuse.
        if self
            .quic_stream_mut()
            .stop(wtransport::quinn::VarInt::from_u32(0))
            .is_err()
        {}
    }
}

/// A native client's carrier: the same connection by value, as its driver holds it.
impl Carrier for Connection {
    type Sink = SendStream;

    fn open(&self) -> impl Future<Output = io::Result<SendStream>> + Send {
        let connection = self.clone();
        async move {
            let opening = connection.open_uni().await.map_err(io::Error::other)?;
            opening.await.map_err(io::Error::other)
        }
    }

    fn window(&self) -> u32 {
        window_of(self)
    }

    fn same(&self, other: &Self) -> bool {
        self.quic_connection().stable_id() == other.quic_connection().stable_id()
    }
}

/// Two congestion windows of `connection`, between the floor and the ceiling.
fn window_of(connection: &Connection) -> u32 {
    let cwnd = connection.quic_connection().delivery_state().cwnd;
    u32::try_from(cwnd.saturating_mul(2))
        .unwrap_or(u32::MAX)
        .clamp(WINDOW_FLOOR, WINDOW_CEILING)
}

/// A WebTransport connection carrying a flow's segments: an edge attachment or a direct
/// connection. The window is two congestion windows of the connection, between the floor and
/// the ceiling. The congestion window measures this end's sending direction, the only one QUIC
/// measures here; on a path whose directions differ the ceiling and the end's receive budget
/// bound what that misjudges.
impl Carrier for Arc<Connection> {
    type Sink = SendStream;

    fn open(&self) -> impl Future<Output = io::Result<SendStream>> + Send {
        let connection = Arc::clone(self);
        async move {
            let opening = connection.open_uni().await.map_err(io::Error::other)?;
            opening.await.map_err(io::Error::other)
        }
    }

    fn same(&self, other: &Self) -> bool {
        Arc::ptr_eq(self, other)
    }

    fn window(&self) -> u32 {
        window_of(self)
    }
}
