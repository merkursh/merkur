//! A forwarded TCP connection as a client flow's application end.

use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpStream;
use tokio::net::tcp::{OwnedReadHalf, OwnedWriteHalf};

use crate::client::Local;

/// A local TCP connection a client forwards: closed with its FIN when the flow completed, and
/// with an RST otherwise, so the application never takes a cut-short flow for an end.
pub struct TcpLocal {
    read: OwnedReadHalf,
    write: OwnedWriteHalf,
    /// A TCP application's end is its FIN, which its read half takes: it hangs up nothing more.
    hangup: std::future::Pending<()>,
}

impl TcpLocal {
    pub fn new(stream: TcpStream) -> std::io::Result<Self> {
        stream.set_nodelay(true)?;
        let (read, write) = stream.into_split();
        Ok(Self {
            read,
            write,
            hangup: std::future::pending(),
        })
    }
}

impl Local for TcpLocal {
    fn halves(
        &mut self,
    ) -> (
        &mut (dyn AsyncRead + Unpin + Send),
        &mut (dyn AsyncWrite + Unpin + Send),
        &mut (dyn std::future::Future<Output = ()> + Unpin + Send),
    ) {
        (&mut self.read, &mut self.write, &mut self.hangup)
    }

    fn close(self: Box<Self>, clean: bool) {
        if clean {
            return;
        }
        if let Ok(stream) = self.read.reunite(self.write) {
            // A socket that cannot take the option is dropped as it is.
            let _unset = stream.set_zero_linger();
        }
    }
}
