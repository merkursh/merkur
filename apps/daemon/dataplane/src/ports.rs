//! A box's TCP listeners, which its tunnel sessions are told as `PORTS`: the lines its port
//! watcher (`merkur-dataplane port-watch`) serves on the socket `--ports-socket` names.

use std::collections::BTreeSet;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::Arc;

use merkur_port_watch::{Change, Listener};
use merkur_wire::protocol::{MSG_TYPE_PORTS, encode_proto_frame};
use merkur_wire::tunnel::{MAX_PORTS, Ports};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::sync::watch;
use tracing::warn;

/// The `PORTS` frame for the box's listeners now, `None` until the watcher's first lines.
pub(crate) type Latest = watch::Receiver<Option<Arc<[u8]>>>;

/// Resource bound: the longest line the watcher writes, `- <IPv6> <port>\n`, with room.
const LINE_MAX_BYTES: u64 = 128;

/// Reads the watcher's lines from `path` for the life of the process, publishing the `PORTS`
/// frame for the listeners open once it has read every line the watcher has written. A connection
/// the watcher ends is made again at once: systemd holds the socket while it starts the watcher
/// again, which then sends every listener open. A socket nothing serves ends it.
pub(crate) fn watch(path: String) -> Latest {
    let (latest, receiver) = watch::channel(None);
    tokio::spawn(async move {
        let mut told = Told::default();
        loop {
            let stream = match tokio::net::UnixStream::connect(&path).await {
                Ok(stream) => stream,
                Err(error) => {
                    warn!(%error, path, "the port watcher's socket answers nothing: no ports");
                    return;
                }
            };
            read(BufReader::new(stream), &latest, &mut told).await;
        }
    });
    receiver
}

/// The next `PORTS` frame `latest` publishes; never, once nothing can publish one.
pub(crate) async fn next(latest: &mut Option<Latest>) -> Arc<[u8]> {
    loop {
        let Some(receiver) = latest.as_mut() else {
            return std::future::pending().await;
        };
        if receiver.changed().await.is_err() {
            *latest = None;
            continue;
        }
        if let Some(frame) = receiver.borrow_and_update().clone() {
            return frame;
        }
    }
}

/// The set last told, and its generation, which rises with each set told for the process's life.
#[derive(Default)]
pub(crate) struct Told {
    generation: u64,
    listeners: Option<Vec<(IpAddr, u16)>>,
}

/// One connection's lines: every listener open, then each change.
async fn read(
    mut reader: BufReader<tokio::net::UnixStream>,
    latest: &watch::Sender<Option<Arc<[u8]>>>,
    told: &mut Told,
) {
    let mut open = BTreeSet::new();
    let mut line = String::new();
    loop {
        line.clear();
        let read = (&mut reader)
            .take(LINE_MAX_BYTES)
            .read_line(&mut line)
            .await;
        let Some(change) = read
            .ok()
            .filter(|bytes| *bytes > 0)
            .and_then(|_| Change::parse(line.strip_suffix('\n')?))
        else {
            return;
        };
        match change {
            Change::Listening(listener) => open.insert(listener),
            Change::Closed(listener) => open.remove(&listener),
        };
        // A burst of lines, the first connection's every listener among them, is one frame.
        if reader.buffer().is_empty()
            && let Some(frame) = told.tell(reached_all(&open))
        {
            latest.send_replace(Some(frame.into()));
        }
    }
}

impl Told {
    /// The `PORTS` frame telling `listeners`, under the next generation; `None` when they are the
    /// set told last.
    pub(crate) fn tell(&mut self, listeners: Vec<(IpAddr, u16)>) -> Option<Vec<u8>> {
        if self.listeners.as_ref() == Some(&listeners) {
            return None;
        }
        self.generation += 1;
        let ports = Ports::new(self.generation, listeners.clone())?;
        self.listeners = Some(listeners);
        Some(encode_proto_frame(MSG_TYPE_PORTS, &ports.encode()))
    }
}

/// Each listener of `open` a loopback connection reaches, by the address one is made to, the
/// lowest [`MAX_PORTS`] of them.
pub(crate) fn reached_all(open: &BTreeSet<Listener>) -> Vec<(IpAddr, u16)> {
    let reached: BTreeSet<(IpAddr, u16)> = open
        .iter()
        .filter_map(|listener| reached(*listener))
        .collect();
    reached.into_iter().take(MAX_PORTS).collect()
}

/// Where a loopback connection reaches `listener`: a wildcard listener at its family's loopback, a
/// loopback one at its own address, any other not at all.
fn reached(listener: Listener) -> Option<(IpAddr, u16)> {
    let address = match listener.address {
        IpAddr::V4(address) if address.is_unspecified() => IpAddr::V4(Ipv4Addr::LOCALHOST),
        IpAddr::V6(address) if address.is_unspecified() => IpAddr::V6(Ipv6Addr::LOCALHOST),
        address if address.is_loopback() => address,
        IpAddr::V4(_) | IpAddr::V6(_) => return None,
    };
    Some((address, listener.port))
}

#[cfg(test)]
#[path = "ports_tests.rs"]
mod tests;
