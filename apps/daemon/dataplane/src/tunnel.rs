//! Tunnel sessions' flows at this daemon (`session-wire-spec.md` §13.6): the hub
//! `merkur_tunnel::daemon` runs, over WebTransport carriers, reaching loopback TCP.
//!
//! The owner authenticates each tunnel session with the hub as its Noise transport installs,
//! sends the session's `TUNNEL_READY` once its interactive carrier links, and passes on every
//! `FLOW_RELEASE`; the carriers hand the hub every flow segment they accept. Nothing a flow
//! carries passes through the owner.

use std::sync::Arc;

use merkur_tunnel::Budgets;
use merkur_tunnel::daemon::{Connector, Hub};
use merkur_wire::protocol::{
    MSG_TYPE_TUNNEL_READY, MSG_TYPE_TUNNEL_SUPERSEDED, encode_proto_frame,
};
use merkur_wire::tunnel::TunnelReady;
use merkur_wire::tunnel::flow::Target;
use tokio::net::TcpStream;
use tokio::net::tcp::{OwnedReadHalf, OwnedWriteHalf};
use wtransport::{Connection, RecvStream};

/// Resource bound on what this daemon's flows keep for resending, all together.
const RETAINED_BYTES: u64 = 256 * 1024 * 1024;
/// Resource bound on what this daemon's flows may be sent before their sockets take it.
const RECEIVED_BYTES: u64 = 256 * 1024 * 1024;

pub(crate) type TunnelHub = Hub<Arc<Connection>, RecvStream, Loopback>;

pub(crate) fn hub() -> TunnelHub {
    Hub::new(Budgets::new(RETAINED_BYTES, RECEIVED_BYTES), Loopback)
}

/// A flow's target: a loopback TCP listener, which is all a connect target can name.
#[derive(Clone)]
pub(crate) struct Loopback;

impl Connector for Loopback {
    type Read = OwnedReadHalf;
    type Write = OwnedWriteHalf;

    async fn connect(&self, target: Target) -> std::io::Result<(Self::Read, Self::Write)> {
        let Target::Connect { address, port } = target;
        let stream = TcpStream::connect((address, port)).await?;
        stream.set_nodelay(true)?;
        Ok(stream.into_split())
    }

    /// A clean end drops the socket, which sends its FIN; an abort sends RST instead, so the
    /// application sees the flow cut short.
    fn close(&self, (read, write): (Self::Read, Self::Write), clean: bool) {
        if clean {
            return;
        }
        if let Ok(stream) = read.reunite(write) {
            // A socket that cannot take the option is dropped as it is.
            let _unset = stream.set_zero_linger();
        }
    }
}

/// A tunnel session's first CTRL frame.
pub(crate) fn ready_frame(ready: &TunnelReady) -> Vec<u8> {
    encode_proto_frame(MSG_TYPE_TUNNEL_READY, &ready.encode())
}

/// The CTRL frame telling a tunnel session a newer one of its delegation replaced it.
pub(crate) fn superseded_frame() -> Vec<u8> {
    encode_proto_frame(MSG_TYPE_TUNNEL_SUPERSEDED, &[])
}
