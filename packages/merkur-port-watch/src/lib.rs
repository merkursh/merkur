//! The TCP listeners one user opens and closes on this machine, as the kernel reports them.
//!
//! A BPF program on the `sock:inet_sock_set_state` tracepoint ([`program`]) writes a record to a
//! ring buffer each time a TCP socket of the user's enters or leaves `LISTEN`. The program is
//! built from the tracepoint's own format file, so it needs no compiler, libbpf or BTF; it is
//! attached before the listeners already open are read from `/proc/net/tcp{,6}` ([`proc_net`]),
//! so none is missed between the two. Loading it takes `CAP_BPF` and `CAP_PERFMON`.

use std::net::IpAddr;

pub mod proc_net;
pub mod program;

// The program's registers are laid out for a little-endian machine, as every box is.
#[cfg(all(target_os = "linux", target_endian = "little"))]
mod linux;
#[cfg(all(target_os = "linux", target_endian = "little"))]
pub use linux::{Seen, Watch, run_from_systemd, serve};

/// A listening socket's address and port. Sockets sharing one (`SO_REUSEPORT`) are one listener
/// until the last closes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Listener {
    pub address: IpAddr,
    pub port: u16,
}

/// A socket of the user's that began or stopped listening.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Change {
    Listening(Listener),
    Closed(Listener),
}

/// Wire facts: the address families `inet_sock_set_state` reports.
const AF_INET: u16 = 2;
const AF_INET6: u16 = 10;

/// One socket entering or leaving `LISTEN`, named by its address in the kernel, which the socket
/// keeps for its whole life and `/proc/net/tcp` prints too.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Transition {
    pub socket: u64,
    pub listening: bool,
    pub listener: Listener,
}

impl Transition {
    /// The transition a program record says, or `None` for a family other than IPv4 and IPv6.
    pub fn from_record(record: &[u8; program::RECORD_BYTES]) -> Option<Self> {
        let (socket, rest) = record.split_first_chunk::<8>()?;
        let rest: &[u8; 32] = rest.try_into().ok()?;
        let [
            listening,
            _,
            f0,
            f1,
            p0,
            p1,
            _,
            _,
            a0,
            a1,
            a2,
            a3,
            _,
            _,
            _,
            _,
            v6 @ ..,
        ] = *rest;
        let address: IpAddr = match u16::from_ne_bytes([f0, f1]) {
            AF_INET => std::net::Ipv4Addr::from([a0, a1, a2, a3]).into(),
            AF_INET6 => std::net::Ipv6Addr::from(v6).into(),
            _ => return None,
        };
        Some(Self {
            socket: u64::from_ne_bytes(*socket),
            listening: listening == 1,
            listener: Listener {
                address,
                port: u16::from_ne_bytes([p0, p1]),
            },
        })
    }
}

impl Change {
    /// The line a reader of [`serve`] is sent: `+ <address> <port>` or `- <address> <port>`.
    pub fn line(&self) -> String {
        match self {
            Self::Listening(listener) => format!("+ {} {}\n", listener.address, listener.port),
            Self::Closed(listener) => format!("- {} {}\n", listener.address, listener.port),
        }
    }

    /// The change a line names, without its newline.
    pub fn parse(line: &str) -> Option<Self> {
        let mut words = line.split(' ');
        let (sign, address, port) = (words.next()?, words.next()?, words.next()?);
        if words.next().is_some() {
            return None;
        }
        let listener = Listener {
            address: address.parse().ok()?,
            port: port.parse().ok()?,
        };
        match sign {
            "+" => Some(Self::Listening(listener)),
            "-" => Some(Self::Closed(listener)),
            _ => None,
        }
    }
}

/// The listening sockets known now, each by its kernel address. Taking a socket twice, or
/// dropping one never taken, changes nothing, so a snapshot and the transitions around it may
/// overlap in any order and still leave the true state; sockets sharing an address and port
/// (`SO_REUSEPORT`) are one listener until the last closes.
#[derive(Debug, Default)]
pub struct Open {
    sockets: std::collections::BTreeMap<u64, Listener>,
    listeners: std::collections::BTreeMap<Listener, usize>,
}

impl Open {
    /// The listening sockets a snapshot names: each socket's kernel address and listener.
    pub fn of(sockets: impl IntoIterator<Item = (u64, Listener)>) -> Self {
        let mut open = Self::default();
        for (socket, listener) in sockets {
            open.take(socket, listener);
        }
        open
    }

    /// Applies `transition`: the listener's change when its first socket opened or its last
    /// closed, `None` otherwise.
    pub fn apply(&mut self, transition: Transition) -> Option<Change> {
        let Transition {
            socket,
            listening,
            listener,
        } = transition;
        if listening {
            if self.sockets.get(&socket) == Some(&listener) {
                return None;
            }
            // A socket the kernel reused while its close went unseen stops being its old listener.
            let gone = self.drop_socket(socket);
            let came = self
                .take(socket, listener)
                .then_some(Change::Listening(listener));
            return came.or(gone);
        }
        self.drop_socket(socket)
    }

    /// Replaces what is known with a fresh snapshot: the changes that make up the difference,
    /// listeners gone first.
    pub fn replace(&mut self, sockets: impl IntoIterator<Item = (u64, Listener)>) -> Vec<Change> {
        let fresh = Self::of(sockets);
        let gone = self
            .listeners
            .keys()
            .filter(|listener| !fresh.listeners.contains_key(listener))
            .map(|listener| Change::Closed(*listener));
        let came = fresh
            .listeners
            .keys()
            .filter(|listener| !self.listeners.contains_key(listener))
            .map(|listener| Change::Listening(*listener));
        let changes = gone.chain(came).collect();
        *self = fresh;
        changes
    }

    pub fn listeners(&self) -> impl Iterator<Item = Listener> + '_ {
        self.listeners.keys().copied()
    }

    /// Takes a socket not known before: whether its listener is new.
    fn take(&mut self, socket: u64, listener: Listener) -> bool {
        if self.sockets.insert(socket, listener).is_some() {
            return false;
        }
        let count = self.listeners.entry(listener).or_default();
        *count += 1;
        *count == 1
    }

    /// Drops a socket: its listener's close when it was the last.
    fn drop_socket(&mut self, socket: u64) -> Option<Change> {
        let listener = self.sockets.remove(&socket)?;
        let count = self.listeners.get_mut(&listener)?;
        *count -= 1;
        if *count > 0 {
            return None;
        }
        self.listeners.remove(&listener);
        Some(Change::Closed(listener))
    }
}

#[cfg(test)]
mod tests;
